"""识别差旅凭证遗失或不完整的情形，供问答和清单复用。"""

import re

FARE_LOSS = "车船票遗失"
BOARDING_PASS_LOSS = "登机牌遗失"
LODGING_RECEIPT_LOSS = "住宿发票遗失"
INCOMPLETE_TRIP = "行程凭证不完整"
RECEIPT_TYPES = {"fare_ticket": FARE_LOSS, "boarding_pass": BOARDING_PASS_LOSS, "hotel_invoice": LODGING_RECEIPT_LOSS}

RECEIPTS = (
    (BOARDING_PASS_LOSS, r"登机(?:牌|凭证)"),
    (LODGING_RECEIPT_LOSS, r"(?:住宿(?:费)?|酒店|宾馆)(?:的)?(?:发票|票据|收据)"),
    (FARE_LOSS, r"(?:车[（(]船[）)]|车[、/／]?船|火车|列车|高铁|动车|铁路|汽车|车|船)票|交通票据"),
)
INCOMPLETE = re.compile(
    r"(?:差旅)?行程(?:凭证|票据|单据|材料)?(?:不完整|不全|缺失)|城市间交通费不连续"
)
QUESTION_LOSS = r"遗失|丢[失了掉]?|弄[丢没]|找不[到着]|不见了?|没了|没有了|缺了"
RULE_LOSS = r"遗失|丢失|灭失"
LOSS_PREFIX = r"(?<!没)(?<!未)(?<!无)(?<!没有)(?<!弄)"
RULE_ACTION = re.compile(
    r"提供|提交|出具|补交|补开|补办|补打|补领|补充|(?:书面|情况|原因)说明"
    r"|可凭|凭.{1,20}报销|不(?:予|得)报销"
)
CLAUSE_BOUNDARY = re.compile(r"[，,；;]")

QUESTION_PATTERNS = tuple(
    (
        topic,
        re.compile(
            rf"(?:{receipt})(?:的?[原正]件)?(?:也|还|同样)?(?:不小心|不慎|已经|已|被|给)?(?:{QUESTION_LOSS})"
            rf"|{LOSS_PREFIX}(?:{QUESTION_LOSS})(?:了|的)?"
            rf"(?:往返|返程|去程|回程|原来|原始|纸质|电子)?(?:{receipt})"
        ),
    )
    for topic, receipt in RECEIPTS
)
RULE_PATTERNS = tuple(
    (
        topic,
        re.compile(
            rf"(?:{receipt})(?:的?[原正]件)?(?:不慎)?(?:{RULE_LOSS})"
            rf"|{LOSS_PREFIX}(?:{RULE_LOSS})(?:往返|原始|纸质|电子)?(?:{receipt})"
        ),
    )
    for topic, receipt in RECEIPTS
)


def receipt_question_topics(question: str) -> tuple[str, ...]:
    """用凭证与遗失表达的邻接关系定位问题，避免把同句提到的其他凭证当成遗失。"""
    topics = tuple(topic for topic, pattern in QUESTION_PATTERNS if pattern.search(question))
    if not topics and INCOMPLETE.search(question):
        return (INCOMPLETE_TRIP,)
    return topics


def receipt_rule(sentence: str) -> tuple[str, str] | None:
    """从一个逻辑句摘出情形和处理办法，保留费用前提、补件、审批及补助限制。"""
    if not RULE_ACTION.search(sentence):
        return None
    matches = [
        (match.start(), match.end(), topic)
        for topic, pattern in RULE_PATTERNS
        if (match := pattern.search(sentence))
    ]
    if not matches:
        return (INCOMPLETE_TRIP, sentence) if INCOMPLETE.search(sentence) else None

    # 原句可能先列一般凭证，再说明某种凭证遗失的处理方法。只摘录实际适用的分句。
    start, end, topic = min(matches)
    if len(matches) > 1 or not RULE_ACTION.search(sentence, end):
        # 一句中确有多个不同的遗失对象，或办理动作只出现在遗失说明之前，留给通用抽取。
        return None
    if topic == BOARDING_PASS_LOSS and RULE_ACTION.search(sentence, 0, start):
        previous = [match.end() for match in CLAUSE_BOUNDARY.finditer(sentence, 0, start)]
        if previous:
            sentence = sentence[previous[-1] :].strip()
    return topic, sentence
