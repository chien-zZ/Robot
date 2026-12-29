"""Verify the public policy clauses, applicability and stored citation round trips."""

import pytest
from test_service import claims, upload

MEAL = "中央和国家机关出差伙食补助费按什么天数计算？"
LEAVE = "累计工作满10年不满20年，年休假几天？"
TRAVEL = """# 中央和国家机关差旅费管理办法

## 住宿费
第十四条 出差人员应选择合适的宾馆。

## 伙食补助费
第十六条 伙食补助费按出差自然(日历)天数计算，按规定标准包干使用。
第十七条 财政部分地区制定伙食补助费标准。
"""
ANNUAL = """# 职工带薪年休假条例

第三条 职工累计工作已满1年不满10年的，年休假5天；已满10年不满20年的，年休假10天；已满20年的，年休假15天。
"""
READER = claims(principal="policy-reader", role="reader")


def add(client, name, content, **options):
    response = upload(client, name, content.encode(), **options)
    assert response.status_code == 200, response.json().get("detail")
    return response.json()["id"]


def question(client, question, route="ask", headers=READER, **scope):
    response = client.post(f"/v1/{route}", headers=headers, json={"question": question, **scope})
    assert response.status_code == 200, response.json().get("detail")
    return response.json()


@pytest.mark.parametrize(("prompt", "name", "policy", "answer", "article"), [
    (MEAL, "travel.md", TRAVEL, "自然(日历)天数", "第十六条"),
    ("中央单位的餐补按工作日还是自然日算？", "travel.md", TRAVEL, "自然(日历)天数", "第十六条"),
    (LEAVE, "leave.md", ANNUAL, "年休假10天", "第三条"),
    ("累计工作满十年有几天年休假？", "leave.md", ANNUAL, "年休假10天", "第三条"),
    ("累计工作9年，年假有几天？", "leave.md", ANNUAL, "年休假5天", "第三条"),
    ("工龄正好２０年，年假有几天？", "leave.md", ANNUAL, "年休假15天", "第三条"),
])
def test_public_clause_and_openable_citation(client, prompt, name, policy, answer, article):
    document = add(client, name, policy)
    result = question(client, prompt)
    assert not result["refused"] and result["answer"].endswith(" [1]")
    assert answer in result["answer"]
    ref, = result["citations"]
    assert ref["document_id"] == document and article in ref["text"]
    assert client.get(ref["url"], headers=READER).json() == ref
    assert client.get(ref["source_url"], headers=READER).content == policy.encode()
    evidence = question(client, prompt, route="evidence")
    assert evidence["citations"] == [ref]
    extract, = evidence["excerpts"]
    assert extract["text"] == evidence["grounded_answer"] == result["answer"].removesuffix(" [1]")
    source = ref["text"].encode("utf-16-le")
    assert source[extract["start"] * 2:extract["end"] * 2].decode("utf-16-le") == extract["text"]


def test_public_clauses_respect_visibility_and_scope(client):
    folder_response = client.post("/v1/folders", headers=claims(), json={"name": "资料"})
    assert folder_response.status_code == 201
    folder = folder_response.json()["id"]
    public = add(client, "travel.md", TRAVEL, folder_id=folder)
    private = add(client, "leave.md", ANNUAL, visibility="private")
    decoy = add(client, "中央和国家机关差旅费管理办法.md", TRAVEL.replace("中央和国家机关差旅费管理办法", "其他部门制度"))
    assert question(client, MEAL, folder_id=folder)["citations"][0]["document_id"] == public
    for scope in ({"folder_id": None}, {"document_id": decoy}, {"document_id": public, "chunk_ordinal": 2}):
        assert question(client, MEAL, **scope)["refused"]
    assert question(client, LEAVE, route="evidence")["citations"] == []
    response = client.post("/v1/ask", headers=READER, json={"question": LEAVE, "document_id": private, "chunk_ordinal": 1})
    assert response.status_code == 404


