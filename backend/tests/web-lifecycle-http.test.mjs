import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { installTracing, openTraceStore } from '../agent-trace.mjs';
import { chatServer } from '../console-api.mjs';
import { makeFleet } from '../console-fleet.mjs';
import { responder } from '../reply.mjs';
import { traceDetail, traceList } from '../trace-query.mjs';
import { accountFixture, adminLogin, loginCookie } from './account-fixtures.mjs';

const root = '/api/chat';
const threadList = `${root}/threads?lifecycle=durable`;
const modelKey = 'private-local-model-key';
const httpToken = 'private-http-token';

function captureTerminal(t) {
  const logs = [];
  const disconnected = Promise.withResolvers();
  const capture = line => {
    logs.push(line);
    if (line.includes('chat.transport status=disconnected')) disconnected.resolve();
  };
  for (const method of ['log', 'error', 'warn']) t.mock.method(console, method, capture);
  return { logs, disconnected: disconnected.promise };
}

function lifecycleLines(logs, threadId, requestId) {
  const id = '[a-f0-9-]{36}';
  const format = new RegExp(`^\\S+ (INFO|WARN|ERROR) \\[网页聊天\\] (chat\\.job|chat\\.transport) status=([a-z]+)`
    + ` thread_id=${threadId} request_id=${requestId}(?: trace_id=(${id}))?$`, 'u');
  return logs.filter(line => line.includes('[网页聊天]') && line.includes(`thread_id=${threadId} `)).map(line => {
    assert.match(line, format);
    const [, level, stage, status, traceId] = line.match(format);
    return { level, event: `${stage}:${status}`, traceId };
  });
}

function assertRedacted(logs, ...values) {
  for (const value of values) assert.ok(!logs.some(line => line.includes(value)), `secret leaked to terminal: ${value}`);
}

async function fixture(t, prepare, { tracing = true, autoFinish = false, now } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'robot-web-lifecycle-'));
  const tracePath = join(directory, 'trace.sqlite3');
  const traceStore = tracing ? openTraceStore(tracePath) : undefined;
  const uninstall = traceStore && installTracing(() => traceStore);
  let upstream, calls = 0, verdict = 'ALLOW';
  const model = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${modelKey}`);
    const { stream } = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
    if (!stream) return res.end(JSON.stringify({ choices: [{ message: { content: verdict } }] }));
    calls++;
    upstream = res;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"待审核正文"}}]}\n\n');
    if (autoFinish) res.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(model, 'listening');
  const env = { LLM_BASE_URL: `http://127.0.0.1:${model.address().port}`, LLM_MODEL: 'local', LLM_API_KEY: modelKey };
  const answer = responder({ reply: { mode: 'model' } }, env);
  const store = { model: () => ({ mode: 'model' }), answer: (_settings, ...args) => answer(...args) };
  const { auth, users } = accountFixture(undefined, { now });
  const admin = users.get('admin@example.test');
  const bob = { ...admin, id: randomUUID(), role: 'user', email: 'bob@example.test' };
  users.set(bob.email, bob);
  await prepare?.(directory, store, admin.id, bob.id);
  const fleet = makeFleet([], directory, store);
  const server = chatServer({ store, channel: fleet.web, auth }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const s of [server, model]) { s.closeAllConnections(); s.close(); }
    await fleet.close();
    uninstall?.();
    traceStore?.close();
    if (traceStore) unlinkSync(tracePath);
    unlinkSync(join(directory, 'messages.sqlite3'));
    rmdirSync(directory);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const alice = await loginCookie(origin);
  const other = await loginCookie(origin, { email: bob.email, password: adminLogin.password });
  function http(path, { body, method = body ? 'POST' : 'GET', ndjson, signal, foreign, crossOrigin, cookie = foreign ? other : alice } = {}) {
    const headers = { origin: crossOrigin ?? origin, cookie, 'content-type': 'application/json',
      authorization: `Bearer ${httpToken}` };
    if (ndjson) headers.accept = 'application/x-ndjson';
    return fetch(origin + path, { method, headers, body: JSON.stringify(body), signal });
  }
  return { http, store, server, origin, tracePath, cookies: [alice, other], fail: () => upstream.destroy(),
    calls: () => calls, finish(next = 'ALLOW') {
      verdict = next;
      upstream.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    } };
}

