
from .db import Connection, Row, connect
from .folders import attach_folder_paths
from .search import CITATION_FIELDS, document_scope, question_scope

"""从可读制度原文回答常见的差旅报销办理问题。"""

import re
from collections import defaultdict
from contextlib import nullcontext
from dataclasses import dataclass
from pathlib import PurePath

from .policy_receipts import (
    BOARDING_PASS_LOSS,
    FARE_LOSS,
    INCOMPLETE_TRIP,
    LODGING_RECEIPT_LOSS,
    receipt_question_topics,
    receipt_rule,
)
from .policy_text import policy_sentences, source_passages

DOMESTIC = re.compile(r"国内|境内|出差|差旅|开会")
OVERSEAS = re.compile(r"出国|回国|国外|出境|境外|返境")
COMPARE = re.compile(r"一样|相同|区别|不同|分别|比较|对比|相比")
DEADLINE = re.compile(
    r"期限|时限|最迟|最晚|什么时候|何时|多久|多少[天日]|几[天日]|[天日]内|还能|来得及|逾期"
)
MATERIAL = re.compile(r"材料|交什么|带什么|提交什么|拿什么|凭证|单据|手续|票据")
HOTEL = re.compile(r"住宿费|住宿|酒店|宾馆")
TRAIN_ROUND_TRIP = re.compile(r"(?:火车|高铁).*(?:往返|来回)|(?:往返|来回).*(?:火车|高铁)")
TRIP_END = re.compile(r"(?:出差|差旅)(?:活动|任务)?(?:结束|完成|返回)后")
RETURN = re.compile(r"(?:回国|返国|返境|回境|出国返回|出境返回)后")
EXPENSE_DEADLINE = re.compile(
    r"(?P<count>[0-9０-９]+|[一二两三四五六七八九十百]+)\s*"
    r"(?P<unit>个?工作[天日]|个?[天日月])\s*(?:之?内|以前|之前)"
)
LATE_DURATION = re.compile(
    r"超过\s*(?P<count>[0-9０-９]{1,4}|[一二两三四五六七八九十]+)\s*(?P<unit>个?[天日月])"
)
ELAPSED = re.compile(r"(?:已经|已|过了|(?:出差|差旅)(?:活动)?结束)\s*([0-9０-９]{1,4})\s*[天日]")
DOCUMENTS = re.compile(r"提供|提交|凭(?:借|持)?|须持|出具|附上")
MATERIAL_CLAUSE = re.compile(r"[，,](?=(?:差旅费)?报销时)")
GENERAL_RECEIPTS = re.compile(r"(?:差旅费|国内出差)报销(?:时)?(?:应当|须|应|需)?(?:提供|提交|持)")
REIMBURSEMENT_FORM = re.compile(
    r"^(?:国内)?差旅费报销(?:时)?(?:应当|须|应|需)填写[^。！？]*(?:报销单|预约单)"
)
CONFERENCE_PROOF = re.compile(
    r"(?:会议费|培训费)[^。！？]*凭[^。！？]*(?:通知|证明)[^。！？]*当次差旅费[^。！？]*报销"
)
RECEIPT_TOPICS = {FARE_LOSS, BOARDING_PASS_LOSS, LODGING_RECEIPT_LOSS, INCOMPLETE_TRIP}
CHINESE_DIGITS = {character: digit for digit, character in enumerate("零一二三四五六七八九")}
CHINESE_DIGITS["两"] = 2
APPROVAL = re.compile(
    r"(?:因公)?出差(?:需|须|应)[^。！？]*申请单[^。！？]*(?:审核|审批)[^。！？]*(?:报账|报销)凭据[。]?"
)
HOTEL_DETAILS = re.compile(
    r"(?:住宿费|住宿)发票(?:应|须|需)[^。！？]*[。]"
    r"(?:如|若)[^。！？]*(?:住宿流水单|结算清单)[^。！？]*[。]?"
)
DEPENDENT_ITEMS = ("发票复印件", "书面情况说明", "支付凭证", "付款记录", "订票记录", "登机证明")
DEPENDENT_REFERENCE = re.compile(
    rf"(?P<item>{'|'.join(DEPENDENT_ITEMS)})"
    r"(?:的)?(?:具体)?要求(?:另)?(?:参)?见《(?P<title>[^《》]+)》"
)
POLICY_POINTER = re.compile(r"(?:具体)?要求(?:另)?(?:参)?见|详见|另见|参见|见附[件表录]|另行规定")
RECEIPT_DENIAL = re.compile(r"(?:遗失|丢失|灭失)(?:的|后)?[，,：:\s]*(?:一律)?不(?:予|得)报销")


