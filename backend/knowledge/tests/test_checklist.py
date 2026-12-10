import pytest

from myproject_kb.checklist import (
    MAX_ITEMS,
    ChecklistTooLarge,
    extract,
    prepare_checklist,
    read_checklist,
    read_source,
)
from myproject_kb.db import connect
from myproject_kb.policy_text import source_passages
from myproject_kb.runs_store import is_checklist


def test_checklist_keeps_source_order_text_and_ordinals():
    fields = extract(
        [
            {
                "ordinal": 1,
                "text": "# 报销须知\n一、办理条件：申请人须为在职员工。；办理时限：五个工作日内。",
            },
            {"ordinal": 2, "text": "**所需材料**：\n（一）报销申请表"},
            {"ordinal": 3, "text": "2. 发票原件\n## 办理流程\n1. 财务进行登记。"},
        ]
    )
    assert fields == [
        {
            "key": "conditions",
            "status": "found",
            "items": [{"text": "申请人须为在职员工。", "ordinal": 1}],
        },
        {
            "key": "materials",
            "status": "found",
            "items": [
                {"text": "（一）报销申请表", "ordinal": 2},
                {"text": "2. 发票原件", "ordinal": 3},
            ],
        },
        {"key": "deadline", "status": "found", "items": [{"text": "五个工作日内。", "ordinal": 1}]},
    ]


@pytest.mark.parametrize(
    ("source", "expected"),
    [
        (
            "申请人须年满十八周岁。\n申请人须提交有效身份证明。\n办理地点：二楼。",
            {"conditions": "申请人须年满十八周岁。", "materials": "申请人须提交有效身份证明。"},
        ),
        (
            "提交材料后由窗口确认。\n自受理之日起三个工作日内完成审核。",
            {"deadline": "自受理之日起三个工作日内完成审核。"},
        ),
        ("办理流程：先在窗口领取号码。\n窗口将在下周调整。", {}),
    ],
)
def test_checklist_uses_explicit_statements_and_leaves_missing_fields_empty(source, expected):
    fields = extract([{"ordinal": 5, "text": source}])
    assert len(fields) == 3
    for field in fields:
        text = expected.get(field["key"])
        assert field == {
            "key": field["key"],
            "status": "found" if text else "missing",
            "items": [{"text": text, "ordinal": 5}] if text else [],
        }


def test_checklist_rejects_excess_items_instead_of_saving_partial_results():
    lines = ["所需材料：", *(f"{index}. 申请表 {index}" for index in range(1, MAX_ITEMS + 2))]
    assert len(extract([{"ordinal": 1, "text": "\n".join(lines[:-1])}])[1]["items"]) == MAX_ITEMS
    with pytest.raises(ChecklistTooLarge):
        extract([{"ordinal": 1, "text": "\n".join(lines)}])


def test_checklist_extracts_lists_introduced_by_field_labels():
    fields = extract(
        [
            {"ordinal": 1, "text": "办理条件包括以下条件：\n申请人已在本地登记"},
            {"ordinal": 2, "text": "所需材料如下：\n1. 申请表\n2. 身份证复印件"},
        ]
    )
    assert fields[0]["items"] == [{"text": "申请人已在本地登记", "ordinal": 1}]
    assert fields[1]["items"] == [
        {"text": "1. 申请表", "ordinal": 2},
        {"text": "2. 身份证复印件", "ordinal": 2},
    ]
    assert fields[2]["status"] == "missing"


