import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';

import { upgradeInvocation } from '../console-db/upgrade.mjs';

function fixture(t) {
  const parent = realpathSync(tmpdir());
  const prefix = 'robot-upgrade-launcher-';
  const root = mkdtempSync(join(parent, prefix));
  t.after(() => {
    assert.equal(dirname(root), parent);
    assert.ok(basename(root).startsWith(prefix));
    rmSync(root, { recursive: true, force: true });
  });
  const venv = join(root, '.venv');
  mkdirSync(venv);
  return { root, venv };
}

test('Windows upgrade uses the venv base and sets only the child launcher environment', (t) => {
  const { root, venv } = fixture(t);
  const home = join(root, '基础 Python = 3');
  const base = join(home, 'python.exe');
  mkdirSync(home);
  writeFileSync(base, '');
  writeFileSync(join(venv, 'pyvenv.cfg'), `\uFEFFhome = ${home}\r\nexecutable = ${join(venv, 'Scripts', 'python.exe')}\r\n`);
  const env = Object.freeze({ Path: 'inherited-path', __pyvenv_launcher__: 'inherited-venv' });
  const command = upgradeInvocation(root, ['--deploy'], 'win32', env);

  assert.deepEqual(command, {
    executable: base,
    args: ['-B', 'scripts/setup_console_upgrade.py', '--deploy'],
    options: {
      cwd: root,
      stdio: 'inherit',
      env: { Path: 'inherited-path', __PYVENV_LAUNCHER__: join(venv, 'Scripts', 'python.exe') },
    },
  });
  assert.equal(env.__pyvenv_launcher__, 'inherited-venv');
});

for (const [label, config] of [
  ['missing config', null],
  ['missing home', 'version = 3.12'],
  ['relative home', 'home = relative-python'],
  ['missing base executable', (root) => `home = ${join(root, 'missing')}`],
]) {
  test(`Windows upgrade fails closed with ${label}`, (t) => {
    const { root, venv } = fixture(t);
    if (config !== null) writeFileSync(join(venv, 'pyvenv.cfg'), typeof config === 'function' ? config(root) : config);
    assert.throws(() => upgradeInvocation(root, [], 'win32'), /\.venv\/pyvenv\.cfg/);
  });
}

test('Linux upgrade runs the venv interpreter with the inherited environment', () => {
  const root = import.meta.dirname;
  assert.deepEqual(upgradeInvocation(root, ['--daily'], 'linux'), {
    executable: join(root, '.venv', 'bin', 'python'),
    args: ['-B', 'scripts/setup_console_upgrade.py', '--daily'],
    options: { cwd: root, stdio: 'inherit' },
  });
});