@dataclass(frozen=True)
class QuestionFocus:
    """按问题明确表达的出差范围和办理事项选择原文。"""

    subjects: tuple[str, ...]
    deadline: bool
    materials: bool
    elapsed_days: int | None = None


def question_focus(question: str) -> QuestionFocus | None:
    """口语只决定查哪条规则；未识别的问题仍走通用检索。"""
    if topics := receipt_question_topics(question):
        return QuestionFocus(topics, False, True)
    if "报销" not in question:
        return None
    overseas = bool(OVERSEAS.search(question))
    domestic = bool(DOMESTIC.search(question))
    if not (overseas or domestic):
        return None
    materials = bool(MATERIAL.search(question))
    late = LATE_DURATION.search(question)
    if late and not MATERIAL.search(question.replace("手续", "")):
        materials = False
    deadline = bool(
        DEADLINE.search(question)
        or late
        or (materials and TRIP_END.search(question) and EXPENSE_DEADLINE.search(question))
    )
    if not (deadline or materials):
        return None
    # 凭证、期限指报销申请。提问如果是发放到账日期等后续环节，不套用申请时限。
    if re.search(r"到账|打款|发放|下款|拨付", question):
        return None
    subjects = ("因公出国",) if overseas else ("国内出差",)
    if overseas and re.search(r"国内|境内", question) and COMPARE.search(question):
        subjects = ("国内出差", "因公出国")
    elapsed = ELAPSED.search(question)
    return QuestionFocus(subjects, deadline, materials, int(elapsed[1]) if elapsed else None)


@dataclass(frozen=True)
class Passage:
    """回答采用的短摘录及其完整引用片段。"""

    sentence: str
    ordinals: tuple[int, ...]


def evidence_by_topic(rows: list[Row]) -> dict[str, list[Passage]]:
    """从一个文档挑选明确的办理句，防止相邻的国内和出国条款互作依据。"""
    found: dict[str, list[Passage]] = defaultdict(list)
    for row in rows:
        # TXT 中同一条审批要求也可能跨行，其引文仍是原段。
        if approval := APPROVAL.search(row["text"].replace("\n", "")):
            found["申请单审批"].append(Passage(approval[0], (row["ordinal"],)))
    previous: Passage | None = None
    deadline_scope: str | None = None
    sentences = (
        (sentence, ordinals)
        for paragraph, ordinals in source_passages([dict(row) for row in rows])
        for sentence in policy_sentences(paragraph)
    )
    for sentence, ordinals in sentences:
        passage = Passage(sentence, ordinals)
        if previous and set(previous.ordinals).intersection(ordinals):
            if details := HOTEL_DETAILS.search(previous.sentence + sentence):
                sources = tuple(dict.fromkeys((*previous.ordinals, *ordinals)))
                found["住宿发票明细"].append(Passage(details[0], sources))
        else:
            deadline_scope = None
        if (
            previous
            and deadline_scope
            and re.match(r"报销时", sentence)
            and DOCUMENTS.search(sentence)
        ):
            found[f"{deadline_scope}材料"].append(passage)
        previous = passage
        deadline_scope = None
        deadline_text, *material_text = MATERIAL_CLAUSE.split(sentence, maxsplit=1)
        if "报销" in deadline_text and EXPENSE_DEADLINE.search(deadline_text):
            if RETURN.search(deadline_text) and OVERSEAS.search(deadline_text):
                deadline_scope = "因公出国"
            elif TRIP_END.search(deadline_text) and not OVERSEAS.search(deadline_text):
                deadline_scope = "国内出差"
            if deadline_scope:
                found[f"{deadline_scope}期限"].append(
                    Passage(deadline_text.rstrip("。") + "。", ordinals)
                )
        if match := GENERAL_RECEIPTS.search(sentence):
            # 飞机和登机牌的额外手续只适用于航空出行。
            requirement = re.split(r"[，,](?=报销飞机票时)", sentence[match.start() :], 1)[0]
            topic = "因公出国材料" if OVERSEAS.search(sentence) else "国内出差材料"
            found[topic].append(Passage(requirement.rstrip("。") + "。", ordinals))
        elif material_text and deadline_scope and DOCUMENTS.search(material_text[0]):
            found[f"{deadline_scope}材料"].append(Passage(material_text[0], ordinals))
        if REIMBURSEMENT_FORM.search(sentence):
            found["通用报销单"].append(passage)
        if CONFERENCE_PROOF.search(sentence):
            found["会议培训附件"].append(passage)
        if receipt := receipt_rule(sentence):
            topic, requirement = receipt
            found[topic].append(Passage(requirement, ordinals))
        if "公务卡" in sentence and HOTEL.search(sentence) and not OVERSEAS.search(sentence):
            found["公务卡"].append(passage)
        if re.search(r"没有合法票据.*不予报销", sentence):
            found["合法票据"].append(passage)
    return found


