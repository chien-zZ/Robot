"""Versioned sparse feature encoding shared by ingestion and the kb_0002 backfill."""

import json
import re
import unicodedata

HAN = r"\u3400-\u4dbf\u4e00-\u9fff"
TOKEN = re.compile(rf"[{HAN}]+|[^\W_{HAN}]+")
HAN_TOKEN = re.compile(rf"[{HAN}]")
STOP_WORDS = frozenset(
    [
        "a",
        "an",
        "are",
        "can",
        "do",
        "does",
        "for",
        "how",
        "is",
        "of",
        "the",
        "to",
        "what",
        "when",
        "where",
        "which",
        "who",
    ]
)


def terms(text: str) -> list[str]:
    tokens = []
    for token in TOKEN.findall(unicodedata.normalize("NFKC", text).casefold()):
        if HAN_TOKEN.match(token):
            tokens.extend(token[i : i + 2] for i in range(max(1, len(token) - 1)))
        elif len(token) <= 64 and token not in STOP_WORDS:
            tokens.append(token)
    return tokens


ALIASES = {
    "authorization": "approval",
    "authorisation": "approval",
    "signoff": "approval",
    "deadline": "timeframe",
}


def features(text: str) -> set[str]:
    text = text.replace("审批期限", "审批时限")
    return {ALIASES.get(token, token) for token in terms(text)}


def encode(text: str) -> str:
    return json.dumps(sorted(features(text)), ensure_ascii=False, separators=(",", ":"))