async function stream(response) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^application\/x-ndjson/u);
  const lines = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  return async () => {
    while (!pending.includes('\n')) {
      const part = await lines.read();
      if (part.done) return undefined;
      pending += part.value;
    }
    const end = pending.indexOf('\n');
    const event = JSON.parse(pending.slice(0, end));
    pending = pending.slice(end + 1);
    return event;
  };
}

const input = () => ({ lifecycle: 'durable', requestId: randomUUID(), question: '出差住宿可以报销多少？' });
const resource = body => `${root}/requests/${body.requestId}`;

async function submitted(http, body, signal) {
  const next = await stream(await http(root, { body, ndjson: true, signal }));
  const start = await next();
  assert.equal(start.type, 'start');
  assert.equal(start.id, body.requestId);
  assert.deepEqual(await next(), { type: 'delta', text: '待审核正文' });
  return start.threadId;
}

test('first send survives HTTP abort; reconnect never replays draft text or generates twice', { timeout: 15000 }, async t => {
  const { logs, disconnected } = captureTerminal(t);
  const f = await fixture(t), { http } = f, body = input(), path = resource(body);
  assert.equal((await http(root, { body: { ...body, question: '  ' } })).status, 422);
  assert.deepEqual(await (await http(threadList)).json(), { threads: [] });
  const transport = new AbortController();
  const threadId = await submitted(http, body, transport.signal);
  const history = `${root}/history?lifecycle=durable&threadId=${threadId}`;
  const { threads } = await (await http(threadList)).json();
  assert.deepEqual(threads.map(({ id, title, status }) => [id, title, status]), [[threadId, '出差住宿报销标准', 'running']]);
  const { requests, history: legacy, order } = await (await http(history)).json();
  assert.deepEqual(order, [{ kind: 'request', id: body.requestId }]);
  assert.deepEqual(legacy, []);
  assert.deepEqual(requests.map(({ question, answer }) => [question, answer]), [[body.question, null]]);
  transport.abort();
  await disconnected;
  const initial = lifecycleLines(logs, threadId, body.requestId);
  assert.deepEqual(initial.map(({ event, level }) => [event, level]), [
    ['chat.job:saved', 'INFO'], ['chat.transport:disconnected', 'WARN'],
  ]);
  assert.equal((await (await http(path)).json()).request.status, 'running');
  assert.equal((await http(path, { foreign: true })).status, 404);
  assert.equal((await http(history, { foreign: true })).status, 404);
  const subscription = await stream(await http(`${path}/resume`, { ndjson: true }));
  assert.deepEqual(await subscription(), { type: 'start', id: body.requestId, threadId });
  assert.equal((await (await http(root, { body })).json()).request.status, 'running');
  const remove = `${root}/threads/${threadId}/delete`;
  assert.equal((await http(remove, { body: { confirmed: true } })).status, 409);
  f.finish();
  assert.deepEqual(await subscription(), { type: 'done', answer: '待审核正文' });
  assert.equal(await subscription(), undefined);
  const { request } = await (await http(`${path}/resume`, { ndjson: true })).json();
  assert.equal(request.status, 'completed');
  assert.equal(request.answer, '待审核正文');
  const [saved, detached, completed, ...extra] = lifecycleLines(logs, threadId, body.requestId);
  assert.ok(saved.traceId);
  assert.deepEqual(detached, { level: 'WARN', event: 'chat.transport:disconnected', traceId: saved.traceId });
  assert.deepEqual(completed, { level: 'INFO', event: 'chat.job:completed', traceId: saved.traceId });
  assert.deepEqual(extra, []);
  const trace = traceDetail(f.tracePath, saved.traceId);
  assert.ok(trace.events.some(({ stage, status }) => stage === 'chat.transport' && status === 'disconnected'));
  assertRedacted(logs, body.question, request.answer, modelKey, httpToken, adminLogin.password, ...f.cookies);
  assert.equal((await (await http(history)).json()).requests[0].answer, request.answer);
  assert.deepEqual(await (await http(`${root}/history?threadId=${threadId}`)).json(), {
    history: [{ question: body.question, reply: request.answer }],
  });
  const pin = `${root}/threads/${threadId}/pin`;
  assert.equal((await http(pin, { body: { pinned: true }, foreign: true })).status, 404);
  assert.equal((await (await http(pin, { body: { pinned: true } })).json()).thread.pinned, true);
  const { thread: newer } = await (await http(`${root}/threads`, { body: {} })).json();
  assert.deepEqual((await (await http(threadList)).json()).threads.map(t => t.id), [threadId, newer.id]);
  assert.equal((await (await http(pin, { body: { pinned: false } })).json()).thread.pinned, false);
  assert.equal((await http(remove, { body: { confirmed: false } })).status, 422);
  assert.equal((await http(remove, { body: { confirmed: true } })).status, 200);
  assert.equal((await http(path)).status, 404);
  assert.equal((await http(root, { body })).status, 409);
  assert.equal(f.calls(), 1);
});

