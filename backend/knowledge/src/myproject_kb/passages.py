"""Rank contiguous excerpts using local vocabulary and explicit question constraints."""

import re
import unicodedata
from dataclasses import dataclass

from .policy_text import CHAPTER, PDF_SPACING
from .vector_v1 import HAN, features, terms

# Vocabulary normalizes expressions independently of the source, question, and requested answer.
VOCABULARY = (
    ("伙食补助", "餐补", "伙食补贴"), ("年休假", "年假"),
    ("打印", "打出来", "打成纸质"), ("保存", "保留", "存留", "留存", "留档", "留着"),
    ("电子凭证", "电子会计凭证", "电子发票"), ("电子", "电子版", "电子原件"),
    ("提供交通工具", "派车接送", "安排车辆", "安排用车", "派车"),
    ("交通费", "车费"), ("交纳", "缴纳", "交费", "付费"),
    ("生育", "生孩子", "生小孩"), ("增加", "多休", "延长"),
    ("累计工作", "工龄", "工作年限"),
    ("自然日", "自然天", "日历日"),
    ("自然日天数", "自然(日历)天数", "自然天数"),
    ("中央机关", "中央和国家机关", "中央国家机关", "中央单位"),
    ("损坏", "弄坏", "坏掉"), ("门禁", "进门"),
)
ALIASES = {word: group[0] for group in VOCABULARY for word in group}
ALIAS = re.compile("|".join(map(re.escape, sorted(ALIASES, key=len, reverse=True))))
ORG_SELF_REFERENCE = r"(?:(?:我们|咱们|本|我)(?:的)?(?:公司|单位|企业|机构|部门|团队)|我司)"
ORG_QUERY = re.compile(rf"{ORG_SELF_REFERENCE}|公司(?:的|里)")
ORG_STATEMENT_START = r"(?:^|[。！？；!?;])[[:blank:]#]*(?:[-+*][[:blank:]]+)?"
ORG_DOC = (
    r"(?n)^[[:blank:]#]*[^。！？]{0,35}公司[^。！？]{0,18}(制度|规定|管理办法|报销细则)"
    r"[[:blank:]#]*$"
    rf"|^[[:blank:]#]*{ORG_SELF_REFERENCE}[^。！？\n]{{0,35}}(?:制度|规定|办法|细则|规程|流程|手册|指南)[[:blank:]#]*$"
    # 句首的自称可表明适用范围，句中的收件方名称不能表明适用范围。
    rf"|{ORG_STATEMENT_START}(?:{ORG_SELF_REFERENCE}的|(?:本公司|我司|本企业|我们公司)(?![[:blank:]]*(?:提交|递交|报送)))"
)
FILLER = re.compile(
    r"请问|能不能|可不可以|还要不要|要不要|是否|是不是|怎么办|怎么|怎样|如何|是什么|是多少|有哪些"
    r"|多少|几[天日]|什么|还能|还要|可以|能|遇到|正好|刚好|已经|(?<=出差)时|[了呢吗吧嘛？?]"
)
COMPOUND = re.compile(r"以及|还是|分别|或者|和|或|及")
CHOICES = re.compile(r"按(?P<left>[\u3400-\u9fff]{2,10})还是(?P<right>[\u3400-\u9fff]{2,10}?)(?:计算|算)(?:[？?]|$)")
NUM = r"[0-9]+(?:\.[0-9]+)?|[零〇一二两三四五六七八九十百]+"
QUANTITY = re.compile(rf"(?P<count>{NUM})\s*(?P<unit>个?工作[日天]|个月|[日天年月元块%％])")
BOUND = re.compile(rf"(?P<lower>{NUM})\s*年\s*(?:[,，]?\s*(?:但)?(?:不满|未满|不到)\s*(?P<upper>{NUM})\s*年)?")
BAND = re.compile(rf"(?:已?满|达到)\s*(?P<lower>{NUM})\s*年\s*(?:(?:不满|未满)\s*(?P<upper>{NUM})\s*年)?")
MONEY = re.compile(r"多少钱|金额|每日.{0,4}(?:多少|几元)|每天.{0,4}(?:多少|几元)")
DAYS = re.compile(r"几[天日]|多少[天日]|休多久|[日天]数")
DISPOSAL = re.compile(r"(?:需要|应该|必须|能否|是否|可否)?(?:删除|删掉|删去|删|销毁|丢弃|扔掉|弃置)")
ORIGINAL_REFERENCE = re.compile(r"(?<=[,，])\s*(?:该|其|这份|这个)?原件(?=\s*(?:[?,，。]|$))")
SENTENCE = re.compile(r"[^。！？!?\n]+[。！？!?]?")
PDF_SENTENCE = re.compile(r"[^。！？!?]+[。！？!?]?")
WEAK = {"单位", "人员", "规定", "标准", "每天"}


def normalized(text: str) -> str:
    return unicodedata.normalize("NFKC", text).casefold()


def canonical(text: str) -> str:
    return ALIAS.sub(lambda match: ALIASES[match[0]], text)


def number(value: str) -> int:
    if value.isdecimal():
        return int(value)
    digits = dict(zip("零一二三四五六七八九〇两", (*range(10), 0, 2)))
    for unit, scale in (("百", 100), ("十", 10)):
        if unit in value:
            high, low = value.split(unit, 1)
            return (number(high) if high else 1) * scale + (number(low) if low else 0)
    return int("".join(str(digits[character]) for character in value))


def bounds(match: re.Match) -> tuple[int, int | None]:
    return number(match["lower"]), number(match["upper"]) if match["upper"] else None