def test_travel_checklist_retains_context_and_distinct_evidence():
    """用合成条文核对一般与特殊报销要求，条文编号和期限可以变化。"""
    rows = [
        {"ordinal": 2, "text": "## 因公出国"},
        {
            "ordinal": 3,
            "text": "第九条 出国人员应在回国后十日内报销。报销时须持派遣批准单和机票行程单。",
        },
        {
            "ordinal": 4,
            "text": (
                "## 报销管理\n"
                "第十条 因公出差需填写《出差申请单》，由财务负责人进行\n"
                "审核，审核通过后作为报账凭据。\n"
                "第十一条 出差结束后两周内办理报销，差旅费报销时应提交申请单、会议通知和住宿费发票。\n"
                "第十二条 住宿费发票未注明人数时，需由宾馆提供住宿流水单。"
            ),
        },
        {
            "ordinal": 7,
            "text": (
                "第十三条 实际发生交通费用但车船票丢失的，须提供购票凭证和付款记录，"
                "由本人附情况说明，经主管审核后方可报销。"
                "住宿费发票丢失的，须补交盖章发票复印件和支付凭证。"
            ),
        },
        {
            "ordinal": 8,
            "text": (
                "第十四条 会议单位统一安排食宿且费用自理的，凭主办方出具的通知和票据报销住宿费。"
            ),
        },
    ]
    conditions, materials, deadline = extract(rows)
    assert conditions["items"] == [
        {"scenario": "车船票遗失", "ordinal": 7, "text": "经主管审核后方可报销。"},
    ]
    assert [(item["scenario"], item["ordinal"]) for item in materials["items"]] == [
        ("因公出国", 3),
        ("国内差旅", 4),
        ("国内差旅", 4),
        ("国内差旅住宿凭证", 4),
        ("车船票遗失", 7),
        ("住宿费发票遗失", 7),
        ("会议及培训住宿", 8),
    ]
    assert [(item["scenario"], item["ordinal"]) for item in deadline["items"]] == [
        ("因公出国", 3),
        ("国内差旅", 4),
    ]
    for item in conditions["items"] + materials["items"] + deadline["items"]:
        source = next(row["text"] for row in rows if row["ordinal"] == item["ordinal"])
        assert item["text"] in source
    assert "审核通过后作为报账凭据" in materials["items"][1]["text"]
    assert "未注明人数" in materials["items"][3]["text"]
    assert "经主管审核" in materials["items"][4]["text"]
    assert "盖章发票复印件" in materials["items"][5]["text"]
    assert "费用自理" in materials["items"][6]["text"]


def test_checklist_keeps_previous_format_readable():
    assert is_checklist({"format": "checklist-v1"})
    assert is_checklist({"format": "checklist-v2"})
    assert is_checklist({"format": "checklist-v3"})
    assert not is_checklist({"format": "future-format"})
    assert not is_checklist([])