test('first read recovers all owners; only retry generates; stop and rejection never save drafts', { timeout: 15000 }, async t => {
  const { logs } = captureTerminal(t);
  const body = input(), path = resource(body);
  const f = await fixture(t, async (directory, store, alice, bob) => {
    const original = makeFleet([], directory, store);
    const { requests } = original.web.threads;
    const orphan = requests.admit(alice, body).request;
    requests.admit(bob, body);
    assert.equal(original.web.reserve(alice, orphan.threadId, body.requestId), false);
    await original.close();
  });
  const { http } = f;
  const { id: threadId, status } = (await (await http(threadList)).json()).threads[0];
  assert.equal(status, 'interrupted');
  const { request: other } = await (await http(path, { foreign: true })).json();
  assert.equal(other.status, 'interrupted');
  const [foreignInterruption] = lifecycleLines(logs, other.threadId, body.requestId);
  assert.ok(foreignInterruption.traceId);
  assert.equal(foreignInterruption.event, 'chat.job:interrupted');
  assert.equal((await (await http(`${path}/resume`, { ndjson: true })).json()).request.status, 'interrupted');
  assert.equal((await (await http(root, { body })).json()).request.status, 'interrupted');
  assert.equal(f.calls(), 0);
  const retry = () => http(`${path}/retry`, { method: 'POST', ndjson: true });
  assert.equal((await http(`${path}/retry`, { method: 'POST', crossOrigin: 'http://foreign.example.test' })).status, 403);
  const first = await stream(await retry());
  assert.equal((await first()).type, 'start');
  assert.equal((await first()).type, 'delta');
  const stopped = await (await http(`${path}/stop`, { method: 'POST' })).json();
  assert.equal(stopped.request.status, 'cancelled');
  assert.equal(stopped.request.answer, null);
  assert.equal((await first()).status, 'cancelled');
  assert.equal(await first(), undefined);
  const second = await stream(await retry());
  assert.equal((await second()).type, 'start');
  assert.equal((await second()).type, 'delta');
  f.finish('POLICY_VIOLATION');
  assert.equal((await second()).type, 'replace');
  assert.equal((await second()).status, 'failed');
  const { request, retryable } = await (await http(path)).json();
  assert.equal(request.status, 'failed');
  assert.equal(request.answer, null);
  assert.match(request.error, /安全/u);
  assert.equal(retryable, true);
  assert.equal(f.calls(), 2);
  const entries = lifecycleLines(logs, threadId, body.requestId);
  assert.deepEqual(entries.map(({ event, level }) => [event, level]), [
    ['chat.job:interrupted', 'WARN'], ['chat.job:saved', 'INFO'], ['chat.job:cancelled', 'INFO'],
    ['chat.job:saved', 'INFO'], ['chat.job:failed', 'ERROR'],
  ]);
  const [interruption, firstSave, cancelled, secondSave, failed] = entries.map(entry => entry.traceId);
  assert.ok(interruption && firstSave && secondSave);
  assert.equal(new Set([interruption, firstSave, secondSave, foreignInterruption.traceId]).size, 4);
  assert.equal(cancelled, firstSave);
  assert.equal(failed, secondSave);
  assert.equal(traceDetail(f.tracePath, failed).outcome, 'POLICY_VIOLATION');
  assertRedacted(logs, body.question, '待审核正文', request.error, 'POLICY_VIOLATION', modelKey, httpToken);
});