def duration(text: str) -> tuple[int, str] | None:
    """读取起算点后的首个期限；工作日保持为单独单位。"""
    match = EXPENSE_DEADLINE.search(text)
    if match is None:
        return None
    value = match["count"]
    if value.isdecimal() and len(value) <= 4:
        count = int(value)
    elif value in CHINESE_DIGITS:
        count = CHINESE_DIGITS[value]
    elif re.fullmatch(r"[一二三四五六七八九]?十[一二三四五六七八九]?", value):
        tens, ones = value.split("十")
        count = CHINESE_DIGITS.get(tens, 1) * 10 + CHINESE_DIGITS.get(ones, 0)
    else:
        return None
    unit = match["unit"].removeprefix("个")
    return count, unit.replace("天", "日")


def within_deadline(days: int, period: tuple[int, str]) -> bool | None:
    """只有能确定的自然日比较才下结论；月数保留历法边界。"""
    count, unit = period
    if unit == "日":
        return days <= count
    if unit == "月":
        if days <= 28 * count:
            return True
        if days > 31 * count:
            return False
    return None


def add_receipt_answer(
    question: str, subject: str, found: dict[str, list[Passage]], add, missing: list[str]
) -> None:
    if subject in RECEIPT_TOPICS:
        if passages := found.get(subject):
            sentence = passages[0].sentence
            prefix = ""
            if subject == FARE_LOSS and "付款记录" in question and "情况说明" in sentence:
                prefix = "只有付款记录，材料还不齐。"
            if subject == LODGING_RECEIPT_LOSS and "复印件" in question and "盖" in sentence:
                prefix = "普通复印件不够。"
            add(subject, passages[0], prefix)
            if legal := found.get("合法票据"):
                add("票据要求", legal[0])
        elif subject in (FARE_LOSS, BOARDING_PASS_LOSS) and (
            fallback := found.get(INCOMPLETE_TRIP)
        ):
            missing.append(f"资料中未找到明确的{subject}补件规定。")
            if "付款记录" in question:
                missing.append("资料不足以确认仅凭付款记录能否报销。")
            add(INCOMPLETE_TRIP, fallback[0])
        else:
            missing.append(f"资料中未找到明确的{subject}补件规定。")
            if subject == LODGING_RECEIPT_LOSS and (details := found.get("住宿发票明细")):
                add("原有发票要求", details[0])
                if "复印件" in question:
                    missing.append("资料不足以确认普通复印件能否替代遗失的住宿发票。")


def add_deadline_answer(
    question: str, focus: QuestionFocus, subject: str, found, add, missing
) -> None:
    deadlines = {passage.sentence: passage for passage in found.get(f"{subject}期限", ())}
    if len(deadlines) == 1:
        passage = next(iter(deadlines.values()))
        prefix = ""
        period = duration(passage.sentence)
        if period and focus.elapsed_days is not None:
            within = within_deadline(focus.elapsed_days, period)
            if within is not None:
                overdue = "常规" if re.search(r"超过|逾期", passage.sentence) else ""
                prefix = (
                    f"已过 {focus.elapsed_days} 天，仍在办理期限内。"
                    if within
                    else f"已过 {focus.elapsed_days} 天，超过原文规定的{overdue}期限。"
                )
        elif period and (late := LATE_DURATION.search(question)):
            elapsed = duration(f"{late['count']}{late['unit']}内")
            if elapsed and elapsed[1] == period[1] and elapsed[0] >= period[0]:
                if re.search(r"超过|逾期", passage.sentence):
                    prefix = "已超过常规期限，须满足原文的逾期批准条件和最长时限。"
                else:
                    prefix = "题中所述时间已超过原文规定的期限。"
        elif period and focus.materials and TRIP_END.search(question):
            premise = duration(question)
            if premise and premise[1] == period[1] and premise[0] != period[0]:
                if premise[0] < period[0]:
                    prefix = "题中所述时间内仍可提交，制度规定的常规期限更长。"
                else:
                    prefix = "题中所述时间超过制度规定的常规期限。"
        add(f"{subject}报销期限", passage, prefix)
    else:
        missing.append(f"资料中未找到唯一适用的{subject}报销期限。")


