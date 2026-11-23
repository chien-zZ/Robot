"""按入库段落抽取单篇制度的原文条目，并在重开时核验来源。"""

import re
from collections.abc import Iterator
from pathlib import Path

from .db import check_revision, connect
from .folders import attach_folder_paths
from .policy_receipts import INCOMPLETE_TRIP, LODGING_RECEIPT_LOSS, receipt_rule
from .policy_text import CHAPTER, HEADING, LIST_ITEM, policy_sentences, source_passages
from .search import CITATION_FIELDS, document_scope
from .workflow import reference

FORMAT = "checklist-v3"
READABLE_FORMATS = ("checklist-v1", "checklist-v2", FORMAT)
TITLE = "办事清单"
MAX_ITEMS = 128
KEYS = ("conditions", "materials", "deadline")
LABELS = {
    "conditions": r"(?:办理|申请|受理|申报|报销|资格|适用)?条件|申请资格",
    "materials": r"(?:所需|申请|申报|报销|提交|受理|办理)?材料|材料清单",
    "deadline": r"(?:办理|受理|承诺|法定|审批|完成|审核|办结|处理)?时限|办理期限|办结期限",
}
LABEL = re.compile(
    r"^\*{0,2}(?:"
    + "|".join(f"(?P<{key}>{pattern})" for key, pattern in LABELS.items())
    + r")\*{0,2}\s*(?:(?:[:：]|(?:一般|具体)?(?:为|是))\s*(?P<value>.*)"
    r"|(?:如下|包括(?:以下(?:材料|条件|项目|内容)?)?)\s*[:：]?)?$"
)
OTHER_HEADING = re.compile(
    r"^(?:办理|申请|受理|申报|报销|审核|审批|处理)(?:流程|程序|步骤|方式|地点|费用)"
    r"|^(?:注意事项|补充说明|政策依据|联系方式|适用范围|附则|总则|监督管理|"
    r"办理地点|咨询方式|收费标准|常见问题|温馨提示|工作流程)"
)
SENTENCE = re.compile(r"[^。！？；;]+[。！？；;]?")
INTRO = re.compile(
    r"^(?:如下|见下(?:文|表)?|包括(?:以下(?:材料|条件|项目|内容)?)?|是指|应当符合|应当提交)\s*[：:]?$"
)
EXPLICIT = {
    "conditions": re.compile(
        r"^(?:申请人|申报人|申请单位|申报单位|申请主体|办事人|报销人)"
        r".{0,24}?(?:应当|应|必须|须|仅限|限于|不得|需|方可)"
        r"|^仅限.{1,60}?(?:申请|办理|申报)"
        r"|^.{1,60}?(?:方可|才能)(?:申请|办理|申报)"
    ),
    "materials": re.compile(
        r"^(?:(?:(?:申请|申报|办理|报销)(?:人|单位|主体|时)?|请)?\s*"
        r"(?:应当|应|必须|须|需要|需|请)?(?:提交|提供|携带|出示|附上|备齐))"
        r"(?!后|前|时|完毕|之日|申请后|(?:材料|资料)(?:后|前|时|完毕))[^。！？；;\s]"
    ),
    "deadline": re.compile(
        r"(?:[一二三四五六七八九十百两半零〇\d]+\s*个?(?:工作日|自然日|日|天|小时|周|月|年)\s*(?:之内|以内|内)"
        r"|(?:当场|当天|当日|即时)).{0,36}(?:办结|办理完毕|办理完成|审批完毕|审批完成|"
        r"完成办理|完成审核|完成审批)"
    ),
}


class ChecklistTooLarge(ValueError):
    """超限时整次生成失败，避免把部分条目保存成完整清单。"""