def test_public_rules_cannot_answer_company_questions_or_an_interval_crossing_bands(client):
    add(client, "travel.md", TRAVEL)
    add(client, "leave.md", ANNUAL)
    for prompt in (
        "我们公司出差伙食补助每天多少钱？", "我们公司的伙食补助费按自然日还是工作日计算？",
        "我们公司的宠物寄养报销上限是多少？", "累计工作满10年不满21年，年休假几天？",
        "咱们部门累计工作十年，年休假几天？",
        "累计工作满十年但未满二十一年，年休假几天？", "累计工作十年，请了四个月病假，年休假几天？",
    ):
        assert question(client, prompt)["refused"]
        assert question(client, prompt, route="evidence")["citations"] == []
    company = add(client, "company.md", "本公司出差报销上限为合成额度。")
    result = question(client, "本公司出差报销上限？")
    assert result["citations"][0]["document_id"] == company


def test_colloquial_amount_uses_company_meal_clause_and_refuses_conflict(client):
    add(client, "public-travel.md", TRAVEL + "\n中央单位出差伙食补助每人每天80元。")
    prompt = "我们公司出差伙食补助每天多少钱？"
    assert question(client, prompt, route="evidence")["citations"] == []
    company = add(
        client, "employee-expenses.md",
        "# 本公司差旅制度\n\n本公司出差伙食补助每人每天125元。市内交通费每天90元。",
    )
    for route in ("ask", "evidence"):
        result = question(client, prompt, route)
        assert [item["document_id"] for item in result["citations"]] == [company]
        text = result.get("grounded_answer", result.get("answer"))
        assert "125元" in text and "90元" not in text and "80元" not in text
    add(client, "other-expenses.md", "# 本公司差旅制度\n\n本公司出差伙食补助每人每天130元。")
    assert question(client, prompt)["refused"]
    assert question(client, prompt, "evidence")["citations"] == []


def test_unseen_equipment_policy_quotes_original_and_rechecks_visibility(client, database):
    from myproject_kb.db import connect

    add(client, "unrelated.md", "# 设备台账\n\n旧工牌须剪毁。设备照片应保存三个月。")
    prompt = "进门的工牌弄坏了，还要留吗？"
    passage = "门禁工牌损坏后，必须保存损坏的工牌并提交给前台。"
    document = add(client, "equipment.md", f"# 办公设备制度\n\n🪪 适用说明。\n{passage}")
    ref, = question(client, prompt, "evidence")["citations"]
    assert ref["document_id"] == document
    assert passage in question(client, prompt)["answer"]
    result = question(client, prompt, "evidence")
    source, = result["excerpts"]
    assert source["text"] == passage
    assert source["start"] == ref["text"].index(passage) + 1
    for route in ("ask", "evidence"):
        assert not question(client, "工牌弄坏了，前台能报销宠物疫苗吗？", route)["citations"]
    with connect(database) as db:
        db.execute("UPDATE documents SET visibility = 'private' WHERE id = %s", (document,))
    assert client.get(ref["url"], headers=READER).status_code == 404
    assert question(client, prompt, "evidence")["citations"] == []


def test_retention_and_disposal_questions_find_the_same_artifact_rule(client):
    clause = "电子发票打印后用于报销的，必须保存用于打印的电子发票。"
    voucher = add(client, "voucher.md", f"# 凭证管理\n\n{clause}")
    card = add(client, "cards.md", "# 工牌管理\n\n工牌注销后，必须保留旧工牌。")
    for route in ("ask", "evidence"):
        for prompt, document, expected in (
            ("电子发票打出来报销了，电子版还要留吗？", voucher, clause),
            ("电子发票打印报销，原件能删掉吗？", voucher, clause),
            ("工牌注销后，原件需要销毁吗？", card, "工牌注销后，必须保留旧工牌。"),
        ):
            result = question(client, prompt, route)
            assert [item["document_id"] for item in result["citations"]] == [document]
            assert expected in result.get("grounded_answer", result.get("answer", ""))
        assert not question(client, "电子发票打印报销，宠物疫苗证明原件能删掉吗？", route)["citations"]