def render_policy_answer(
    question: str, focus: QuestionFocus, found: dict[str, list[Passage]], sources: list[Row]
) -> tuple[list[str], list[Row]]:
    """逐项引用实际采用的证据；只在条件足以判断时给出结论。"""
    lines: list[str] = []
    rows: list[Row] = []
    numbers: dict[int, int] = {}
    missing: list[str] = []
    by_ordinal = {row["ordinal"]: row for row in sources}

    def add(label: str, passage: Passage, prefix: str = "") -> None:
        references: list[str] = []
        for ordinal in passage.ordinals:
            if ordinal not in numbers:
                rows.append(by_ordinal[ordinal])
                numbers[ordinal] = len(rows)
            references.append(f"[{numbers[ordinal]}]")
        lines.append(f"{label}：{prefix}{passage.sentence} {' '.join(references)}")

    for subject in focus.subjects:
        if subject in RECEIPT_TOPICS:
            add_receipt_answer(question, subject, found, add, missing)
            continue
        if focus.deadline:
            add_deadline_answer(question, focus, subject, found, add, missing)
        if focus.materials:
            materials = found.get(f"{subject}材料", [])
            forms = found.get("通用报销单", []) if subject == "国内出差" else []
            if materials:
                passage = materials[0]
                prefix = ""
                if (
                    subject == "国内出差"
                    and TRAIN_ROUND_TRIP.search(question)
                    and re.search(r"车(?:船)?票", passage.sentence)
                ):
                    prefix = "这次火车往返，城市间交通的凭证准备往返车票。"
                add(f"{subject}所需材料", passage, prefix)
            if forms:
                add("报销表单", forms[0])
            if subject == "国内出差" and (materials or forms):
                if approval := found.get("申请单审批"):
                    add("申请单审核", approval[0])
                if proof := found.get("会议培训附件"):
                    add("报销会议费、培训费等费用或补贴时", proof[0])
                lodging = bool(HOTEL.search(question))
                if lodging and (card := found.get("公务卡")):
                    add("住宿付款要求", card[-1])
                if (lodging or (materials and "住宿" in materials[0].sentence)) and (
                    details := found.get("住宿发票明细")
                ):
                    add("住宿发票明细", details[0])
            if not (materials or forms):
                missing.append(f"资料中未找到{subject}的报销材料要求。")
    return lines + missing, rows


def linked_requirement(rows: list[Row], item: str) -> Passage | None:
    matching: dict[str, Passage] = {}
    for paragraph, ordinals in source_passages(rows):
        for sentence in policy_sentences(paragraph):
            if sentence.startswith(item):
                matching.setdefault(sentence, Passage(sentence, ordinals))
    if len(matching) != 1:
        return None
    passage = next(iter(matching.values()))
    requirement = passage.sentence.removeprefix(item)
    if (
        "《" in requirement
        or POLICY_POINTER.search(requirement)
        or not re.match(r"(?:应当|应|须|需|必须|由)[^。！？]", requirement)
    ):
        return None
    return passage


