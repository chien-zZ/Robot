"""Match narrowly scoped questions to clauses in the indexed public policies."""

import re
import unicodedata
from collections import defaultdict
from dataclasses import dataclass

from .db import Row
from .policy_text import source_passages

COMPANY_QUESTION = re.compile(r"(?:公司|我司|本单位|我们单位).{0,24}(?:差旅|出差|报销|餐补|伙食补助|年休假|年假)")
COMPANY_DOCUMENT = r"(?n)^[[:blank:]#]*[^。！？]{0,35}公司[^。！？]{0,18}(制度|规定|管理办法|报销细则)[[:blank:]#]*$|本公司|我司|本企业"
CENTRAL_AGENCY = re.compile(r"中央和国家机关|中央国家机关|中央机关|中央单位")
MEAL = re.compile(r"伙食补[助贴]|餐补")
DAY_BASIS = re.compile(r"自然日|日历|工作日|天数|按.{0,12}(?:算|计|发)|怎么(?:算|计)|如何(?:算|计)")
MEAL_CLAUSE = re.compile(
    r"^第(?:十六|16)条\s*伙食补助费按出差自然(?:\(日历\))?[日天]数?计算(?:,按规定标准包干使用)?。?"
)
LEAVE = re.compile(r"年休假|年假")
LEAVE_DAYS = re.compile(r"几[天日]|多少[天日]|天数|休多久|有多少年假|年假有多少|(?:能|可以)休(?:几天|多久)")
LEAVE_EXCEPTION = re.compile(r"病假|事假|寒暑假|折算|新入职|离职|未休|补偿|跨年|分别|对比")
YEAR = r"\d{1,2}|[一二三四五六七八九]?十[一二三四五六七八九]?|[一二三四五六七八九]"
SERVICE = re.compile(
    rf"(?:累计工作|工作|(?:累计)?工龄)(?:\s*(?:已|刚|正好|刚好|达到|满|了|为))*"
    rf"\s*(?P<years>{YEAR})\s*年(?:[，,]?\s*(?:但)?(?:不满|未满|不到)\s*(?P<upper>{YEAR})\s*年)?"
)
LEAVE_ARTICLE = re.compile(r"^第(?:三|3)条\s*职工累计工作")
LEAVE_BAND = re.compile(
    rf"已?满(?P<lower>{YEAR})年(?:不满(?P<upper>{YEAR})年)?的[，,]年休假(?P<days>{YEAR})天"
)


@dataclass(frozen=True)
class PublicQuestion:
    title: str
    title_terms: tuple[str, ...]
    years: int | None = None
    upper: int | None = None


def is_company_question(question: str) -> bool:
    return COMPANY_QUESTION.search(question) is not None


def years_as_number(text: str) -> int:
    if text.isdecimal():
        return int(text)
    digits = "零一二三四五六七八九"
    if "十" in text:
        tens, ones = text.split("十")
        return 10 * digits.index(tens or "一") + digits.index(ones or "零")
    return digits.index(text)


def public_question(question: str) -> PublicQuestion | None:
    question = unicodedata.normalize("NFKC", question)
    if is_company_question(question):
        return None
    if CENTRAL_AGENCY.search(question) and MEAL.search(question) and DAY_BASIS.search(question):
        return PublicQuestion("中央和国家机关差旅费管理办法", ("中央", "国家", "差旅", "办法"))
    if (
        LEAVE.search(question) and LEAVE_DAYS.search(question) and not LEAVE_EXCEPTION.search(question)
        and (service := SERVICE.search(question))
    ):
        upper = years_as_number(service["upper"]) if service["upper"] else None
        return PublicQuestion(
            "职工带薪年休假条例", ("职工", "带薪", "休假", "条例"), years_as_number(service["years"]), upper
        )
    return None


def clause_answer(passage: str, focus: PublicQuestion) -> str | None:
    normalized = unicodedata.normalize("NFKC", passage).strip()
    if focus.years is None:
        return passage.strip() if MEAL_CLAUSE.fullmatch(normalized) else None
    if not LEAVE_ARTICLE.match(normalized):
        return None
    for band in LEAVE_BAND.finditer(normalized):
        lower = years_as_number(band["lower"])
        upper = years_as_number(band["upper"]) if band["upper"] else None
        requested_upper = focus.upper if focus.upper is not None else focus.years + 1
        if lower <= focus.years < requested_upper and (upper is None or requested_upper <= upper):
            return f"累计工作{band[0]}。".replace(",", "，")
    return None


def grounded_clause(focus: PublicQuestion, candidates: list[Row]) -> tuple[str, list[Row]] | None:
    documents: dict[str, list[Row]] = defaultdict(list)
    for row in candidates:
        documents[row["document_id"]].append(row)
    result = None
    for rows in documents.values():
        for passage, ordinals in source_passages(rows):
            if answer := clause_answer(passage, focus):
                # Competing clauses require clarification. Identical uploads can share one citation.
                if result is not None and result[0] != answer:
                    return None
                if result is None:
                    result = answer, [row for row in rows if row["ordinal"] in ordinals]
    return result
