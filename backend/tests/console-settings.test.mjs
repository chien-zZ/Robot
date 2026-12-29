import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { apiPort } from '../../local-dev.mjs';
import { createConsolePool, loadConsoleSettings } from '../console-settings.mjs';
import databaseName from '../console-db/database-name.json' with { type: 'json' };

test('生产入口在开发模块缺失时仍能进入配置加载', () => {
  const loader = `
    import { registerHooks } from 'node:module';
    registerHooks({
      resolve(specifier, context, next) {
        if (specifier.endsWith('/local-dev.mjs')) throw Error('development module unavailable');
        return next(specifier, context);
      },
      load(url, context, next) {
        if (url.endsWith('/console-settings.mjs')) return { format: 'module', shortCircuit: true,
          source: 'export function loadConsoleSettings() { throw Error("reached production settings"); }'
            + 'export function databaseOptions() {}'
            + 'export function createConsolePool() { throw Error("unexpected database access"); }' };
        return next(url, context);
      },
    });`;
  const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(loader), 'console.mjs'], {
    cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 5000,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Error: reached production settings/u);
});

test('管理台配置保留自定义端口，诊断无效字段时不包含其值', t => {
  const directory = mkdtempSync(join(tmpdir(), 'robot-settings-'));
  t.after(() => rmSync(directory, { recursive: true }));
  const path = join(directory, 'settings.json');
  const options = { webChatEnabled: true };
  assert.throws(() => loadConsoleSettings(path, options), /文件不存在/u);
  writeFileSync(path, '{"private-value"');
  assert.throws(() => loadConsoleSettings(path, options), error => /JSON 格式无效/u.test(error.message) && !error.cause);
  const settings = { port: 8210, databasePort: 25433, databasePassword: 'password', key: 'a'.repeat(64) };
  writeFileSync(path, JSON.stringify(settings));
  assert.deepEqual(loadConsoleSettings(path, options), { settings, adminPort: 8210, webChatPort: 9090 });
  assert.equal(apiPort, 8888);
  assert.equal(loadConsoleSettings(path, { developmentPort: apiPort }).adminPort, 8888);
  writeFileSync(path, JSON.stringify({ ...settings, webChatPort: 8210 }));
  assert.throws(() => loadConsoleSettings(path, options), /webChatPort.*独立/u);
  writeFileSync(path, JSON.stringify({ ...settings, key: 'private-value' }));
  assert.throws(() => loadConsoleSettings(path, options), error => /key 无效/u.test(error.message) && !error.message.includes('private-value'));
});

test('管理台重启时映射旧版数字端口，保留配置文件内容', t => {
  const directory = mkdtempSync(join(tmpdir(), 'robot-settings-'));
  t.after(() => rmSync(directory, { recursive: true }));
  const path = join(directory, 'settings.json');
  const settings = { port: 8080, databasePort: 25433, databasePassword: 'synthetic-only', key: 'a'.repeat(64) };
  const original = JSON.stringify(settings, null, 2) + '\n';
  writeFileSync(path, original);
  assert.deepEqual(loadConsoleSettings(path, { webChatEnabled: true }), { settings, adminPort: 8888, webChatPort: 9090 });
  assert.equal(readFileSync(path, 'utf8'), original);
  writeFileSync(path, JSON.stringify({ ...settings, port: 8888 }));
  assert.equal(loadConsoleSettings(path, {}).adminPort, 8888);
  writeFileSync(path, JSON.stringify({ ...settings, port: '8080' }));
  assert.throws(() => loadConsoleSettings(path, {}), /port 无效/u);
  writeFileSync(path, JSON.stringify({ ...settings, webChatPort: 8888 }));
  assert.throws(() => loadConsoleSettings(path, { webChatEnabled: true }), /webChatPort.*独立/u);
});

test('console pool shares the configured local PostgreSQL connection without connecting eagerly', async t => {
  const pool = createConsolePool({ databasePort: 25439, databasePassword: 'synthetic-only' });
  t.after(() => pool.end());
  assert.equal(pool.options.host, '127.0.0.1');
  assert.equal(pool.options.port, 25439);
  assert.equal(pool.options.user, 'postgres');
  assert.equal(pool.options.database, databaseName);
  assert.equal(pool.options.password, 'synthetic-only');
  assert.equal(pool.options.connectionTimeoutMillis, 3500);
  assert.equal(pool.totalCount, 0);
});

test('部署目录必须明确指向原配置，不会在错误目录创建替代配置', t => {
  const directory = mkdtempSync(join(tmpdir(), 'web-settings-'));
  const original = process.env.ECHO_CONSOLE_DIR;
  t.after(() => {
    if (original === undefined) delete process.env.ECHO_CONSOLE_DIR;
    else process.env.ECHO_CONSOLE_DIR = original;
    rmSync(directory, { recursive: true });
  });
  process.env.ECHO_CONSOLE_DIR = 'relative';
  assert.throws(() => loadConsoleSettings(), /绝对路径/u);
  process.env.ECHO_CONSOLE_DIR = directory;
  assert.throws(() => loadConsoleSettings(), /文件不存在/u);
  const settings = { port: 8222, webChatPort: 9333, databasePort: 25438, databasePassword: 'synthetic', key: 'b'.repeat(64) };
  writeFileSync(join(directory, 'settings.json'), JSON.stringify(settings), { flag: 'wx' });
  assert.deepEqual(loadConsoleSettings(undefined, { webChatEnabled: true }), { settings, adminPort: 8222, webChatPort: 9333 });
});
