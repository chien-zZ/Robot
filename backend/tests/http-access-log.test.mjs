import { verdictText } from './review-packets.mjs';
import { applicationPool } from './application-postgres.mjs';
import { accountFixture, adminLogin, loginCookie } from './account-fixtures.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { installTracing, openTraceStore, traceId } from '../agent-trace.mjs';
import { consoleServer } from '../console-api.mjs';

test('并发 HTTP 请求按请求 ID 配对，准确关联追踪且日志不包含请求数据', async t => {
  const tracing = openTraceStore(await applicationPool(t));
  const stopTracing = await installTracing(() => tracing);
  t.after(() => {
    stopTracing();
  });
  const logs = [];
  t.mock.method(console, 'log', line => logs.push(line));
  t.mock.method(console, 'error', line => logs.push(line));
  t.mock.method(console, 'warn', line => logs.push(line));

  const ids = new Map();
  const audits = [];
  const bothStarted = Promise.withResolvers();
  t.after(() => bothStarted.resolve());
  const store = {
    model: async () => ({ mode: 'model' }),
    answer: async (_settings, question, _history, _rules, { purpose }) => {
      if (purpose === 'audit') {
        const { question: original, draft } = JSON.parse(question);
        audits.push({ question: original, draft, trace: traceId() });
        return verdictText();
      }
      ids.set(question, traceId());
      if (ids.size === 2) bothStarted.resolve();
      await bothStarted.promise;
      if (question === 'private-question-fail') throw Error('private-upstream-error');
      return '回答';
    },
  };
  const { auth, users } = accountFixture();
  const other = { ...adminLogin, email: 'second@example.test' };
  users.set(other.email, { ...users.get(adminLogin.email), id: crypto.randomUUID(), email: other.email, role: 'user' });
  const server = consoleServer({ store, includeChat: true, auth, tracePool: {},
    fleet: { ids: ['private-slot'], qr: slot => ({ slot }) } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port;

  const health = await fetch(origin + '/healthz');
  assert.equal(health.status, 200);
  assert.equal((await health.json()).status, 'ok');
  assert.equal(logs.length, 0);

  const denied = await fetch(origin + '/api/traces/private-path?key=private-query');
  assert.equal(denied.status, 401);
  assert.match(logs.find(line => line.includes('完成请求')), /WARN .*route=\/api\/traces\/:traceId status=401 duration_ms=\d+$/);

  const Cookie = await loginCookie(origin);
  const cookies = [Cookie, await loginCookie(origin, other)];
  const questions = ['private-question-ok', 'private-question-fail'];
  const results = await Promise.all(questions.map((question, index) => fetch(origin + '/api/chat?key=private-query', {
    method: 'POST',
    headers: { Origin: origin, Cookie: cookies[index], 'Content-Type': 'application/json', Authorization: 'Bearer private-token' },
    body: JSON.stringify({ mode: 'model', question }),
  })));
  assert.deepEqual(results.map(response => response.status), [200, 502]);
  assert.deepEqual(await results[0].json(), { answer: '回答' });
  assert.deepEqual(audits, [{ question: questions[0], draft: '回答', trace: ids.get(questions[0]) }]);
  const requestIds = results.map(response => response.headers.get('X-Request-ID'));
  assert.notEqual(requestIds[0], requestIds[1]);
  assert.notEqual(ids.get(questions[0]), ids.get(questions[1]));

  for (const [index, response] of results.entries()) {
    const id = requestIds[index];
    const [start, finish, ...extra] = logs.filter(line => line.includes('request_id=' + id));
    assert.deepEqual(extra, []);
    assert.match(start, /INFO \[HTTP\] 开始请求 .*method=POST route=\/api\/chat$/);
    assert.match(finish, /\[HTTP\] 完成请求 .*duration_ms=\d+ trace_id=[a-f\d-]+$/);
    assert.ok(finish.includes('status=' + response.status + ' '));
    assert.ok(finish.endsWith('trace_id=' + ids.get(questions[index])));
    assert.ok(finish.includes(index === 0 ? ' INFO ' : ' ERROR '));
  }

  assert.doesNotMatch(logs.join('\n'), /private-/);

  const qr = await fetch(origin + '/api/bots/private-slot/qr', { headers: { Cookie } });
  assert.deepEqual(await qr.json(), { slot: 'private-slot' });
  const extra = await fetch(origin + '/api/bots/private-slot/qr/private-segment', { headers: { Cookie } });
  assert.equal(extra.status, 404);
  const wrongMethod = await fetch(origin + '/api/bots/private-slot/qr', { method: 'PUT', headers: { Cookie, Origin: origin } });
  assert.equal(wrongMethod.status, 405);
  for (const [response, label] of [[qr, '/api/bots/:slot/:action'], [extra, '/api/(未匹配)']]) {
    const lines = logs.filter(line => line.includes(response.headers.get('X-Request-ID')));
    assert.equal(lines.length, 2);
    assert.ok(lines.every(line => line.includes('route=' + label)));
  }
  assert.doesNotMatch(logs.join('\n'), /private-/);
});


test('客户端断开时只记录一次请求中断', { timeout: 5000 }, async t => {
  const entered = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const logged = Promise.withResolvers();
  const logs = [];
  const capture = line => {
    logs.push(line);
    if (line.includes('请求中断')) logged.resolve();
  };
  t.mock.method(console, 'log', capture);
  t.mock.method(console, 'warn', capture);
  const store = {
    model: async () => ({ mode: 'model' }),
    answer: () => {
      entered.resolve();
      return answer.promise;
    },
  };
  const server = consoleServer({ store, includeChat: true, auth: accountFixture().auth });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    answer.resolve('回答');
    server.close();
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const Cookie = await loginCookie(origin);
  logs.length = 0;
  const controller = new AbortController();
  const pending = fetch(origin + '/api/chat', {
    signal: controller.signal,
    method: 'POST',
    headers: { Origin: origin, Cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'model', question: '测试问题' }),
  });
  const aborted = assert.rejects(pending, { name: 'AbortError' });
  await entered.promise;
  controller.abort();
  await Promise.all([aborted, logged.promise]);
  answer.resolve('回答');
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(logs.length, 2);
  const id = logs[0].match(/request_id=([a-f\d-]+)/)[1];
  assert.ok(logs[1].includes('request_id=' + id));
  assert.match(logs[1], /WARN \[HTTP\] 请求中断 .*status=- duration_ms=\d+$/);
});
