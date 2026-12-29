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
import { traceDetail, traceEventBody } from '../trace-query.mjs';

test('追踪接口要求管理员会话，按实例和事件过滤，分页且保护正文', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trace-query-'));
  const pool = await applicationPool(t);
  const store = openTraceStore(pool, { now: () => 1234567890000 });
  const request = await store.begin('qq', 'qq-01', 'private-scope', true);
  const external = 'mcp_' + 'a'.repeat(32);
  const event = await store.write(request, 'model.response', 'received', { ms: 42, prompt: 'private-message', tool: 'private-content' },
    { output: 'private-content', apiKey: 'test-secret' })();
  const noBody = await store.write(request, 'delivery', 'unconfirmed', {})();
  const inline = await store.write(request, 'model.response', 'received', {}, {
    choices: [{ message: { content: [{ text: '<thi' }, { text: 'nk>private thought</think>visible' }] } }],
  })();
  await store.write(request, 'tool.result', 'ok', { tool: 'calculate', ms: 8 })();
  await store.write(request, 'tool.result', 'ok', { tool: external, ms: 30 })();
  await store.write(request, 'tool.result', 'ok', { tool: '[redacted]', externalTool: true, ms: 14 })();
  await store.write(request, 'mcp.attempt', 'completed', { tool: external, ms: 24 })();
  await store.write(request, 'mcp.attempt', 'completed', { tool: external, attempt: 1, ms: 12, mcp: {
    dnsMs: 1.4, bodyMs: 2, requests: 3, initializations: 1, connections: 1, socketReuses: 2, sessionReused: false, stateful: true,
    address: '93.184.215.14', sessionId: 'fixture-private-session', secret: 'fixture-private-key',
  } })();
  await store.write(request, 'mcp.attempt', 'session_expired', { tool: external, attempt: 1, ms: 6, reason: '93.184.215.14', mcp: {
    dnsMs: 0, bodyMs: 0, requests: 1, initializations: 0, connections: 0, socketReuses: 1, sessionReused: true, stateful: true,
  } })();
  await store.write(request, 'mcp.attempt', 'quota', { tool: external, attempt: 1, ms: 3, mcp: { permissionMs: 2, requests: 0 } })();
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
  assert.deepEqual(detail.execution.timing['tool.result'], { ms: 8, measured: 1 });
  assert.deepEqual(detail.execution.timing['mcp.attempt'], { ms: 45, measured: 4 });
  const { attempts, totals } = detail.execution.mcp;
  assert.deepEqual(attempts.map(item => [item.status, item.requests, item.sessionReused]), [
    ['completed', undefined, undefined], ['completed', 3, false], ['session_expired', 1, true], ['quota', 0, undefined],
  ]);
  assert.equal(attempts[1].eventId, detail.events.find(item => item.detail.mcp?.requests === 3).id);
  assert.deepEqual(attempts[2].skipped, ['initializeMs', 'initializedMs', 'tcpMs', 'tlsMs']);
  assert.equal(attempts[0].skipped, undefined);
  assert.deepEqual(totals.ms, { total: 45, measured: 4 });
  assert.deepEqual(totals.requests, { total: 4, measured: 3 });
  assert.deepEqual(totals.dnsMs, { total: 1, measured: 2 });
  assert.deepEqual(totals.initializeMs, { total: null, measured: 0 });
  assert.deepEqual(totals.sessionReuses, { total: 1, measured: 2 });
  assert.doesNotMatch(JSON.stringify(detail), /93\.184\.215\.14|fixture-private/u);
  assert.ok(!JSON.stringify(detail).includes(external));
  assert.equal(detail.events[0].id, event);
  assert.doesNotMatch(JSON.stringify(detail), /private-(scope|message|content)/u);
  assert.doesNotMatch(JSON.stringify(filtered), /private-content/u);
  const body = await get(bodyPath);
  assert.equal(body.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await body.json(), { bodyStatus: 'stored', body: { output: 'private-content', apiKey: '[redacted]' } });
  const inlineBody = await (await get(`/${request.id}/events/${inline}/body`)).json();
  assert.deepEqual(inlineBody.body.choices[0].message.content, ['[redacted]']);
  assert.equal((await get('/' + first.rows[0].id + '/events/' + event + '/body')).status, 404);
  assert.deepEqual(await (await get('/' + request.id + '/events/' + noBody + '/body')).json(), { bodyStatus: 'not_captured' });
  await store.clear('private-scope');
  assert.deepEqual(await (await get(bodyPath)).json(), { bodyStatus: 'cleared' });
});

