import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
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

test('管理台配置保留旧版默认值，诊断无效字段时不包含其值', t => {
  const directory = mkdtempSync(join(tmpdir(), 'robot-settings-'));
  t.after(() => rmSync(directory, { recursive: true }));
  const path = join(directory, 'settings.json');
  const options = { webChatEnabled: true };
  assert.throws(() => loadConsoleSettings(path, options), /文件不存在/u);
  writeFileSync(path, '{"private-value"');
  assert.throws(() => loadConsoleSettings(path, options), error => /JSON 格式无效/u.test(error.message) && !error.cause);
  const settings = { port: 8210, databasePort: 25433, databasePassword: 'password', key: 'a'.repeat(64), slots: [] };
  writeFileSync(path, JSON.stringify(settings));
  assert.deepEqual(loadConsoleSettings(path, options), { settings, adminPort: 8210, webChatPort: 9090 });
  assert.equal(loadConsoleSettings(path, { developmentPort: 8080 }).adminPort, 8080);
  writeFileSync(path, JSON.stringify({ ...settings, webChatPort: 8210 }));
  assert.throws(() => loadConsoleSettings(path, options), /webChatPort.*独立/u);
  writeFileSync(path, JSON.stringify({ ...settings, key: 'private-value' }));
  assert.throws(() => loadConsoleSettings(path, options), error => /key 无效/u.test(error.message) && !error.message.includes('private-value'));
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