OVERSEAS = re.compile(r"因公(?:临时)?出[国境]|出国人员|出境人员")
TRIP_DURATION = re.compile(
    r"(?:回国|回境|入境|出差结束|差旅活动结束|返程|返回)[^。！？；;]{0,28}?"
    r"[一二三四五六七八九十百两半零〇\d]+\s*个?"
    r"(?:工作日|自然日|日|天|周|月)\s*(?:之内|以内|内)[^。！？；;]{0,16}?报销"
)
TRIP_MATERIAL = re.compile(
    r"(?:^|[，,；;])\s*(?:差旅费)?(?:报销(?:手续)?时|办理差旅费报销)\s*"
    r"(?:应当|应|必须|须|需要|需)?(?:提供|提交|携带|持有?|出示|附上?|填写)"
)
FLIGHT_MATERIAL = re.compile(r"报销(?:飞机|航空|机)票时[，,]")
MEETING_EXPENSE_EVIDENCE = re.compile(r"(?:会议费|培训费).{0,40}凭(?:会议|培训).{0,50}报销")
TRIP_OVERDUE = re.compile(r"超过[^，。]{0,16}[，,]?的?需[^。]{0,50}?(?:批准|审批|审核)")
EVIDENCE = re.compile(r"提供|提交|补交|补办|补开|出具|凭(?:据|票|证|发票|付款)")
APPROVAL = re.compile(
    r"(?:^|[，,；;])\s*((?:经|报)[^。！？；;，,]{0,28}?"
    r"(?:审批|审核|批准|签字)[^。！？]*[。！？]?)"
)
MEETING_LODGING = re.compile(
    r"(?:会议|培训).{0,24}(?:统一安排食宿|统一安排住宿|统一安排伙食和住宿)"
)
LODGING_EVIDENCE = re.compile(
    r"住宿费发票.{0,10}(?:注明|列明)|(?:酒店|宾馆).{0,10}(?:提供|出具)住宿流水单"
    r"|(?:发票|住宿费).{0,50}(?:结算清单|住宿流水单)"
)
TRIP_APPROVAL_EVIDENCE = re.compile(
    r"出差.{0,24}填写.{0,20}申请单[\s\S]*?(?:审批|审核).{0,24}报[账帐]凭据"
)


def travel_items(line: str, overseas_chapter: bool) -> Iterator[tuple[str, str, str]]:
    """按语义识别差旅报销规定。引用整句以保留适用前提和审批要求。"""
    overseas = overseas_chapter or bool(OVERSEAS.search(line))
    domestic = "国内差旅" if re.search(r"出差|差旅活动|差旅费报销", line) else None
    scope = "因公出国" if overseas else domestic
    if TRIP_APPROVAL_EVIDENCE.search(line):
        # 原文换行可能在“进行审核”中间。保留同段的换行，以便同时核对表单和审批要求。
        yield "materials", line, scope or "国内差旅"
        return
    for sentence in policy_sentences(line):
        receipt = receipt_rule(sentence)
        if receipt and EVIDENCE.search(receipt[1]):
            scenario, evidence = receipt
            if scenario == LODGING_RECEIPT_LOSS:
                scenario = "住宿费发票遗失"
            prefix = sentence[: sentence.index(evidence)].rstrip("，,；; ")
            if prefix and scope and TRIP_MATERIAL.search(prefix):
                yield from regular_materials(prefix, scope)
            yield "materials", evidence, scenario
            if scenario == INCOMPLETE_TRIP and "加签" in evidence:
                yield "conditions", evidence, scenario
            elif approval := APPROVAL.search(evidence):
                yield "conditions", approval[1], scenario
        elif (
            MEETING_LODGING.search(sentence)
            and "住宿费" in sentence
            and "报销" in sentence
            and EVIDENCE.search(sentence)
        ):
            yield "materials", sentence, "会议及培训住宿"
        elif LODGING_EVIDENCE.search(sentence):
            yield "materials", sentence, "因公出国" if overseas else "国内差旅住宿凭证"
        elif MEETING_EXPENSE_EVIDENCE.search(sentence):
            yield "materials", sentence, "会议、培训费用及相关补贴"
        elif scope:
            if TRIP_DURATION.search(sentence):
                yield "deadline", sentence, scope
                if TRIP_OVERDUE.search(sentence):
                    yield "conditions", sentence, scope
            if TRIP_MATERIAL.search(sentence):
                yield from regular_materials(sentence, scope)


def regular_materials(sentence: str, scope: str) -> Iterator[tuple[str, str, str]]:
    """常规车船票和住宿凭证与乘机时的附加材料分别显示，保留适用前提。"""
    flight = FLIGHT_MATERIAL.search(sentence)
    if flight:
        regular = sentence[: flight.start()].rstrip("，,；; ")
        if regular:
            yield "materials", regular, scope
        yield "materials", sentence[flight.start() :], "飞机票报销"
    else:
        yield "materials", sentence, scope


def checklist_item(text: str, ordinals: tuple[int, ...], scenario: str | None = None) -> dict:
    """旧清单仍能使用首段序号。跨段条目保留所有证据，供回看和权限核验。"""
    item = {"text": text, "ordinal": ordinals[0]}
    if len(ordinals) > 1:
        item["ordinals"] = list(ordinals)
    if scenario:
        item["scenario"] = scenario
    return item