test('trace accounting reads past multiple metadata pages while the public event and body rules stay intact', async t => {
  const pool = await applicationPool(t);
  let now = 1234567890000;
  const store = openTraceStore(pool, { now: () => now, ttl: 10 });
  const trace = await store.begin('web', 'web', null, true);
  const write = (stage, status, detail, body) => store.write(trace, stage, status, detail, body)();
  await write('chat.job', 'saved', { attempt: 4 });
  await write('knowledge.validation', 'private-status', { route: 'private-route', phase: 'private-phase', reason: 'private-reason' });
  const bodyId = await write('model.request', 'submitted', { purpose: 'answer', attempt: 1, requestAttempt: 4, protocolFallback: false },
    { messages: [{ content: 'private-body' }], apiKey: 'private-key' });
  await pool.query(`INSERT INTO event(id,trace_id,at,stage,status,tool,detail,body_status)
    SELECT $1 || ':padding-' || n,$1,$2,'tool.result','ok','calculate','{"ms":1}','not_captured'
    FROM generate_series(1,1003) AS n`, [trace.id, now]);
  await write('model.http', 'http_error', { attempt: 1, http: 503 });
  await write('model.response', 'http_error', { attempt: 1, http: 503 });
  await write('model.request', 'submitted', { purpose: 'tool_summary', attempt: 2, protocolFallback: true, requestAttempt: 4 });
  await write('model.response', 'cancelled', { attempt: 2, http: null });
  await write('model.response', 'received', { purpose: 'audit', attempt: 3 });
  await write('audit', 'NEEDS_KNOWLEDGE', { purpose: 'audit' });
  await write('tool.result', 'timeout', { tool: 'read_url', admission: 'dispatched', ms: 3 });
  await write('tool.result', 'ok', { tool: 'read_url', admission: 'reused' });
  await write('tool.result', 'rejected', { tool: 'read_url', admission: 'denied' });
  await write('tool.result', 'ok', { tool: `mcp_${'b'.repeat(32)}`, externalTool: true, admission: 'dispatched' });
  await write('mcp.attempt', 'timeout', { attempt: 1, mcp: { handshakeRequests: 1, businessRequests: 0, charged: null,
    settlement: 'unknown', queueStatus: 'timeout', endpoint: 'private-endpoint' } });
  await write('mcp.attempt', 'completed', { attempt: 2, mcp: { handshakeRequests: 2, businessRequests: 1, charged: 1, settlement: 'settled' } });
  await write('knowledge.retrieval', 'matched', { route: 'explicit', source: 'initial', count: 1 });
  await write('knowledge.retrieval', 'empty', { route: 'handoff', source: 'supplemental', count: 0 });
  await write('knowledge.retrieval', 'matched', { route: 'audit_recovery', source: 'initial', count: 1 });
  await write('knowledge.validation', 'valid', { route: 'audit_recovery', phase: 'save', count: 2, supplemental: 1 });
  await store.end(trace.id);

  const detail = await traceDetail(pool, trace.id);
  const { execution } = detail;
  assert.equal(detail.events.length, 500);
  assert.equal(detail.truncated, true);
  assert.equal(execution.requestAttempt, 4);
  assert.deepEqual(execution.attempts.map(({ attempt, status }) => [attempt, status]), [[1, 'http_error'], [2, 'cancelled'], [3, 'received']]);
  assert.deepEqual(execution.purposes.tool_summary, { stage: 'generation', attempts: 1, statuses: { cancelled: 1 },
    protocolFallbacks: { total: 1, measured: 1 } });
  assert.deepEqual(execution.review, { audit: { NEEDS_KNOWLEDGE: 1 } });
  assert.deepEqual(execution.local.admissions, { unknown: 1003, dispatched: 1, reused: 1, denied: 1 });
  assert.deepEqual(execution.timing['tool.result'], { ms: 1006, measured: 1004 });
  assert.deepEqual(execution.mcp.totals.handshakeRequests, { total: 3, measured: 2 });
  assert.deepEqual(execution.mcp.totals.businessRequests, { total: 1, measured: 2 });
  assert.deepEqual(execution.mcp.totals.charged, { total: 1, measured: 1 });
  assert.deepEqual(execution.mcp.totals.retries, { total: 1, measured: 2 });
  assert.equal(execution.mcp.unknownCharges, 1);
  assert.deepEqual(execution.knowledge.retrieval, { explicit: { initial: { matched: 1 } }, handoff: { supplemental: { empty: 1 } },
    audit_recovery: { initial: { matched: 1 } } });
  assert.deepEqual(execution.knowledge.validation, { unknown: { unknown: { unknown: 1 } }, audit_recovery: { save: { valid: 1 } } });
  assert.doesNotMatch(JSON.stringify(detail), /private-|mcp_b{32}|padding-1500/u);
  assert.deepEqual(await traceEventBody(pool, trace.id, bodyId), {
    bodyStatus: 'stored', body: { messages: [{ content: 'private-body' }], apiKey: '[redacted]' },
  });
  now += 11;
  await store.purge();
  assert.deepEqual(await traceEventBody(pool, trace.id, bodyId), { bodyStatus: 'expired' });
  assert.deepEqual((await traceDetail(pool, trace.id)).execution, execution);
});