def render_travel_checklist(
    question: str, focus: QuestionFocus, documents: dict[str, list[Row]]
) -> tuple[list[str], list[Row]] | None:
    if len(focus.subjects) != 1 or focus.subjects[0] not in RECEIPT_TOPICS:
        return None
    rules = {}
    for rows in documents.values():
        found = evidence_by_topic(rows)
        for passage in found.get(focus.subjects[0], ()):
            rules.setdefault(passage.sentence, (found, rows))
    if len(rules) != 1:
        return None
    sentence, (found, rows) = next(iter(rules.items()))
    if RECEIPT_DENIAL.search(sentence):
        return None
    lines, used = render_policy_answer(question, focus, found, rows)
    if "《" not in sentence and not POLICY_POINTER.search(sentence):
        return lines, used

    link = DEPENDENT_REFERENCE.search(sentence)
    if (
        link is None
        or sentence.count("《") != 1
        or POLICY_POINTER.search(sentence, 0, link.start())
        or POLICY_POINTER.search(sentence, link.end())
    ):
        return None
    sources = [rows for rows in documents.values() if PurePath(rows[0]["filename"]).stem == link["title"]]
    if len(sources) != 1 or (requirement := linked_requirement(sources[0], link["item"])) is None:
        return None
    numbers = {(row["document_id"], row["ordinal"]): index for index, row in enumerate(used, 1)}
    references = []
    for row in sources[0]:
        if row["ordinal"] in requirement.ordinals:
            key = row["document_id"], row["ordinal"]
            if key not in numbers:
                used.append(row)
                numbers[key] = len(used)
            references.append(f"[{numbers[key]}]")
    lines.append(f"{requirement.sentence} {' '.join(references)}")
    return lines, used


def answer_policy_question(
    path: str,
    acl: tuple[str, str],
    question: str,
    document_id: str | None,
    folder_id: str | None,
    chunk_ordinal: int | None,
    *,
    require_receipt_rule: bool = False,
    resolve_dependencies: bool = False,
    selected_receipt: str | None = None,
    transaction: Connection | None = None,
) -> tuple[str, list[dict]] | None:
    """在原始问题的可读范围内组织制度证据。"""
    focus = QuestionFocus((selected_receipt,), False, True) if selected_receipt else question_focus(question)
    if focus is None or (chunk_ordinal is not None and chunk_ordinal > (1 << 63) - 1):
        return None
    visible, params = document_scope(acl, document_id, folder_id, chunk_ordinal)
    visible, params = question_scope(visible, params, question)
    match_terms = ["报销", "请单"]
    if require_receipt_rule:
        match_terms.extend(("遗失", "丢失", "灭失"))
    if resolve_dependencies:
        match_terms.extend(item[-2:] for item in DEPENDENT_ITEMS)
    with nullcontext(transaction) if transaction is not None else connect(path, readonly=True) as db:
        # 原文续页可能没有命中检索词。选定文档后读取范围内的正文，交给共用分句。
        candidates = db.execute(
            f"""
            WITH candidates AS (
                SELECT DISTINCT d.id
                FROM chunks c
                JOIN documents d ON d.id = c.document_id
                WHERE {visible} AND (c.terms && %s::text[] OR c.terms @> ARRAY['公务','务卡'] OR c.terms @> ARRAY['流水','水单'])
            )
            SELECT c.id AS chunk_id, {CITATION_FIELDS}
            FROM chunks c JOIN documents d ON d.id = c.document_id
            JOIN candidates ON candidates.id = d.id
            WHERE {visible}
            ORDER BY c.document_id, c.ordinal
            """,
            (*params, match_terms, *params),
        )
        by_document: dict[str, list[Row]] = defaultdict(list)
        for row in candidates:
            by_document[row["document_id"]].append(row)
        if resolve_dependencies:
            resolved = render_travel_checklist(question, focus, by_document)
            if resolved is None:
                return None
            lines, used = resolved
            return "\n\n".join(lines), attach_folder_paths(db, acl[0], used)
        answer: tuple[str, list[dict]] | None = None
        for rows in by_document.values():
            found = evidence_by_topic(rows)
            if require_receipt_rule:
                if len(focus.subjects) != 1 or focus.subjects[0] not in RECEIPT_TOPICS:
                    return None
                rules = {passage.sentence for passage in found.get(focus.subjects[0], [])}
                if len(rules) > 1:
                    return None
                if not rules:
                    continue
            lines, used = render_policy_answer(question, focus, found, rows)
            if not used:
                continue
            # 多份制度都能回答时，保留常规检索，避免系统替用户判定文件效力。
            if answer is not None:
                return None
            answer = "\n\n".join(lines), attach_folder_paths(db, acl[0], used)
        return answer