def extract(chunks: list[dict]) -> list[dict]:
    """按段和行顺序读取明确的分类标题及正文表述，保留原文及所在段号。"""
    items: dict[str, list[dict]] = {key: [] for key in KEYS}
    section = None
    list_only = False
    count = 0
    overseas_chapter = False
    for line, ordinals in source_passages(chunks):
        original = line.strip()
        markdown_heading = HEADING.match(original)
        plain = HEADING.sub("", original)
        chapter = CHAPTER.match(plain)
        heading = bool(markdown_heading or chapter)
        if markdown_heading or (chapter and chapter["kind"] in ("章", "节")):
            overseas_chapter = bool(OVERSEAS.search(plain))
        value = CHAPTER.sub("", plain)
        scoped = list(travel_items(value, overseas_chapter))
        if scoped:
            section = None
            for key, sentence, scenario in scoped:
                count += 1
                items[key].append(checklist_item(sentence, ordinals, scenario))
            if count > MAX_ITEMS:
                raise ChecklistTooLarge
            continue
        item_line = LIST_ITEM.sub("", value)
        listed = item_line != value
        # 同行并列标签用句号或分号分隔，条目的标点仍属于原文。
        for part in SENTENCE.findall(item_line):
            part = part.strip()
            label = LABEL.fullmatch(part.rstrip("。！？；;"))
            if label:
                section = next(key for key in KEYS if label.group(key))
                entry = label.group("value")
                list_only = bool(entry and not INTRO.fullmatch(entry))
                if not list_only:
                    continue
                # 用匹配的值定位原文，保留原句结尾标点。
                selected = [(section, part[label.start("value") :].strip())]
            elif heading or OTHER_HEADING.match(part):
                section = None
                continue
            else:
                explicit = [key for key, pattern in EXPLICIT.items() if pattern.search(part)]
                if section and listed:
                    selected = [(section, original if part == item_line else part)]
                elif explicit:
                    # “申请人须提交”明确描述材料，无需重复列为资格条件。
                    if "materials" in explicit and "conditions" in explicit:
                        explicit.remove("conditions")
                    selected = [(key, part) for key in explicit]
                elif section and not list_only:
                    selected = [(section, part)]
                else:
                    continue
            for key, text in selected:
                count += 1
                if count > MAX_ITEMS:
                    raise ChecklistTooLarge
                items[key].append(checklist_item(text, ordinals))
    return [
        {"key": key, "status": "found" if entries else "missing", "items": entries}
        for key, entries in items.items()
    ]


def read_source(
    database: Path, acl: tuple[str, str], document_id: str, ordinals: list[int] | None = None
) -> tuple[str, list[dict]] | None:
    """在同一个 SQLite 读快照中核对文档和段落权限，提供当前展示名与引用。"""
    scope, params = document_scope(acl, document_id, None)
    with connect(database, readonly=True) as db:
        db.execute("BEGIN")
        check_revision(db)
        doc = db.execute(
            f"SELECT coalesce(d.display_name, d.filename) FROM documents d WHERE {scope}",
            params,
        ).fetchone()
        if doc is None:
            return None
        subset = ""
        if ordinals is not None:
            subset = " AND c.ordinal IN (" + ",".join("?" for _ in ordinals) + ")"
        rows = db.execute(
            f"""SELECT {CITATION_FIELDS} FROM documents d JOIN chunks c ON d.id = c.document_id
                WHERE {scope}{subset} ORDER BY c.ordinal""",
            (*params, *(ordinals or ())),
        ).fetchall()
        if not rows:
            return None
        citations = (
            [dict(row) for row in rows]
            if ordinals is None
            else attach_folder_paths(db, acl[0], rows)
        )
        return doc[0], citations


def prepare_checklist(document_id: str, rows: list[dict]) -> dict:
    """只保存提取结果和证据指纹。无条目时保留首段，仍可回看和复核。"""
    fields = extract(rows)
    ordinals = {
        ordinal
        for field in fields
        for item in field["items"]
        for ordinal in item.get("ordinals", [item["ordinal"]])
    }
    if not ordinals:
        ordinals.add(rows[0]["ordinal"])
    return {
        "format": FORMAT,
        "document_id": document_id,
        "fields": fields,
        "references": [reference(row) for row in rows if row["ordinal"] in ordinals],
    }


def read_checklist(
    database: Path, acl: tuple[str, str], stored: dict
) -> tuple[dict, list[dict], dict]:
    """返回当前可见的清单。任一来源失效时隐藏所有原文和文档名称。"""
    document_id = stored["document_id"]
    references = stored["references"]
    source = read_source(database, acl, document_id, [item["ordinal"] for item in references])
    available = source is not None and [reference(row) for row in source[1]] == references
    name, rows = source if available else (None, [])
    summary = {"kind": "checklist", "request": f"{TITLE} · {name}" if available else TITLE}
    result = {
        "document_id": document_id,
        "source_status": "available" if available else "unavailable",
        "fields": (
            stored["fields"]
            if available
            else [{"key": key, "status": "unavailable", "items": []} for key in KEYS]
        ),
    }
    return summary, rows, result
