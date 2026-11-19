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
