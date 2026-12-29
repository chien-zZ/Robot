import hashlib
import json

import psycopg

from disposable_postgres import isolated_database, migrate, uri


def test_upgrade_recovers_complete_legacy_citations_without_rewriting_chat(pg_cluster):
    with isolated_database(pg_cluster, "template0") as options:
        migrate(options, "0024_mcp_actions")
        with psycopg.connect(uri(options), autocommit=True) as db:
            doc = "a" * 32
            window = '["web","web-chat","friend","reader"]'
            label = "🌱" * 100
            filename = label + ".md"
            answer = f"data[1]\n\n资料来源\n[1] [{label} · 第 1 段](https://example.test/?citation={doc}:1&start=0&end=4)"
            db.execute("""
                INSERT INTO documents(id,workspace,owner,visibility,acl_scope,filename,digest,original)
                VALUES (%s,'robot-chat','writer','workspace','',%s,'fixture','data')
            """, [doc, filename])
            db.execute("INSERT INTO chunks(document_id,ordinal,text,terms) VALUES (%s,1,'data','{}')", [doc])
            sentence = "出厂前不得拆除护罩。"
            excerpt = sentence + "\n数量为1234。\n期限为十二天。"
            db.execute("INSERT INTO chunks(document_id,ordinal,text,terms) VALUES (%s,2,%s,'{}')", [doc, excerpt])
            footer = f"[1]\n\n资料来源\n[1] [{label} · 第 2 段](https://example.test/?citation={doc}:2&start=0&end={len(excerpt)})"
            originals = [sentence + footer, "出厂前 **不得拆除护罩**。" + footer, "出厂前 **不得拆除** 护罩。" + footer]
            db.execute("INSERT INTO web_threads(account_id,id) VALUES ('reader','legacy')")
            db.execute("""INSERT INTO web_requests(account_id,id,thread_id,question,status,created_at,updated_at,display_reply)
                        VALUES ('reader','req','legacy','q','completed','old','old',%s)""", [answer])
            unrelated = answer.replace("data", "不相关的旧回答")
            invalid = [answer + "\n[2] ???", answer.replace(label, "other"), unrelated, answer.replace("data", "ata").replace("start=0", "start=1"),
                       answer + "泄露", "请补充以下信息后再查询：旧资料"]
            invalid.extend(claim + footer for claim in (
                "出厂前 **得拆除护罩**。", "出厂前 **不得拆除标签**。", "不得拆除护罩。", "出厂前 不得拆除护罩。",
                "出厂前  **不得拆除护罩**。", "出厂前\t**不得拆除护罩**。", "出厂前 **不得拆除护罩。",
                "数量为12 **34**。", "期限为十 **二**天。",
            ))
            invalid.extend([answer.replace("data", "da **ta**"), "旧答案[1]\r\n\r\n资料来源\r\n[1] 未知资料", "旧答案[1]\n\n资料来源"])
            for text in (answer, *originals, *invalid, "普通回答"):
                db.execute("INSERT INTO conversation_turns(window_key,question,reply) VALUES (%s,'q',%s)", [window, text])
            migrate(options)
            migrate(options)
            fields = dict(document_id=doc, filename=filename, ordinal=1, page=None, line_start=None, line_end=None, text="data")
            binding = [f"{doc}:1:{hashlib.sha256(json.dumps(fields, sort_keys=True).encode()).hexdigest()}"]
            assert db.execute("SELECT display_reply,display_sources FROM web_requests").fetchone() == (answer, binding)
            rows = db.execute("SELECT reply,knowledge_sources FROM conversation_turns ORDER BY turn").fetchall()
            assert rows[0] == (answer, binding)
            fields.update(ordinal=2, text=excerpt)
            second = [f"{doc}:2:{hashlib.sha256(json.dumps(fields, sort_keys=True).encode()).hexdigest()}"]
            assert rows[1:1 + len(originals)] == [(original, second) for original in originals]
            assert [sources for _, sources in rows[1 + len(originals):]] == [[] for _ in invalid] + [None]