def test_travel_pdf_checklist_keeps_complete_rules_and_all_relevant_chunks():
    """合成差旅制度跨页摘录时，应能分别回查原文两半。"""
    text = [
        (
            "第六章  报销管理\n"
            "第二十条  出差人员应当在差旅活动结束后3 个月内办理报\n"
            "销手续，超过3 个月的需由出差人书面说明理由并经部门（项目）\n"
            "负责人批准，且最长不得超过6 个月。\n"
            "第二十一条  差旅费报销时须填写学校差旅费报销单\n"
            "或网上预约单，网上预约报销时应选择出差人员的职称。"
        ),
        (
            "第二十二条  住宿费发票应注明住宿天数、人数和单价。 如因\n"
            "宾馆条件限制无法在发票上体现天数、人数、单价，出差人报销时应附\n"
            "注明这些信息的结算清单并加盖宾馆印章。\n"
            "出差人发生会议费、培训费等费用及各种补贴，凭会议、\n"
            "培训通知或主办方有效证明文件，连同当次差旅费同时报销，事后不予补报。\n"
            "第二十三条  差旅费报销时应提供完整的往返车船票、住\n"
            "宿费发票等相关凭证，报销飞机票时，需附机票发票和登机牌，\n"
            "登机牌遗失的，需由出差人出具说明方可报销。\n"
            "第二十四条  出差人员报销时，所提供差旅行程凭证不完"
        ),
        (
            "- 8 -\n"
            "整，如城市间交通费不连续、仅有住宿费发票等情况的，出差人\n"
            "需提供佐证材料或行程不完整原因的情况说明，经项目负责人加\n"
            "签同意后，方可报销交通费、住宿费，并领取相关补助费用，且\n"
            "补助费用领取天数不得超过10 天，否则不予报销。\n"
            "第二十五条  公务出差原则上不得自驾车。"
        ),
    ]
    rows = [
        {
            "text": block,
            "ordinal": ordinal,
            "page": page,
            "document_id": "sample",
            "filename": "样本.pdf",
            "line_start": None,
            "line_end": None,
        }
        for ordinal, page, block in zip((10, 11, 12), (7, 7, 8), text, strict=True)
    ]
    saved = prepare_checklist("sample", rows)
    conditions, materials, deadline = (field["items"] for field in saved["fields"])
    assert [ref["ordinal"] for ref in saved["references"]] == [10, 11, 12]
    assert "3个月内办理报销手续" in deadline[0]["text"]
    assert "最长不得超过6个月" in deadline[0]["text"]
    assert "书面说明理由并经部门（项目）负责人批准" in conditions[0]["text"]
    assert any("差旅费报销单或网上预约单" in item["text"] for item in materials)
    assert any("往返车船票、住宿费发票" in item["text"] for item in materials)
    assert any("结算清单并加盖宾馆印章" in item["text"] for item in materials)
    assert all("登机牌" not in item["text"] for item in materials if item["scenario"] == "国内差旅")
    assert [item["text"] for item in materials if item["scenario"] == "飞机票报销"] == [
        "报销飞机票时，需附机票发票和登机牌"
    ]
    assert [
        item["text"] for item in materials if item["scenario"] == "会议、培训费用及相关补贴"
    ] == [
        (
            "出差人发生会议费、培训费等费用及各种补贴，凭会议、培训通知或主办方有效证明文件，"
            "连同当次差旅费同时报销，事后不予补报。"
        )
    ]
    assert [item["text"] for item in materials if item["scenario"] == "登机牌遗失"] == [
        "登机牌遗失的，需由出差人出具说明方可报销。"
    ]
    assert not any(item["scenario"] == "车船票遗失" for item in materials)
    for group in (conditions, materials):
        incomplete = next(item for item in group if item["scenario"] == "行程凭证不完整")
        assert incomplete["ordinal"] == 11
        assert incomplete["ordinals"] == [11, 12]
        assert "差旅行程凭证不完整" in incomplete["text"]
        assert "提供佐证材料或行程不完整原因的情况说明" in incomplete["text"]
        assert "经项目负责人加签同意后" in incomplete["text"]
        assert "补助费用领取天数不得超过10天" in incomplete["text"]


def test_policy_passages_do_not_join_missing_pages_or_nonconsecutive_chunks():
    rows = [
        {"ordinal": 3, "page": 5, "text": "第二条 报销材料包括申请"},
        {"ordinal": 5, "page": 5, "text": "表及部分证明"},
        {"ordinal": 6, "page": 7, "text": "文件。"},
    ]
    assert list(source_passages(rows)) == [
        ("第二条报销材料包括申请", (3,)),
        ("表及部分证明", (5,)),
        ("文件。", (6,)),
    ]


def test_checklist_hides_title_and_quotes_when_a_shared_source_is_no_longer_visible(
    client, database
):
    headers = {
        "Authorization": "Bearer synthetic-service-token-only",
        "X-KB-Workspace": "synthetic-workspace",
        "X-KB-Principal": "document-owner",
        "X-KB-Role": "writer",
    }
    uploaded = client.post(
        "/v1/documents",
        params={"filename": "专用事项.txt", "visibility": "workspace"},
        content="所需材料：专用回执".encode(),
        headers=headers,
    )
    assert uploaded.status_code == 200
    document_id = uploaded.json()["id"]
    acl = ("synthetic-workspace", "checklist-owner")
    _, rows = read_source(database, acl, document_id)
    saved = prepare_checklist(document_id, rows)
    assert read_checklist(database, acl, saved)[2]["source_status"] == "available"
    # 服务暂未开放可见范围编辑接口，使用测试库模拟保存清单后收紧权限。
    with connect(database) as db:
        db.execute("UPDATE documents SET visibility = 'private' WHERE id = %s", (document_id,))
        db.commit()
    title, citations, result = read_checklist(database, acl, saved)
    assert title == {"kind": "checklist", "request": "办事清单"}
    assert citations == []
    assert result["source_status"] == "unavailable"
    assert all(
        field["status"] == "unavailable" and field["items"] == [] for field in result["fields"]
    )
