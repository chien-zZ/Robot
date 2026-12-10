import { applicationPool } from './application-postgres.mjs';
import { accountFixture, adminLogin } from './account-fixtures.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openTraceStore } from '../agent-trace.mjs';
import { consoleServer } from '../console-api.mjs';

test('追踪接口要求管理员会话，按实例和事件过滤，分页且保护正文', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trace-query-'));
  const pool = await applicationPool(t);
  const store = openTraceStore(pool, { now: () => 1234567890000 });
  const request = await store.begin('qq', 'qq-01', 'private-scope', true);
  const event = await store.write(request, 'model.response', 'received', { ms: 42, prompt: 'private-message', tool: 'private-content' },
    { output: 'private-content', apiKey: 'test-secret' })();
  const noBody = await store.write(request, 'delivery', 'unconfirmed', {})();
  await store.write(request, 'request', 'failed', {})();
  await store.end(request.id);
  for (let i = 0; i < 31; i++) await store.begin('wechat', 'wechat-01', null, false);
  const server = consoleServer({ fleet: {}, store: {}, auth: accountFixture().auth, assets: dir, tracePool: pool }).listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true });
  });
  await once(server, 'listening');
  const bodyPath = '/' + request.id + '/events/' + event + '/body';
  const origin = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(origin + '/api/traces')).status, 401);
  assert.equal((await fetch(origin + '/api/traces' + bodyPath)).status, 401);
  const login = await fetch(origin + '/api/login', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(adminLogin) });
  const Cookie = login.headers.get('set-cookie').split(';')[0];
  const get = resource => fetch(origin + '/api/traces' + resource, { headers: { Cookie } });
  assert.equal((await get('?id=invalid')).status, 400);
  assert.equal((await get('/99999999-9999-9999-9999-999999999999')).status, 404);
  const filtered = await (await get('?slot=qq-01&status=unconfirmed')).json();
  assert.deepEqual(filtered.rows.map(row => [row.id, row.outcome]), [[request.id, 'unconfirmed']]);
  const first = await (await get('?platform=wechat')).json();
  const second = await (await get('?platform=wechat&cursor=' + first.next)).json();
  assert.equal(first.rows.length, 30);
  assert.equal(second.rows.length, 1);
  assert.ok(first.rows.every(row => row.id !== second.rows[0].id));
  const detail = await (await get('/' + request.id)).json();
  assert.equal(detail.outcome, 'unconfirmed');
  assert.deepEqual(detail.events[0].detail, { ms: 42 });
  assert.equal(detail.events[0].id, event);
  assert.doesNotMatch(JSON.stringify(detail), /private-(scope|message|content)/u);
  assert.doesNotMatch(JSON.stringify(filtered), /private-content/u);
  const body = await get(bodyPath);
  assert.equal(body.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await body.json(), { bodyStatus: 'stored', body: { output: 'private-content', apiKey: '[redacted]' } });
  assert.equal((await get('/' + first.rows[0].id + '/events/' + event + '/body')).status, 404);
  assert.deepEqual(await (await get('/' + request.id + '/events/' + noBody + '/body')).json(), { bodyStatus: 'not_captured' });
  await store.clear('private-scope');
  assert.deepEqual(await (await get(bodyPath)).json(), { bodyStatus: 'cleared' });
});
