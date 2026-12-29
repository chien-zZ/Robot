"""Bind saved Web answers to approved passages and track document successors."""
import hashlib
import json
import re

from alembic import op

revision = "0025_knowledge_history"
down_revision = "0024_mcp_actions"
branch_labels = None
depends_on = None

SOURCE = re.compile(
    r"\[([1-9]\d?)\] \[(.+)\]\(https?://[^/?#@\s()]+/\?citation=([0-9a-f]{32}):([1-9]\d{0,8})"
    r"&start=(\d{1,9})&end=(\d{1,9})\)"
)
HAN = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff]")


def claim_forms(claim):
    """Only a single presentation space at a paired bold boundary between Han characters is optional."""
    parts = claim.split("**")
    if len(parts) % 2 == 0 or not all(parts[1:-1]) or any(span != span.strip() or "*" in span for span in parts[1::2]):
        return ()
    plain = "".join(parts)
    for index in range(len(parts) - 1):
        left, right = parts[index:index + 2]
        if not left or not right:
            continue
        before, after = left.removesuffix(" "), right.removeprefix(" ")
        if not before or not after:
            continue
        a, b = before[-1], after[0]
        number = a.isnumeric() and b.isnumeric()
        word = a.isalnum() and b.isalnum() and not HAN.fullmatch(a) and not HAN.fullmatch(b)
        if left == before and right == after and (number or word):
            return ()
        if HAN.fullmatch(a) and HAN.fullmatch(b) and not number:
            parts[index], parts[index + 1] = before, after
    return {plain, "".join(parts)} - {""}


def supported(body, excerpts):
    """Recover only literal claims whose entire content occurs inside their own cited ranges."""
    cursor = 0
    for marker in re.finditer(r"((?:\[[0-9]+\])+)[。！？]?", body):
        forms = claim_forms(body[cursor:marker.start()].strip())
        if not forms:
            return False
        # Never accept a substring that drops a negation or changes a quantity.
        suffix = "" if all(claim.endswith(("。", "！", "？")) for claim in forms) else r"(?=$|[。！？\n])"
        literal = r"(?:^|[。！？\n])\s*(" + "|".join(map(re.escape, forms)) + ")" + suffix
        for number in re.findall(r"[0-9]+", marker[1]):
            text, start, end = excerpts[int(number) - 1]
            if not any(start <= m.start(1) and m.end(1) <= end for m in re.finditer(literal, text)):
                return False
        cursor = marker.end()
    return not body[cursor:].strip()


def recover(db, reply):
    """Use the old renderer's complete footer only to locate candidates. ACLs are checked on every read."""
    body, _, footer = reply.partition("\n\n资料来源\n")
    lines = footer.split("\n")
    markers = list(dict.fromkeys(re.findall(r"\[([0-9]+)\]", body)))
    if len(lines) > 20 or markers != [str(i + 1) for i in range(len(lines))] or "?citation=" in body:
        return []
    result = []
    excerpts = []
    for number, line in enumerate(lines, 1):
        match = SOURCE.fullmatch(line)
        if not match or int(match[1]) != number:
            return []
        doc, ordinal = match[3], int(match[4])
        chunk = db.exec_driver_sql("""
            SELECT d.filename,c.page,c.line_start,c.line_end,c.text FROM documents d
            JOIN chunks c ON c.document_id=d.id WHERE d.id=%s AND c.ordinal=%s
        """, (doc, ordinal)).first()
        if not chunk:
            return []
        name, page, first, last, text = chunk
        location = f"第 {page} 页" if page else f"第 {first}–{last} 行" if first else f"第 {ordinal} 段"
        rendered = name.replace("\r", " ").replace("\n", " ").encode("utf-16-le")[:400].decode("utf-16-le", errors="replace")
        label = re.sub(r"[\\\[\]*_\x60<>&#!|~()+.:={}-]", r"\\\g<0>", f"{rendered} · {location}")
        raw = text.encode("utf-16-le")
        start, end = 2 * int(match[5]), 2 * int(match[6])
        if match[2] != label or not 0 <= start < end <= len(raw):
            return []
        try:
            excerpts.append((text, len(raw[:start].decode("utf-16-le")), len(raw[:end].decode("utf-16-le"))))
        except UnicodeDecodeError:
            return []
        payload = dict(document_id=doc, filename=name, ordinal=ordinal, page=page, line_start=first, line_end=last, text=text)
        fingerprint = hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()
        result.append(f"{doc}:{ordinal}:{fingerprint}")
    return result if len(set(result)) == len(result) and supported(body.removeprefix("更正："), excerpts) else []


def upgrade():
    op.execute("""
        CREATE TABLE knowledge_replacements (
            previous_id text PRIMARY KEY, current_id text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
            CHECK(previous_id <> current_id)
        );
        CREATE INDEX knowledge_current ON knowledge_replacements(current_id);
        ALTER TABLE conversation_turns ADD COLUMN knowledge_sources text[];
        ALTER TABLE web_requests ADD COLUMN display_sources text[];
    """)
    db = op.get_bind()
    # Empty arrays mark unverifiable answers. Match request IDs only within the owning window.
    for turn, reply, account, request in db.exec_driver_sql("""
        SELECT t.turn,t.reply,r.account_id,r.id FROM conversation_turns t LEFT JOIN web_requests r
          ON r.id=t.web_request_id AND t.window_key=concat('["web","web-chat","friend",',to_json(r.account_id)::text,
            CASE WHEN r.thread_id='legacy' THEN '' ELSE ',' || to_json(r.thread_id)::text END,']')
        WHERE starts_with(t.window_key,'["web","web-chat","friend",')
          AND (r.mode='knowledge' OR starts_with(t.reply,'请补充以下信息后再查询：') OR t.reply ~ '/[?]citation=[0-9a-f]{32}:'
            OR t.reply ~ '(^|[\\r\\n])[[:blank:]]*资料来源[[:blank:]]*[:：]?([\\r\\n]|$)' OR t.question ~* '^(查知识库|/kb)([[:space:]:：]|$)')
    """):
        db.exec_driver_sql("UPDATE conversation_turns SET knowledge_sources=%s WHERE turn=%s", (recover(db, reply), turn))
        if request is not None:
            # Never resurrect a shadow copy after its authoritative turn is pruned.
            db.exec_driver_sql("UPDATE web_requests SET display_sources='{}' WHERE account_id=%s AND id=%s", (account, request))
    for account, request, reply in db.exec_driver_sql("""
        SELECT account_id,id,display_reply FROM web_requests
        WHERE display_reply IS NOT NULL AND display_sources IS NULL AND (mode='knowledge'
          OR starts_with(display_reply,'请补充以下信息后再查询：') OR display_reply ~ '/[?]citation=[0-9a-f]{32}:'
          OR display_reply ~ '(^|[\\r\\n])[[:blank:]]*资料来源[[:blank:]]*[:：]?([\\r\\n]|$)'
          OR question ~* '^(查知识库|/kb)([[:space:]:：]|$)')
    """):
        db.exec_driver_sql("UPDATE web_requests SET display_sources=%s WHERE account_id=%s AND id=%s",
                           (recover(db, reply), account, request))


def downgrade():
    op.execute("""
        ALTER TABLE web_requests DROP COLUMN display_sources;
        ALTER TABLE conversation_turns DROP COLUMN knowledge_sources;
        DROP TABLE knowledge_replacements;
    """)
