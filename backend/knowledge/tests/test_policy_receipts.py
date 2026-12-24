"""检查凭证遗失条款的适用对象，以及行程不完整时应保留的限定。"""

import pytest

from myproject_kb.policy_receipts import (
    BOARDING_PASS_LOSS,
    FARE_LOSS,
    INCOMPLETE_TRIP,
    LODGING_RECEIPT_LOSS,
    receipt_question_topics,
    receipt_rule,
)


@pytest.mark.parametrize(
    ("question", "topics"),
    [
        ("火车票弄丢了，有付款截图和住宿费发票，能报销吗？", (FARE_LOSS,)),
        ("车票没丢但登机牌丢了，怎么补？", (BOARDING_PASS_LOSS,)),
        ("我没有弄丢住宿费发票，只是不见了返程车票。", (FARE_LOSS,)),
        ("酒店的发票遗失，补普通复印件可以吗？", (LODGING_RECEIPT_LOSS,)),
        ("找不到高铁票了，能不能报销？", (FARE_LOSS,)),
        ("返程票据没找到，差旅行程凭证不完整还要补什么？", (INCOMPLETE_TRIP,)),
        ("住宿费发票没丢，票面信息不全要补什么？", ()),
        ("酒店发票遗失了，按什么规定报销？\n好的，帮我办理一下，登机牌也弄丢了。", (BOARDING_PASS_LOSS, LODGING_RECEIPT_LOSS)),
        ("酒店发票遗失了，登机牌还找不到。", (BOARDING_PASS_LOSS, LODGING_RECEIPT_LOSS)),
        ("酒店发票遗失了，登机牌也没丢。", (LODGING_RECEIPT_LOSS,)),
    ],
)
def test_receipt_question_routes_by_affected_document(question, topics):
    assert receipt_question_topics(question) == topics


def test_boarding_pass_loss_excludes_normal_rail_and_lodging_materials():
    boarding = "登机牌遗失的，需由出差人书面说明后办理报销。"
    sentence = "出差报销应交往返车船票或住宿费发票，航空出行需提交登机牌，" + boarding
    assert receipt_rule(sentence) == (BOARDING_PASS_LOSS, boarding)
    assert receipt_rule("报销人应提交交通票据和住宿费发票。") is None
    assert receipt_rule("报销时应提供原件，登机牌遗失情况另行处理。") is None


@pytest.mark.parametrize(
    ("sentence", "topic"),
    [
        (
            (
                "实际已发生城市间交通费，车（船）票遗失的，须提供购票依据、付款记录、说明，"
                "由主管批准后报销。"
            ),
            FARE_LOSS,
        ),
        (
            "住宿费发票遗失的，须提供原酒店盖章的复印件、支付凭证和书面情况说明。",
            LODGING_RECEIPT_LOSS,
        ),
        (
            (
                "出差人员报销时，差旅行程凭证不完整，例如只有住宿发票，应提供行程佐证材料或原因说明，"
                "经项目负责人加签同意后方可报销，且补助天数不得超过8天。"
            ),
            INCOMPLETE_TRIP,
        ),
    ],
)
def test_receipt_rule_preserves_conditions(sentence, topic):
    assert receipt_rule(sentence) == (topic, sentence)
