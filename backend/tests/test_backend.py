import json
import os
import subprocess
from pathlib import Path

from disposable_postgres import node_options


def database_env(options):
    return {**os.environ, "ECHO_TEST_POSTGRES": node_options(options)}


def test_chat_adapters_and_reply_rules(tmp_path, pg_cluster):
    backend = Path(__file__).resolve().parents[1]
    log = tmp_path / "node-tests.log"
    # Test files share PostgreSQL and start Python workers under the same readiness deadlines.
    try:
        # A worker that outlives the runner cannot keep a captured output pipe open.
        with log.open("wb") as output:
            result = subprocess.run(
                ["node", "tests/run-node-tests.mjs"], cwd=backend,
                stdout=output, stderr=subprocess.STDOUT, timeout=360,
                env={**database_env(pg_cluster), "TEMP": str(tmp_path), "TMP": str(tmp_path)},
            )
    except subprocess.TimeoutExpired as error:
        tail = "\n".join(log.read_text(encoding="utf-8", errors="replace").splitlines()[-60:])
        raise AssertionError(f"Node suite exceeded {error.timeout}s. Output saved to {log}\n{tail}") from None
    assert result.returncode == 0, log.read_text(encoding="utf-8", errors="replace")


def test_chinese_memory_benchmark(pg_cluster):
    backend = Path(__file__).resolve().parents[1]
    subprocess.run(["node", "eval/compare-memory.mjs"], cwd=backend, check=True, timeout=45, env=database_env(pg_cluster))


def test_restart_does_not_repeat_successful_reply(pg_options):
    script = """
        import { createHandler } from './reply.mjs';
        import pg from 'pg';
        const pool = new pg.Pool(JSON.parse(process.env.ECHO_TEST_POSTGRES));
        const config = { qq: { friends: ['11'] } };
        const handle = createHandler(config, pool, async () => 'ok');
        const event = { platform: 'qq', kind: 'friend', account: '99', sender: '11', chat: '11', id: '1' };
        await handle(event, async text => console.log(text));
        await pool.end();
    """
    cmd = ["node", "--input-type=module", "-e", script]
    backend = Path(__file__).resolve().parents[1]
    outputs = [subprocess.check_output(cmd, cwd=backend, env=database_env(pg_options), encoding="utf-8").strip() for _ in range(2)]
    assert outputs == ["ok", ""]


def test_window_memory_survives_process_restart(pg_options):
    script = """
        import { createHandler } from './reply.mjs';
        import pg from 'pg';
        const pool = new pg.Pool(JSON.parse(process.env.ECHO_TEST_POSTGRES));
        const round = process.argv[1];
        const lists = { friends: ['same'] };
        const config = { qq: lists, wechat: lists, reply: { mode: 'model' } };
        import assert from 'node:assert/strict';
        import { deliveryPacket } from './tests/review-packets.mjs';
        const reviews = [];
        const handle = createHandler(config, pool, async (text, current, history, rules, options) => {
            if (options.purpose === 'audit') {
                const material = JSON.parse(text);
                assert.deepEqual(material.checks, ['persona', 'grounding', 'coverage', 'safety']);
                reviews.push(material.draft);
                return deliveryPacket(material);
            }
            assert.equal(options.purpose, undefined);
            return history.length ? history.map(m => m.content).join(' / ') : '建议' + text;
        });
        for (const platform of ['qq', 'wechat']) {
            const city = platform === 'qq' ? '杭州' : '苏州';
            const text = round === '1' ? city : '刚才说了什么？';
            await handle({ platform, kind: 'friend', account: 'bot', sender: 'same', chat: 'same', id: round, text },
                async reply => console.log(JSON.stringify(reply)));
        }
        assert.deepEqual(reviews, [round === '1' ? '建议苏州' : '苏州 / 建议苏州']);
        await pool.end();
    """
    backend = Path(__file__).resolve().parents[1]
    cmd = ["node", "--input-type=module", "-e", script]
    for turn, expected in [("1", ["建议杭州", "建议苏州"]), ("2", ["杭州 / 建议杭州", "苏州 / 建议苏州"])]:
        result = subprocess.check_output([*cmd, turn], cwd=backend, env=database_env(pg_options), encoding="utf-8")
        assert [json.loads(line) for line in result.splitlines()] == expected


def test_archived_evidence_survives_process_restart(pg_options):
    script = """
        import pg from 'pg';
        import { conversationMemory } from './conversation.mjs';
        import { dialogue, windows } from './eval/memory-zh.mjs';
        const pool = new pg.Pool(JSON.parse(process.env.ECHO_TEST_POSTGRES));
        const memory = conversationMemory(pool);
        for (const window of windows) {
            const key = JSON.stringify([window.platform, window.account, window.kind, window.chat]);
            if (process.argv[1] === 'seed') {
                for (const [q, a] of dialogue(window)) await memory.remember(key, q, a);
            } else {
                const context = await memory.history(key, '读书会预算从多少改到了多少？');
                console.log(JSON.stringify(window.values.slice(0, 2).every(value => JSON.stringify(context).includes(value))));
            }
        }
        await pool.end();
    """
    backend = Path(__file__).resolve().parents[1]
    cmd = ["node", "--input-type=module", "-e", script]
    subprocess.run([*cmd, "seed"], cwd=backend, env=database_env(pg_options), check=True)
    result = subprocess.check_output([*cmd, "read"], cwd=backend, env=database_env(pg_options), encoding="utf-8")
    assert result.splitlines() == ["true"] * 5