@dataclass(frozen=True)
class Query:
    groups: tuple[set[str], ...]
    indexed: set[str]
    required_unit: str | None
    quantities: set[str]
    years: tuple[int, int] | None
    choices: tuple[set[str], ...]
    disposal: bool


def query_keys(text: str) -> set[str]:
    return {key for key in features(text) - WEAK if len(key) > 1}


def prepare(question: str) -> Query:
    text = normalized(question)
    unit = "money" if MONEY.search(text) else "days" if DAYS.search(text) else None
    body = ORG_QUERY.sub(" ", text)
    choice = CHOICES.search(body)
    choices = tuple(query_keys(canonical(option)) for option in choice.groups()) if choice else ()
    if choice:
        body = CHOICES.sub(" ", body)
    years = None
    if "累计工作" in canonical(body) and (match := BOUND.search(body)) and "." not in match[0]:
        lower, upper = bounds(match)
        years = (lower, upper if upper is not None else lower + 1)
        body = body[:match.start()] + " " + body[match.end():]
    quantities = {re.sub(r"\s+", "", match[0]) for match in QUANTITY.finditer(body)}
    body = QUANTITY.sub(" ", MONEY.sub(" ", body))
    body = FILLER.sub(" ", body)
    body, disposal = DISPOSAL.subn(" ", body)
    if disposal:
        # A bare reference in a following clause inherits the artifact already named.
        body = ORIGINAL_REFERENCE.sub(" ", body)
    body = re.sub(r"\b留\b", "保存", body)
    body = re.sub(r"\b交\b", "交纳", body)
    body = re.sub(r"^(?:我|我们|现在|如果|假如)\s*|(?<=[\s，,])(?:的|是|要|得)(?=[\s，,]|$)", " ", body)
    body = re.sub(r"按(?:什么)?(?:\s|$)|(?<=[\u3400-\u9fff])的(?=[\u3400-\u9fff])", " ", body)
    tokens = re.findall(rf"[{HAN}]+|[^\W\d_]+", ALIAS.sub(lambda match: f" {ALIASES[match[0]]} ", body))
    groups = tuple(
        keys for token in tokens for part in COMPOUND.split(token)
        if (keys := query_keys(part))
    )
    indexed = set(terms(body)).union(*groups, *choices)
    for group in VOCABULARY:
        if set(terms(group[0])) & indexed:
            indexed.update(key for word in group for key in terms(word) if len(key) > 1)
    return Query(groups, indexed, unit, quantities, years, choices, bool(disposal))


def intervals(text: str, years: tuple[int, int]):
    lower, upper = years
    for match in re.finditer(r"[^；;]+[；;]?", text):
        band = BAND.search(match[0])
        if band and "." not in band[0]:
            start, end = bounds(band)
            if start <= lower < upper and (end is None or upper <= end):
                yield match.span()


def excerpt(row: dict, query: Query) -> tuple[float, int, int] | None:
    text = row["text"]
    title = row["title_line"] or ""
    if re.search(r"[。！？;；!?]", title) or len(title) > 100:
        title = ""
    context_keys = features(canonical(normalized(row["section_path"] + " " + title)))
    best = None
    pattern = PDF_SENTENCE if row["page"] is not None else SENTENCE
    for match in pattern.finditer(text):
        if match[0].lstrip().startswith("#") or match[0].endswith(("？", "?")):
            continue
        spans = intervals(match[0], query.years) if query.years else [(0, len(match[0]))]
        for left, right in spans:
            raw = match[0][left:right]
            surrounding = features(canonical(match[0])) if query.years else context_keys
            score = relevance(raw, surrounding | context_keys, query)
            if score is not None and (best is None or score > best[0]):
                start = match.start() + left + len(raw) - len(raw.lstrip())
                end = match.start() + left + len(raw.rstrip())
                best = score, start, end
    return best


def relevance(raw: str, context: set[str], query: Query) -> float | None:
    text = normalized(raw)
    compact = re.sub(r"(?<=[\u3400-\u9fff])\n(?=[\u3400-\u9fff])", "", text)
    compact = PDF_SPACING.sub("", compact)
    keys = features(canonical(CHAPTER.sub("", compact.strip())))
    if query.disposal and "保存" not in keys and not DISPOSAL.search(compact):
        return None
    amounts = set(quantities(compact))
    units = {match["unit"] for match in QUANTITY.finditer(compact)}
    if query.required_unit == "money" and not units & {"元", "块"}:
        return None
    if query.required_unit == "days" and not units & {"天", "日", "工作日", "工作天"} and "计算" not in compact:
        return None
    if not query.quantities <= amounts or not query.groups or (query.choices and not any(group <= keys for group in query.choices)):
        return None
    all_keys = set().union(*query.groups)
    matched = keys & all_keys
    if query.required_unit == "money" and len(matched) * 2 < len(all_keys):
        return None
    # Each topic needs support. Titles can supply context, while the excerpt must contain the operative text.
    if any(len(group & (keys | context)) < (len(group) + 1) // 2 for group in query.groups):
        return None
    coverage = len(all_keys & (keys | context)) / len(all_keys)
    if coverage < 2 / 3 or len(matched) < min(2, len(all_keys)):
        return None
    operative = bool(re.search(r"[。；;]|\d|应当|必须|可以|须|不得|为", compact))
    if not operative and (not all_keys <= keys or len(keys) > len(all_keys) + 4):
        return None
    return coverage + len(matched) / len(all_keys) + min(len(amounts), 2) * 0.04


def quantities(text: str):
    return (re.sub(r"\s+", "", item[0]) for item in QUANTITY.finditer(normalized(text)))
