import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const executable = fileURLToPath(new URL('../../scripts/setup_console_admin.mjs', import.meta.url));

for (const args of [[], ['--email=synthetic@example.test']]) {
  test('first-admin executable imports successfully and rejects noninteractive invocation: ' + JSON.stringify(args), () => {
    const result = spawnSync(process.execPath, [executable, ...args], {
      encoding: 'utf8', timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'],
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.signal, null);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr.trim(), '请在交互式终端运行 node scripts/setup_console_admin.mjs，无需传入参数');
  });
}
