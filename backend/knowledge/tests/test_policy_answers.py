"""用合成制度验证口语问答、引文范围及资料不足时的行为。"""

import json
import re
from pathlib import Path

import pytest
from test_service import claims, upload

POLICY = """# 因公出国
因公临时出国人员应当在回国后12日内报销。报销时须持任务批件、签证复印件。

# 国内出差
因公出差须填写差旅申请单，相关人员
审核，审批完成后作为报账凭据。
工作人员应在出差结束后25日内办理报销手续，差旅费报销时应当提供差旅申请单、会议通知、往返车票及住宿费发票。
住宿费发票应注明天数、人数、间数。若发票不能体现明细，需由酒店提供住宿流水单。
住宿费按规定用公务卡结算。

# 票据遗失
车船票遗失的，须提交订票记录、付款记录及书面情况说明，经财务负责人审批后方可报销。
住宿费发票遗失的，须提供书面情况说明、原酒店加盖发票专用章的发票复印件及支付凭证方可报销。
对没有合法票据的费用不予报销。
"""


DATA = Path(__file__).resolve().parent / "datasets/travel-reimbursement-questions.json"
CASES = json.loads(DATA.read_text(encoding="utf-8"))


@pytest.mark.parametrize("case", CASES, ids=[case["id"] for case in CASES])
def test_colloquial_reimbursement_uses_policy_evidence(client, case):
    question = case["question"]
    fragments = case["fragments"]
    excluded = case["excluded"]
    ordinals = case["ordinals"]
    document_id = upload(client, "travel.md", POLICY.encode()).json()["id"]
    response = client.post(
        "/v1/ask",
        json={"question": question, "document_id": document_id},
        headers=claims(),
    )
    assert response.status_code == 200
    result = response.json()
    assert result["answer_mode"] == "extractive"
    assert result["answer_has_citation_markers"] is True
    assert result["refused"] is False
    assert [item["ordinal"] for item in result["citations"]] == ordinals
    for fragment in fragments:
        assert fragment in result["answer"]
    for fragment in excluded:
        assert fragment not in result["answer"]
    source = POLICY.splitlines()
    for line in result["answer"].split("\n\n"):
        reference = re.search(r"\[(\d+)\]$", line)
        assert reference
        citation = result["citations"][int(reference[1]) - 1]
        assert citation["document_id"] == document_id
        assert citation["text"].strip() in "\n".join(
            source[citation["line_start"] - 1 : citation["line_end"]]
        )


def test_colloquial_reimbursement_obeys_scope_and_refuses_unrelated_details(client):
    public_id = upload(client, "travel.md", POLICY.encode()).json()["id"]
    private_id = upload(
        client, "private.md", POLICY.replace("25日", "5日").encode(), visibility="private"
    ).json()["id"]
    reader = claims(principal="bob", role="reader")

    def ask(question, **scope):
        return client.post("/v1/ask", json={"question": question, **scope}, headers=reader).json()

    question = "国内出差结束20天了，还能报销吗？"
    assert ask(question, document_id=private_id)["refused"]
    assert ask(question, document_id=public_id, chunk_ordinal=1)["refused"]
    assert "25日内" in ask(question, document_id=public_id, chunk_ordinal=2)["answer"]
    assert [entry["document_id"] for entry in ask(question)["citations"]] == [public_id]
    assert ask("国内出差报销的餐补什么时候发放到账？", document_id=public_id)["refused"]

    result = ask(
        "因公出国和国内出差的报销期限分别是多久？",
        document_id=public_id,
        chunk_ordinal=1,
    )
    assert "12日内" in result["answer"]
    assert "未找到唯一适用的国内出差报销期限" in result["answer"]
    assert [item["ordinal"] for item in result["citations"]] == [1]


def test_domestic_policy_pdf_preserves_dates_and_scope(client, monkeypatch):
    """软换行后的期限、表单和凭证可从完整段查到，单段查询不读取后续页。"""
    pages = [
        """- 1 -
国内差旅费管理办法
第一条  申请人应在差旅活动结束后4 个月内办理报
销手续，超过4 个月须书面说明原因并经部门（项目）
负责人批准，且最长不得超过7 个月。
第二条  差旅费报销时须填写差旅费报销单
或网上预约单。
项目负责人差旅费报销时应由分管领导审批。
第三条  出差期间的会议费、培训费凭会议通知或主办方
证明文件，连同当次差旅费同时报销。
第四条  差旅费报销时应当提供完整的往返车船票、住
宿费发票等凭证，报销飞机票时，需附登机牌，登机牌
遗失的，需出具说明方可报销。
第五条  出差报销时，所提供差旅行程凭证不完""",
        """- 2 -
整的，需提供佐证材料或说明原因，经项目负责人加
签同意后方可报销。""",
    ]
    monkeypatch.setattr("myproject_kb.parsing.pdf_pages", lambda _: pages)
    document_id = upload(client, "synthetic.pdf", b"synthetic pdf bytes").json()["id"]

    def ask(question, **scope):
        return client.post(
            "/v1/ask",
            json={"question": question, "document_id": document_id, **scope},
            headers=claims(),
        ).json()

    general = ask("出差结束后一个月内办理报销手续，需要提供哪些凭证？")
    for phrase in (
        "常规期限更长",
        "4个月内",
        "书面说明原因",
        "部门（项目）负责人批准",
        "最长不得超过7个月",
        "报销单或网上预约单",
        "往返车船票、住宿费发票",
        "会议通知或主办方证明文件",
    ):
        assert phrase in general["answer"]
    assert "分管领导审批" not in general["answer"]
    assert "登机牌" not in general["answer"]
    assert [item["page"] for item in general["citations"]] == [1]

    elapsed = ask("国内出差结束已经20天了，现在还能办理报销吗？")
    assert "仍在办理期限内" in elapsed["answer"]
    late = ask("国内出差回来超过4个月才报销，要补什么手续，最晚什么时候交？")
    assert "已超过常规期限" in late["answer"]
    assert "书面说明原因" in late["answer"]
    assert "最长不得超过7个月" in late["answer"]
    assert "报销表单" not in late["answer"]
    compare = ask("因公出国回来，报销期限和国内出差的一样吗？")
    assert "4个月内" in compare["answer"]
    assert "未找到唯一适用的因公出国报销期限" in compare["answer"]
    overseas = ask("因公临时出国人员应在回国后多少日内报销？")
    assert overseas["refused"]
    assert not overseas["citations"]

    lost = ask("车票丢了，只有付款记录，还能报销吗？")
    assert "经项目负责人加签同意" in lost["answer"]
    assert "资料不足以确认仅凭付款记录能否报销" in lost["answer"]
    assert "登机牌" not in lost["answer"]
    assert [item["page"] for item in lost["citations"]] == [1, 2]
    scoped = ask("车票丢了，只有付款记录，还能报销吗？", chunk_ordinal=1)
    assert "经项目负责人加签同意" not in scoped["answer"]
    assert all(item["page"] == 1 for item in scoped["citations"])
