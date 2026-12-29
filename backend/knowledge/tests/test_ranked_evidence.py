from test_service import claims, upload

from myproject_kb.parsing import CHUNK_SIZE
from myproject_kb.search import CANDIDATE_LIMIT
from myproject_kb.vector_v1 import features


def test_ranked_evidence_keeps_lexical_only_matches(client):
    text = "领取伙食补助须填表。"
    question = "餐补"
    assert features(question).isdisjoint(features(text))
    uploaded = upload(client, "meal.txt", text.encode())
    assert uploaded.status_code == 200, uploaded.text

    reader = claims(principal="reader", role="reader")
    response = client.post("/v1/evidence/ranked", headers=reader, json={"question": question, "scope_question": question})
    assert response.status_code == 200, response.text
    assert [(item["document_id"], item["text"]) for item in response.json()["citations"]] == [
        (uploaded.json()["id"], text)
    ]


def test_ranked_evidence_keeps_weak_matches_and_original_scope(client, database):
    from myproject_kb.db import connect

    def add(workspace, principal, title, content, visibility="workspace"):
        reply = upload(client, title, content.encode(), claims(workspace, principal), visibility)
        assert reply.status_code == 200, reply.text
        return reply.json()["id"]

    company = add("robot-chat", "writer", "公司.md", "# 本公司差旅制度\n\n出车申请需要提早两个工作日。")
    add("robot-chat", "writer", "公开.md", "出车申请按自然日计算，可报销交通费。")
    add("robot-chat", "writer", "私有.md", "本公司出车申请由主管审核，可报销交通费。", "private")
    add("other", "writer", "外部.md", "本公司出车申请经项目经理复核。")
    reader = claims("robot-chat", "reader", "reader")
    original = "我们公司出车申请如果在上个月没办完，要补交多少元？"
    payload = {"question": "出车申请", "scope_question": original}
    result = client.post("/v1/evidence/ranked", headers=reader, json=payload)
    assert result.status_code == 200, result.text
    ranked = result.json()
    assert [item["document_id"] for item in ranked["citations"]] == [company]
    assert "两个工作日" in ranked["citations"][0]["text"]
    check = {"scope_question": original, "references": ranked["references"]}
    assert client.post("/v1/evidence/validate", headers=reader, json=check).json() == {"valid": True}
    with connect(database) as db:
        db.execute("UPDATE chunks SET text = text || '已修改。' WHERE document_id = %s", (company,))
    assert client.post("/v1/evidence/validate", headers=reader, json=check).json() == {"valid": False}
    check["references"] = client.post("/v1/evidence/ranked", headers=reader, json=payload).json()["references"]
    assert client.post("/v1/evidence/validate", headers=reader, json=check).json() == {"valid": True}
    with connect(database) as db:
        db.execute("UPDATE documents SET visibility = 'private' WHERE id = %s", (company,))
    assert client.post("/v1/evidence/validate", headers=reader, json=check).json() == {"valid": False}


def test_ranked_lookup_and_validation_use_explicit_organization_scope(client):
    public_prefix = "临时跨组交接由行业联络员复核，"
    recipient = "申请人向"
    continuation = "本单位提交记录。"
    padding = "甲" * (CHUNK_SIZE - len(public_prefix + recipient))
    sources = {}
    for filename, body in (
        ("current.md", "- 本单位的临时跨组交接由轮值协调员复核。"),
        ("related.txt", "以下为交接说明。我们单位的长期跨组交接由项目主管复核。"),
        ("public.txt", f"{public_prefix}{recipient}\n{continuation}"),
        ("split.txt", f"{public_prefix}{padding}{recipient}\n{continuation}"),
    ):
        response = upload(client, filename, body.encode())
        assert response.status_code == 200, response.text
        sources[filename] = response.json()["id"]

    reader = claims(principal="reader", role="reader")
    query = "跨组交接"
    organization_question = "我们单位的临时跨组交接由谁复核？"

    def ranked(scope):
        response = client.post("/v1/evidence/ranked", headers=reader, json={"question": query, "scope_question": scope})
        assert response.status_code == 200, response.text
        return {reference["document_id"]: reference for reference in response.json()["references"]}

    def valid(references, scope):
        response = client.post("/v1/evidence/validate", headers=reader, json={"scope_question": scope, "references": references})
        assert response.status_code == 200, response.text
        return response.json()["valid"]

    unscoped = ranked(query)
    assert unscoped.keys() == set(sources.values())
    scoped = ranked(organization_question)
    assert scoped.keys() == {sources["current.md"], sources["related.txt"]}
    assert valid(list(scoped.values()), organization_question) is True
    for filename in ("public.txt", "split.txt"):
        reference = unscoped[sources[filename]]
        assert valid([reference], query) is True
        assert valid([reference], organization_question) is False


def test_ranked_literal_match_precedes_alias_only_candidates_at_cutoff(client):
    aliases = set()
    for index in range(CANDIDATE_LIMIT):
        alias = upload(client, f"alias-{index}.txt", f"领取伙食补助须填表，记录编号 {index}。".encode())
        assert alias.status_code == 200, alias.text
        aliases.add(alias.json()["id"])
    literal = upload(client, "literal.txt", "领取餐补须填表。".encode())
    assert literal.status_code == 200, literal.text
    question = "餐补"
    reader = claims(principal="reader", role="reader")
    response = client.post("/v1/evidence/ranked", headers=reader, json={"question": question, "scope_question": question})
    assert response.status_code == 200, response.text
    direct, *remaining = [item["document_id"] for item in response.json()["citations"]]
    assert direct == literal.json()["id"]
    assert len(remaining) == len(set(remaining)) == CANDIDATE_LIMIT - 1
    assert set(remaining) <= aliases


def test_nontravel_department_recall_excludes_public_recipient_wording_and_private_documents(client):
    sources = {}
    for name, text, visibility in (
        ("department.md", "# 本部门设备归还规程\n\n设备归还由资产协调员签字。", "workspace"),
        ("public.txt", "设备归还由公共联络员签字，申请人向我司提交记录。", "workspace"),
        ("private.md", "# 本部门设备归还规程\n\n设备归还由私有项目负责人签字。", "private"),
    ):
        uploaded = upload(client, name, text.encode(), visibility=visibility)
        assert uploaded.status_code == 200, uploaded.text
        sources[name] = uploaded.json()["id"]

    reader = claims(principal="reader", role="reader")
    owner = claims(role="reader")
    query = "设备归还"
    scope = "咱们部门的设备归还由谁签字？"

    def ranked(headers, scope_question):
        result = client.post("/v1/evidence/ranked", headers=headers, json={"question": query, "scope_question": scope_question})
        assert result.status_code == 200, result.text
        return {item["document_id"]: item for item in result.json()["references"]}

    def valid(headers, reference):
        result = client.post("/v1/evidence/validate", headers=headers, json={"scope_question": scope, "references": [reference]})
        assert result.status_code == 200, result.text
        return result.json()["valid"]

    public = ranked(reader, query)
    assert public.keys() == {sources["department.md"], sources["public.txt"]}
    scoped = ranked(reader, scope)
    assert scoped.keys() == {sources["department.md"]}
    assert valid(reader, scoped[sources["department.md"]])
    assert not valid(reader, public[sources["public.txt"]])
    private = ranked(owner, scope)[sources["private.md"]]
    assert valid(owner, private)
    assert not valid(reader, private)