test('upstream failure remains a failed job when the trace wrapper completes', { timeout: 15000 }, async t => {
  const { logs } = captureTerminal(t);
  const f = await fixture(t);
  const body = input();
  const next = await stream(await f.http(root, { body, ndjson: true }));
  const { threadId } = await next();
  assert.equal((await next()).type, 'delta');
  f.fail();
  assert.equal((await next()).status, 'failed');
  assert.equal(await next(), undefined);
  const { request } = await (await f.http(resource(body))).json();
  assert.equal(request.status, 'failed');
  assert.equal(request.answer, null);
  const [saved, failed, ...extra] = lifecycleLines(logs, threadId, body.requestId);
  assert.ok(saved.traceId);
  assert.deepEqual(failed, { level: 'ERROR', event: 'chat.job:failed', traceId: saved.traceId });
  assert.deepEqual(extra, []);
  const detail = traceDetail(f.tracePath, failed.traceId);
  assert.equal(detail.outcome, 'failed');
  assert.ok(detail.events.some(({ stage, status }) => stage === 'chat.job' && status === 'failed'));
  assert.deepEqual(detail.events.filter(({ stage }) => stage === 'request').map(({ status }) => status), ['started', 'completed']);
  const list = traceList(f.tracePath, new URLSearchParams({ id: failed.traceId }));
  assert.deepEqual(list.rows.map(({ outcome }) => outcome), ['failed']);
});

test('lifecycle logging works without an installed trace store', { timeout: 15000 }, async t => {
  const { logs, disconnected } = captureTerminal(t);
  const f = await fixture(t, undefined, { tracing: false });
  const body = input();
  const transport = new AbortController();
  const threadId = await submitted(f.http, body, transport.signal);
  transport.abort();
  await disconnected;
  const stopped = await (await f.http(`${resource(body)}/stop`, { method: 'POST' })).json();
  assert.equal(stopped.request.status, 'cancelled');
  assert.deepEqual(lifecycleLines(logs, threadId, body.requestId), [
    { level: 'INFO', event: 'chat.job:saved', traceId: undefined },
    { level: 'WARN', event: 'chat.transport:disconnected', traceId: undefined },
    { level: 'INFO', event: 'chat.job:cancelled', traceId: undefined },
  ]);
});

async function disconnectDuringConfig(t, f, path, body) {
  const { entered, resume } = pauseModel(t, f), closed = Promise.withResolvers();
  const watch = (req, res) => {
    if (req.url === path) res.once('close', closed.resolve);
  };
  f.server.on('request', watch);
  const controller = new AbortController();
  const pending = f.http(path, { method: 'POST', body, ndjson: true, signal: controller.signal });
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  await entered;
  controller.abort();
  await Promise.all([closed.promise, rejected]);
  resume();
  await new Promise(resolve => setImmediate(resolve));
  f.server.off('request', watch);
}

test('disconnect during delayed config does not admit a question or restart an interrupted request', { timeout: 15000 }, async t => {
  captureTerminal(t);
  const body = input();
  const f = await fixture(t, async (directory, store, alice) => {
    const original = makeFleet([], directory, store);
    original.web.threads.requests.admit(alice, body);
    await original.close();
  }, { tracing: false });
  assert.equal((await (await f.http(resource(body))).json()).request.status, 'interrupted');
  const fresh = input();
  await disconnectDuringConfig(t, f, root, fresh);
  assert.equal((await f.http(resource(fresh))).status, 404);
  assert.equal((await (await f.http(threadList)).json()).threads.length, 1);
  await disconnectDuringConfig(t, f, `${resource(body)}/retry`);
  assert.equal((await (await f.http(resource(body))).json()).request.status, 'interrupted');
  assert.equal(f.calls(), 0);
  const threadId = await submitted(f.http, fresh);
  assert.equal(typeof threadId, 'string');
  assert.equal((await (await f.http(root, { body: fresh })).json()).request.status, 'running');
  assert.equal(f.calls(), 1);
  assert.equal((await (await f.http(`${resource(fresh)}/stop`, { method: 'POST' })).json()).request.status, 'cancelled');
});

async function finishTurn(f, body) {
  const next = await stream(await f.http(root, { body, ndjson: true }));
  const start = await next();
  assert.equal((await next()).type, 'delta');
  f.finish();
  assert.equal((await next()).type, 'done');
  assert.equal(await next(), undefined);
  return start;
}

