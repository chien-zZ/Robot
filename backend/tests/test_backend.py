import json
import os
import subprocess
from pathlib import Path


def test_chat_adapters_and_reply_rules(tmp_path):
    backend = Path(__file__).resolve().parents[1]
    result = subprocess.run(
        ["node", "--test", "tests/*.test.mjs"], cwd=backend,
        capture_output=True, encoding="utf-8", timeout=45,
        env={**os.environ, "TEMP": str(tmp_path), "TMP": str(tmp_path)},
    )
    assert result.returncode == 0, result.stdout + result.stderr


def test_chinese_memory_benchmark():
    backend = Path(__file__).resolve().parents[1]
    subprocess.run(["node", "eval/compare-memory.mjs"], cwd=backend, check=True, timeout=20)


def test_restart_does_not_repeat_successful_reply(tmp_path):
    script = """
        import { createHandler } from './reply.mjs';
        const config = { qq: { friends: ['11'] } };
        const handle = createHandler(config, process.argv[1], async () => 'ok');
        const event = { platform: 'qq', kind: 'friend', account: '99', sender: '11', chat: '11', id: '1' };
        await handle(event, async text => console.log(text));
    """
    cmd = ["node", "--input-type=module", "-e", script, str(tmp_path / "state.sqlite3")]
    backend = Path(__file__).resolve().parents[1]
    outputs = [subprocess.check_output(cmd, cwd=backend, text=True).strip() for _ in range(2)]
    assert outputs == ["ok", ""]


def test_window_memory_survives_process_restart(tmp_path):
    script = """
        import { createHandler } from './reply.mjs';
        const [database, round] = process.argv.slice(1);
        const lists = { friends: ['same'] };
        const config = { qq: lists, wechat: lists, reply: { mode: 'model' } };
        const handle = createHandler(config, database, async (text, current, history) =>
            history.length ? history.map(m => m.content).join(' / ') : '建议' + text
        );
        for (const platform of ['qq', 'wechat']) {
            const city = platform === 'qq' ? '杭州' : '苏州';
            const text = round === '1' ? city : '刚才说了什么？';
            await handle({ platform, kind: 'friend', account: 'bot', sender: 'same', chat: 'same', id: round, text },
                async reply => console.log(JSON.stringify(reply)));
        }
    """
    backend = Path(__file__).resolve().parents[1]
    cmd = ["node", "--input-type=module", "-e", script, str(tmp_path / "state.sqlite3")]
    for turn, expected in [("1", ["建议杭州", "建议苏州"]), ("2", ["杭州 / 建议杭州", "苏州 / 建议苏州"])]:
        result = subprocess.check_output([*cmd, turn], cwd=backend, encoding="utf-8")
        assert [json.loads(line) for line in result.splitlines()] == expected


def test_archived_evidence_survives_process_restart(tmp_path):
    script = """
        import { DatabaseSync } from 'node:sqlite';
        import { conversationMemory } from './conversation.mjs';
        import { dialogue, windows } from './eval/memory-zh.mjs';
        const db = new DatabaseSync(process.argv[1]);
        const memory = conversationMemory(db);
        for (const window of windows) {
            const key = JSON.stringify([window.platform, window.account, window.kind, window.chat]);
            if (process.argv[2] === 'seed') {
                for (const [q, a] of dialogue(window)) memory.remember(key, q, a);
            } else {
                const context = memory.history(key, '读书会预算从多少改到了多少？');
                console.log(JSON.stringify(window.values.slice(0, 2).every(value => JSON.stringify(context).includes(value))));
            }
        }
        db.close();
    """
    backend = Path(__file__).resolve().parents[1]
    cmd = ["node", "--input-type=module", "-e", script, str(tmp_path / "archive.sqlite3")]
    subprocess.run([*cmd, "seed"], cwd=backend, check=True)
    result = subprocess.check_output([*cmd, "read"], cwd=backend, encoding="utf-8")
    assert result.splitlines() == ["true"] * 5