test('mixed HTTP history uses display order and deleting legacy invalidates in-memory revisions', { timeout: 15000 }, async t => {
  captureTerminal(t);
  const f = await fixture(t, undefined, { tracing: false });
  await finishTurn(f, { question: '旧协议首条' });
  const durable = { ...input(), threadId: 'legacy' };
  await finishTurn(f, durable);
  const latest = await finishTurn(f, { question: '旧协议末条' });
  const result = await (await f.http(`${root}/history?lifecycle=durable&threadId=legacy`)).json();
  assert.deepEqual(result.history.map(turn => turn.question), ['旧协议首条', '旧协议末条']);
  assert.deepEqual(result.order, [
    { kind: 'history', index: 0 }, { kind: 'request', id: durable.requestId }, { kind: 'history', index: 1 },
  ]);
  assert.equal((await f.http(`${root}/threads/legacy/delete`, { body: { confirmed: true } })).status, 200);
  const revise = await f.http(root, { body: { question: '修订旧问题', revises: latest.id }, ndjson: true });
  assert.equal(revise.status, 409);
  assert.equal(f.calls(), 3);
  assert.deepEqual(await (await f.http(`${root}/history`)).json(), { history: [] });
});

test('legacy and durable admissions share the per-IP minute budget; replay and reads are free', { timeout: 15000 }, async t => {
  captureTerminal(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const f = await fixture(t, undefined, { tracing: false });
  const body = input();
  await finishTurn(f, body);
  for (const path of [resource(body), `${resource(body)}/resume`]) assert.equal((await f.http(path)).status, 200);
  assert.equal((await f.http(root, { body })).status, 200);
  for (let index = 1; index < 10; index++) {
    await finishTurn(f, { ...input(), lifecycle: index % 2 ? undefined : 'durable' });
  }
  assert.equal(f.calls(), 10);
  for (const path of [resource(body), `${resource(body)}/resume`]) assert.equal((await f.http(path)).status, 200);
  assert.equal((await f.http(root, { body })).status, 200);
  for (const lifecycle of [undefined, 'durable']) {
    assert.equal((await f.http(root, { body: { ...input(), lifecycle } })).status, 429);
  }
  assert.equal(f.calls(), 10);
  now += 60000;
  await finishTurn(f, input());
  assert.equal(f.calls(), 11);
});

test('legacy and durable admissions share four active slots and release them on completion or stop', { timeout: 15000 }, async t => {
  captureTerminal(t);
  const f = await fixture(t, undefined, { tracing: false });
  const body = input();
  const legacy = await stream(await f.http(root, { body: { ...input(), lifecycle: undefined }, ndjson: true }));
  await legacy();
  assert.equal((await legacy()).type, 'delta');
  await submitted(f.http, body);
  const other = [input(), input()];
  for (const item of other) await submitted(f.http, item);
  for (const lifecycle of ['durable', undefined]) {
    const { thread } = await (await f.http(`${root}/threads`, { body: {} })).json();
    assert.equal((await f.http(root, { body: { ...input(), threadId: thread.id, lifecycle } })).status, 429);
  }
  assert.equal((await f.http(root, { body })).status, 200);
  assert.equal((await f.http(`${resource(body)}/retry`, { method: 'POST' })).status, 200);
  assert.equal(f.calls(), 4);
  f.finish();
  const finished = other.pop();
  // The latest upstream belongs to this durable request; status reads synchronize its completion.
  while ((await (await f.http(resource(finished))).json()).request.status === 'running') {
    await new Promise(resolve => setImmediate(resolve));
  }
  const replacement = input();
  await submitted(f.http, replacement);
  assert.equal((await (await f.http(`${resource(body)}/stop`, { method: 'POST' })).json()).request.status, 'cancelled');
  const { thread } = await (await f.http(`${root}/threads`, { body: {} })).json();
  const last = await stream(await f.http(root, { body: { ...input(), threadId: thread.id, lifecycle: undefined }, ndjson: true }));
  await last();
  assert.equal((await last()).type, 'delta');
  f.finish();
  assert.equal((await last()).type, 'done');
  assert.equal(await last(), undefined);
  const afterLegacy = input();
  await submitted(f.http, afterLegacy);
  for (const item of [...other, replacement, afterLegacy]) await f.http(`${resource(item)}/stop`, { method: 'POST' });
});

function fromAddress(f, body, localAddress) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(new URL(root, f.origin), { method: 'POST', localAddress,
      headers: { origin: f.origin, cookie: f.cookies[0], 'content-type': 'application/json', accept: 'application/x-ndjson' } }, res => {
      let content = '';
      res.on('data', chunk => { content += chunk; });
      res.on('end', () => {
        if (res.statusCode === 200) assert.equal(JSON.parse(content.trim().split('\n').at(-1)).type, 'done');
        resolve(res.statusCode);
      });
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

test('mixed protocols share the global minute budget across distinct client addresses', { timeout: 15000 }, async t => {
  captureTerminal(t);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const f = await fixture(t, undefined, { tracing: false, autoFinish: true });
  for (let index = 0; index < 30; index++) {
    const address = `127.0.0.${2 + Math.floor(index / 10)}`;
    const body = { ...input(), lifecycle: index % 2 ? undefined : 'durable' };
    assert.equal(await fromAddress(f, body, address), 200);
    if (body.lifecycle === 'durable') {
      let request;
      do { request = (await (await f.http(resource(body))).json()).request; } while (request.status === 'running');
      assert.equal(request.status, 'completed');
      assert.equal(request.answer, '待审核正文');
    }
  }
  for (const lifecycle of [undefined, 'durable']) {
    assert.equal(await fromAddress(f, { ...input(), lifecycle }, '127.0.0.5'), 429);
  }
  assert.equal(f.calls(), 30);
});

function pauseModel(t, f) {
  const entered = Promise.withResolvers(), settings = Promise.withResolvers();
  const model = t.mock.method(f.store, 'model', () => {
    model.mock.restore();
    entered.resolve();
    return settings.promise;
  });
  return { entered: entered.promise, resume: () => settings.resolve({ mode: 'model' }) };
}

test('a retry delayed across another retry and Stop cannot restart the cancelled attempt', { timeout: 15000 }, async t => {
  captureTerminal(t);
  const f = await fixture(t, undefined, { tracing: false }), body = input();
  const first = await stream(await f.http(root, { body, ndjson: true }));
  await first();
  assert.equal((await first()).type, 'delta');
  f.fail();
  assert.equal((await first()).status, 'failed');
  const { entered, resume } = pauseModel(t, f);
  const path = resource(body), retry = ndjson => f.http(`${path}/retry`, { method: 'POST', ndjson });
  const stale = retry(true);
  await entered;
  const second = await stream(await retry(true));
  assert.equal((await second()).type, 'start');
  assert.equal((await second()).type, 'delta');
  const stopped = await (await f.http(`${path}/stop`, { method: 'POST' })).json();
  assert.equal(stopped.request.status, 'cancelled');
  resume();
  assert.equal((await stale).status, 409);
  assert.deepEqual(await (await f.http(path)).json(), stopped);
  assert.equal(f.calls(), 2);
});

test('a legacy UUID claim rejects durable admission and retry without changing storage', { timeout: 15000 }, async t => {
  captureTerminal(t);
  const f = await fixture(t, undefined, { tracing: false });
  const { thread } = await (await f.http(`${root}/threads`, { body: {} })).json();
  const body = { ...input(), threadId: thread.id };
  const legacy = data => finishTurn(f, { ...data, lifecycle: undefined });
  await legacy(body);
  assert.equal((await f.http(root, { body })).status, 409);
  assert.equal((await f.http(resource(body))).status, 404);
  const retry = input();
  const threadId = await submitted(f.http, retry);
  const path = resource(retry);
  const stopped = await (await f.http(`${path}/stop`, { method: 'POST' })).json();
  assert.equal(stopped.request.status, 'cancelled');
  await legacy({ ...retry, threadId });
  const before = await (await f.http(path)).json();
  assert.equal((await f.http(`${path}/retry`, { method: 'POST' })).status, 409);
  assert.deepEqual(await (await f.http(path)).json(), before);
  assert.equal(f.calls(), 3);
  const history = await (await f.http(`${root}/history?lifecycle=durable&threadId=${thread.id}`)).json();
  assert.deepEqual(history, { history: [{ question: body.question, reply: '待审核正文' }], requests: [], order: [{ kind: 'history', index: 0 }] });
});

test('legacy disconnect holds the thread and fourth slot through abort cleanup', { timeout: 15000 }, async t => {
  captureTerminal(t);
  const f = await fixture(t, undefined, { tracing: false });
  const active = [input(), input(), input()];
  for (const item of active) await submitted(f.http, item);
  const { thread } = await (await f.http(`${root}/threads`, { body: {} })).json();
  const body = { ...input(), lifecycle: undefined, threadId: thread.id };
  const abort = new AbortController(), aborted = Promise.withResolvers(), cleanup = Promise.withResolvers();
  const answer = f.store.answer;
  t.mock.method(f.store, 'answer', async (settings, text, history, instructions, options) => {
    const result = answer(settings, text, history, instructions, options);
    if (options.turn?.memory.id !== body.requestId) return result;
    options.signal.addEventListener('abort', aborted.resolve, { once: true });
    try { return await result; }
    finally { await cleanup.promise; }
  });
  try {
    const legacy = await stream(await f.http(root, { body, ndjson: true, signal: abort.signal }));
    assert.equal((await legacy()).type, 'start');
    assert.equal((await legacy()).type, 'delta');
    abort.abort();
    await aborted.promise;
    assert.equal((await f.http(root, { body: { ...input(), threadId: thread.id } })).status, 409);
    assert.equal((await f.http(root, { body: input() })).status, 429);
  } finally { cleanup.resolve(); }
  const replacement = { ...input(), threadId: thread.id };
  await submitted(f.http, replacement);
  for (const item of [...active, replacement]) await f.http(`${resource(item)}/stop`, { method: 'POST' });
});

for (const expiry of [false, true]) {
  test(`durable viewers lose private frames on ${expiry ? 'session expiry' : 'logout'}`, { timeout: 15000 }, async t => {
    captureTerminal(t);
    let now = Date.now();
    const f = await fixture(t, undefined, { tracing: false, now: () => now }), body = input();
    const path = resource(body), next = await stream(await f.http(root, { body, ndjson: true }));
    assert.equal((await next()).type, 'start');
    assert.equal((await next()).type, 'delta');
    if (expiry) now += 8 * 60 * 60 * 1000 - 1000;
    const cookie = await loginCookie(f.origin);
    const valid = await stream(await f.http(`${path}/resume`, { cookie, ndjson: true }));
    assert.equal((await valid()).type, 'start');
    if (expiry) now += 1000;
    else {
      assert.equal((await f.http('/api/logout', { method: 'POST' })).status, 200);
      assert.equal(await next(), undefined);
    }
    assert.equal((await (await f.http(path, { cookie })).json()).request.status, 'running');
    f.finish();
    assert.equal(await next(), undefined);
    assert.deepEqual(await valid(), { type: 'done', answer: '待审核正文' });
    assert.equal((await f.http(path)).status, 401);
    assert.equal(f.calls(), 1);
  });
}

test('logout during pending settings leaves no accepted request or thread', { timeout: 15000 }, async t => {
  captureTerminal(t);
  const f = await fixture(t, undefined, { tracing: false }), body = input();
  const { entered, resume } = pauseModel(t, f);
  const pending = f.http(root, { body, ndjson: true });
  await entered;
  assert.equal((await f.http('/api/logout', { method: 'POST' })).status, 200);
  resume();
  assert.equal((await pending).status, 401);
  const cookie = await loginCookie(f.origin);
  assert.equal((await f.http(resource(body), { cookie })).status, 404);
  assert.deepEqual(await (await f.http(threadList, { cookie })).json(), { threads: [] });
  assert.equal(f.calls(), 0);
});

test('expiry during pending retry leaves the earlier attempt untouched', { timeout: 15000 }, async t => {
  captureTerminal(t);
  let now = Date.now();
  const f = await fixture(t, undefined, { tracing: false, now: () => now }), body = input();
  await submitted(f.http, body);
  const path = resource(body), options = { method: 'POST' };
  const stopped = await (await f.http(`${path}/stop`, options)).json();
  const { entered, resume } = pauseModel(t, f);
  const pending = f.http(`${path}/retry`, options);
  await entered;
  now += 8 * 60 * 60 * 1000;
  resume();
  assert.equal((await pending).status, 401);
  assert.deepEqual(await (await f.http(path, { cookie: await loginCookie(f.origin) })).json(), stopped);
  assert.equal(f.calls(), 1);
});
