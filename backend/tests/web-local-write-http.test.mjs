import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { openTraceStore } from '../agent-trace.mjs';
import { conversationId } from '../conversation.mjs';
import { webConversation } from '../web-threads.mjs';
import { loginCookie } from './account-fixtures.mjs';
import { frames, snapshot } from './web-answer-delivery-fixture.mjs';
import { fixture, finishedTrace } from './web-lifecycle-fixture.mjs';
import { dueAt, question, text, writeModel } from './web-local-write-process.mjs';

const pathFor = id => `/api/chat/requests/${id}`;
const submit = (question, extra) => ({ lifecycle: 'durable', requestId: randomUUID(), question, ...extra });
const collect = async response => Array.fromAsync(frames(await response));

async function crashAt(t, pool, gap, body) {
  const script = fileURLToPath(new URL('./web-local-write-process.mjs', import.meta.url));
  const child = fork(script, ['--local-write-fault', pool.options.database, gap], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(child, 'exit');
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  };
  t.after(stop);
  const [{ origin }] = await Promise.race([once(child, 'message'), exited.then(() => assert.fail('Backend stopped before listening'))]);
  const cookie = await loginCookie(origin);
  const boundary = once(child, 'message').then(([message]) => message);
  const incoming = collect(fetch(origin + '/api/chat', { method: 'POST', signal: t.signal, body: JSON.stringify(body),
    headers: { origin, cookie, 'content-type': 'application/json', accept: 'application/x-ndjson' } })).catch(error => error);
  assert.deepEqual(await Promise.race([boundary, incoming]), { gap });
  await stop();
  assert.ok((await incoming) instanceof Error);
}

for (const gap of ['before', 'after']) {
  test(`durable reminder converges after losing the backend ${gap} commit`, { timeout: 30000 }, async t => {
    let owner;
    const f = await fixture(t, (_dir, store, account) => { owner = account; writeModel(store, t.mock); }, { databaseAuth: true });
    const body = submit(question), path = pathFor(body.requestId);
    const reminders = async () => (await f.pool.query('SELECT code,text,due,state FROM private_reminders WHERE chat=$1', [owner])).rows;
    await crashAt(t, f.pool, gap, body);
    const first = await snapshot(f, path);
    assert.equal(first.request.status, gap === 'before' ? 'interrupted' : 'completed');
    assert.equal((await reminders()).length, Number(gap === 'after'));
    assert.equal((await f.http(path, { foreign: true })).status, 404);
    assert.equal((await f.http('/api/chat', { body: { ...body, question: '另一个问题' } })).status, 409);
    const retry = () => f.http(path + '/retry', { method: 'POST', ndjson: true, signal: t.signal });
    if (gap === 'before') {
      const terminals = await Promise.all([retry(), retry()].map(async response => {
        const r = await response;
        if (r.status === 409) return 'conflict';
        if (/application\/json/u.test(r.headers.get('content-type'))) return (await r.json()).request.status;
        return (await collect(r)).at(-1).type;
      }));
      assert.ok(terminals.includes('done'));
      assert.ok(terminals.every(status => ['done', 'completed', 'conflict'].includes(status)));
    } else assert.equal((await retry()).status, 409);
    const { request } = await snapshot(f, path);
    assert.equal(request.status, 'completed');
    const replay = await (await f.http('/api/chat', { body })).json();
    assert.equal(replay.request.answer, request.answer);
    const [saved, ...duplicates] = await reminders();
    assert.deepEqual(duplicates, []);
    assert.deepEqual([saved.text, Number(saved.due), saved.state], [text, Date.parse(dueAt), 'pending']);
    assert.ok(request.answer.includes(saved.code));
    const window = JSON.stringify(conversationId(webConversation(owner, request.threadId)));
    const context = await f.pool.query('SELECT context FROM reminder_follow_up WHERE window_key=$1', [window]);
    assert.deepEqual(context.rows.map(row => JSON.parse(row.context)), [{ code: saved.code, version: 1 }]);
    const turns = await f.pool.query('SELECT reply FROM conversation_turns WHERE web_request_id=$1', [body.requestId]);
    assert.deepEqual(turns.rows, [{ reply: request.answer }]);
    const next = await collect(f.http('/api/chat', { ndjson: true, body: submit(question, { threadId: request.threadId }) }));
    assert.equal(next.at(-1).type, 'done');
    assert.equal((await reminders()).length, 2);
  });
}

test('a failed display-only completion preserves the preference and its old trace', { timeout: 30000 }, async t => {
  const f = await fixture(t, (_dir, store) => writeModel(store, t.mock), { databaseAuth: true });
  const seed = submit('记住我的出行方式：高铁');
  const seeded = (await collect(f.http('/api/chat', { ndjson: true, body: seed }))).at(-1);
  assert.equal(seeded.type, 'done');
  const { id: seedTrace } = await finishedTrace(f.pool, seed.requestId);
  const { rows: [seedRecord] } = await f.pool.query('SELECT scope FROM trace WHERE id=$1', [seedTrace]);
  assert.ok(seedRecord.scope);
  assert.equal((await f.pool.query("SELECT 1 FROM event WHERE trace_id=$1 AND body_status='stored'", [seedTrace])).rowCount, 0);
  // Seed an older captured body in the same conversation. New reviews store metadata only.
  const store = openTraceStore(f.pool);
  const previous = await store.begin('web', 'web', seedRecord.scope, true);
  const previousTrace = previous.id;
  await store.write(previous, 'reply', 'ready', {}, '旧版合成诊断正文')();
  await store.end(previousTrace);
  const { request } = await snapshot(f, pathFor(seed.requestId));
  const body = submit('忘记我的所有偏好', { threadId: request.threadId });
  const { requests } = f.fleet.web.threads;
  const { completeSaved } = requests;
  t.mock.method(requests, 'completeSaved', async (...args) => {
    if (args[1] === body.requestId) throw Error('Injected completion failure');
    return completeSaved(...args);
  });
  const first = (await collect(f.http('/api/chat', { ndjson: true, body }))).at(-1);
  assert.equal(first.status, 'failed');
  const prefs = () => f.pool.query('SELECT value FROM preferences');
  const traceBodies = () => f.pool.query('SELECT 1 FROM event WHERE trace_id=$1 AND body_status=\'stored\'', [previousTrace]);
  assert.deepEqual((await prefs()).rows, [{ value: '高铁' }]);
  assert.ok((await traceBodies()).rowCount > 0);
  requests.completeSaved.mock.restore();
  const path = pathFor(body.requestId);
  const saved = (await collect(f.http(path + '/retry', { method: 'POST', ndjson: true }))).at(-1);
  assert.equal(saved.type, 'done');
  assert.equal((await snapshot(f, path)).request.answer, saved.answer);
  assert.equal((await prefs()).rowCount, 0);
  assert.equal((await traceBodies()).rowCount, 0);
  assert.equal((await f.pool.query('SELECT 1 FROM conversation_turns')).rowCount, 0);

  // Simulate an older interrupted request whose write outcome cannot be inferred from request status.
  const old = submit('记住我的出行方式：飞机');
  await f.pool.query(`INSERT INTO web_requests(account_id,id,thread_id,question,status,created_at,updated_at)
    SELECT account_id,$2,thread_id,$3,'interrupted',created_at,updated_at FROM web_requests WHERE id=$1`,
  [seed.requestId, old.requestId, old.question]);
  const refused = (await collect(f.http(pathFor(old.requestId) + '/retry', { method: 'POST', ndjson: true }))).at(-1);
  assert.equal(refused.status, 'failed');
  assert.match(refused.message, /无法确认上次操作/u);
  assert.equal((await prefs()).rowCount, 0);
});

test('credential revocation at save refuses reminder creation, rescheduling and cancellation', { timeout: 30000 }, async t => {
  let owner;
  const f = await fixture(t, (_dir, store, id) => { owner = id; writeModel(store, t.mock); }, { databaseAuth: true });
  const seed = submit(question);
  assert.equal((await collect(f.http('/api/chat', { ndjson: true, body: seed }))).at(-1).type, 'done');
  const { request } = await snapshot(f, pathFor(seed.requestId));
  const reminders = async () => (await f.pool.query('SELECT code,due,state,version FROM private_reminders WHERE chat=$1', [owner])).rows;
  const original = await reminders();
  assert.equal(original.length, 1);
  const { requests } = f.fleet.web.threads;
  const { guardSave } = requests;
  t.mock.method(requests, 'guardSave', async (...args) => {
    await f.pool.query('UPDATE console_accounts SET credential_version=credential_version+1 WHERE id=$1', [owner]);
    await guardSave(...args);
  });
  for (const input of [question, '把刚刚的这条提醒改到下午2点。', `取消提醒 ${original[0].code}`]) {
    const cookie = await loginCookie(f.origin);
    const body = submit(input, { threadId: request.threadId });
    const received = await collect(f.http('/api/chat', { ndjson: true, body, cookie }));
    assert.deepEqual(received.at(-1), { type: 'error', message: '请登录账号', status: 'failed' });
    assert.deepEqual(await reminders(), original);
  }
  assert.equal(requests.guardSave.mock.callCount(), 3);
});

test('legacy JSON and streaming forget require approval and current credentials', { timeout: 30000 }, async t => {
  let owner, verdict = 'ALLOW', revoke = false;
  const f = await fixture(t, (_dir, store, account) => {
    owner = account;
    writeModel(store, t.mock, async () => {
      if (revoke) await store.pool.query('UPDATE console_accounts SET credential_version=credential_version+1 WHERE id=$1', [owner]);
      return verdict;
    });
  }, { databaseAuth: true });
  const send = (question, options) => f.http('/api/chat', { body: { question }, ...options });
  const prefs = async () => (await f.pool.query('SELECT value FROM preferences WHERE member=$1', [owner])).rows;
  assert.equal((await send('记住我的出行方式：高铁')).status, 200);
  verdict = 'POLICY_VIOLATION';
  assert.equal((await send('忘记我的所有偏好')).status, 422);
  assert.deepEqual(await prefs(), [{ value: '高铁' }]);
  verdict = 'ALLOW';
  for (const ndjson of [false, true]) {
    const cookie = await loginCookie(f.origin);
    revoke = true;
    const response = await send('忘记我的所有偏好', { ndjson, cookie });
    if (ndjson) assert.deepEqual((await collect(response)).at(-1), { type: 'error', message: '请登录账号' });
    else assert.equal(response.status, 401);
    assert.deepEqual(await prefs(), [{ value: '高铁' }]);
    revoke = false;
  }
  const cookie = await loginCookie(f.origin);
  assert.equal((await send('忘记我的所有偏好', { cookie })).status, 200);
  assert.deepEqual(await prefs(), []);
});

test('legacy reminder retries a rolled back save and refuses an uncertain commit', { timeout: 30000 }, async t => {
  const f = await fixture(t, (_dir, store) => writeModel(store, t.mock), { databaseAuth: true });
  const threads = f.fleet.web.threads;
  const { note } = threads;
  const staged = [];
  let fault = 'save';
  t.mock.method(threads, 'note', async (account, thread, db) => {
    staged.push((await db.query('SELECT code FROM private_reminders WHERE chat=$1', [account])).rowCount);
    if (fault === 'save') throw Error('Injected history failure after reminder staging');
    const query = db.query;
    db.query = async function (sql, ...args) {
      if (sql !== 'COMMIT') return query.call(this, sql, ...args);
      db.query = query;
      await query.call(this, sql, ...args);
      throw Error('Injected loss of the commit response');
    };
    await note(account, thread, db);
  });
  const body = { question, requestId: randomUUID() };
  const send = () => f.http('/api/chat', { body });
  const count = async () => (await f.pool.query('SELECT code FROM private_reminders')).rowCount;
  assert.equal((await send()).status, 502);
  assert.equal(await count(), 0);
  fault = 'commit';
  assert.equal((await send()).status, 502);
  assert.equal(await count(), 1);
  assert.equal((await send()).status, 409);
  assert.equal(await count(), 1);
  assert.deepEqual(staged, [1, 1]);
});

test('durable reschedule and cancel preserve exact reminder state until completion', { timeout: 30000 }, async t => {
  let savingSignal;
  const f = await fixture(t, (_dir, store) => {
    writeModel(store, t.mock);
    const { answer } = store;
    store.answer = (...args) => {
      if (args[4].purpose === 'audit') savingSignal = args[4].signal;
      return answer(...args);
    };
  }, { databaseAuth: true });
  const send = body => collect(f.http('/api/chat', { ndjson: true, body }));
  const seed = submit(question);
  assert.equal((await send(seed)).at(-1).type, 'done');
  const { request } = await snapshot(f, pathFor(seed.requestId));
  const reminders = async () => (await f.pool.query('SELECT code,state,due::float8 AS due,version FROM private_reminders')).rows;
  const [original] = await reminders();
  const { requests } = f.fleet.web.threads;
  const { completeSaved } = requests;
  const readContext = async () => (await f.pool.query('SELECT context FROM reminder_follow_up')).rows;
  const savedContext = await readContext();
  const reschedule = submit('把刚才那条提醒改到下午2点', { threadId: request.threadId });
  t.mock.method(requests, 'completeSaved', async (...args) => {
    if (args[1] === reschedule.requestId) throw Error('Injected failure after reschedule');
    return completeSaved(...args);
  });
  assert.equal((await send(reschedule)).at(-1).status, 'failed');
  assert.deepEqual(await reminders(), [original]);
  assert.deepEqual(await readContext(), savedContext);
  requests.completeSaved.mock.restore();
  const retry = id => collect(f.http(pathFor(id) + '/retry', { method: 'POST', ndjson: true }));
  assert.match((await retry(reschedule.requestId)).at(-1).answer, /12:00 改到 .*14:00/u);
  const changed = { ...original, due: Date.parse('2099-05-01T14:00:00+08:00'), version: original.version + 1 };
  assert.deepEqual(await reminders(), [changed]);
  assert.deepEqual((await readContext()).map(row => JSON.parse(row.context)), [{ code: changed.code, version: changed.version }]);
  const stale = submit('把刚才那条提醒改到下午3点', { threadId: request.threadId });
  const proposal = { code: changed.code, original: new Date(changed.due).toISOString(), dueAt, version: original.version };
  const newerContext = [{ context: JSON.stringify({ proposal }) }];
  const { guardSave } = requests;
  t.mock.method(requests, 'guardSave', async (...args) => {
    if (args[1] === stale.requestId) await f.pool.query('UPDATE reminder_follow_up SET context=$1', [newerContext[0].context]);
    return guardSave(...args);
  });
  assert.match((await send(stale)).at(-1).message, /上下文已变化/u);
  requests.guardSave.mock.restore();
  assert.match((await send(submit('确认', { threadId: request.threadId }))).at(-1).answer, /状态或时间已变化/u);
  assert.deepEqual(await reminders(), [changed]);
  assert.deepEqual(await readContext(), newerContext);
  const cancel = submit(`取消提醒 ${original.code}`, { threadId: request.threadId });
  const saving = Promise.withResolvers();
  t.mock.method(requests, 'completeSaved', async (...args) => {
    if (args[1] === cancel.requestId) {
      const aborted = once(savingSignal, 'abort', { signal: t.signal });
      saving.resolve();
      await aborted;
    }
    return completeSaved(...args);
  });
  const pending = send(cancel);
  await Promise.race([saving.promise, pending.then(() => assert.fail('Cancellation never reached save'))]);
  const stopped = await f.http(pathFor(cancel.requestId) + '/stop', { method: 'POST' });
  assert.equal((await stopped.json()).request.status, 'cancelled');
  assert.equal((await pending).at(-1).status, 'cancelled');
  assert.deepEqual(await reminders(), [changed]);
  assert.deepEqual(await readContext(), newerContext);
  requests.completeSaved.mock.restore();
  assert.match((await retry(cancel.requestId)).at(-1).answer, /已取消提醒/u);
  assert.deepEqual(await reminders(), [{ ...changed, state: 'cancelled', version: changed.version + 1 }]);
  assert.deepEqual(await readContext(), []);
  const { rows } = await f.pool.query(`SELECT key FROM handled WHERE key LIKE '["web-atomic-completion",%'`);
  assert.deepEqual(rows.map(({ key }) => JSON.parse(key)[2]), [stale.requestId]);
});

test('durable retries bind reminder arguments, confirmed time and linked target version', { timeout: 30000 }, async t => {
  const initial = { text, dueAt };
  let proposed = initial, fail = true;
  const f = await fixture(t, (_dir, store) => writeModel(store, t.mock, undefined, () => proposed), { databaseAuth: true });
  const send = body => collect(f.http('/api/chat', { ndjson: true, body })).then(events => events.at(-1));
  const retry = id => collect(f.http(pathFor(id) + '/retry', { method: 'POST', ndjson: true })).then(events => events.at(-1));
  const seed = submit(question);
  const { requests } = f.fleet.web.threads;
  const { completeSaved } = requests;
  t.mock.method(requests, 'completeSaved', (...args) => {
    if (fail) throw Error('Injected rollback');
    return completeSaved(...args);
  });
  const read = async () => (await f.pool.query('SELECT code,due::float8 AS due,version FROM private_reminders')).rows;
  assert.equal((await send(seed)).status, 'failed');
  const { rows: [marker] } = await f.pool.query('SELECT key FROM handled WHERE starts_with(key,$1)', ['["web-atomic-completion",']);
  assert.match(JSON.parse(marker.key)[3], /^[0-9a-f]{64}$/u);
  fail = false;
  proposed = { text, dueAt: '2099-05-01T15:00:00+08:00' };
  assert.match((await retry(seed.requestId)).message, /与上次不同/u);
  assert.deepEqual(await read(), []);
  proposed = initial;
  assert.equal((await retry(seed.requestId)).type, 'done');
  const [{ code, due, version }] = await read();
  const { request } = await snapshot(f, pathFor(seed.requestId));
  const { thread } = await (await f.http('/api/chat/threads', { body: {} })).json();
  const inOtherThread = question => submit(question, { threadId: thread.id });
  assert.match((await send(inOtherThread('改到下午2点'))).answer, /请回复/u);
  const confirmed = inOtherThread('确认');
  fail = true;
  assert.equal((await send(confirmed)).status, 'failed');
  fail = false;
  assert.match((await send(inOtherThread('改到下午3点'))).answer, /请回复/u);
  assert.match((await retry(confirmed.requestId)).message, /与上次不同/u);
  assert.deepEqual(await read(), [{ code, due, version }]);
  assert.match((await send(inOtherThread('改到下午2点'))).answer, /请回复/u);
  assert.match((await retry(confirmed.requestId)).answer, /已把/u);
  const latest = [{ code, due: Date.parse('2099-05-01T14:00:00+08:00'), version: version + 1 }];
  assert.deepEqual(await read(), latest);
  const stale = await send(submit('把刚才那条提醒改到下午4点', { threadId: request.threadId }));
  assert.match(stale.answer, /状态或时间已变化/u);
  assert.deepEqual(await read(), latest);
});

test('durable preference retry checks both the original profile and the referenced turn', { timeout: 30000 }, async t => {
  const f = await fixture(t, (_dir, store) => {
    writeModel(store, t.mock);
    const { answer } = store;
    store.answer = (settings, input, history, rules, options) => {
      if (options.purpose !== 'preference') return answer(settings, input, history, rules, options);
      const [origin] = JSON.parse(input).本人最近发言;
      return JSON.stringify({ op: 'set', topic: '饮品', value: origin.slice(-2) });
    };
  }, { databaseAuth: true });
  const send = body => collect(f.http('/api/chat', { ndjson: true, body })).then(events => events.at(-1));
  const seed = submit('记住我的饮品：绿茶');
  assert.equal((await send(seed)).type, 'done');
  const { request } = await snapshot(f, pathFor(seed.requestId));
  const { rows: [{ account_id: owner }] } = await f.pool.query('SELECT account_id FROM web_requests WHERE id=$1', [seed.requestId]);
  const window = JSON.stringify(conversationId(webConversation(owner, request.threadId)));
  const addTurn = question => f.pool.query("INSERT INTO conversation_turns(window_key,question,reply) VALUES ($1,$2,'收到')", [window, question]);
  await addTurn('这次喝热茶');
  const body = submit('以后都这样', { threadId: request.threadId });
  const { requests } = f.fleet.web.threads;
  const { completeSaved } = requests;
  t.mock.method(requests, 'completeSaved', (...args) => {
    if (args[1] === body.requestId) throw Error('Injected preference rollback');
    return completeSaved(...args);
  });
  assert.equal((await send(body)).status, 'failed');
  requests.completeSaved.mock.restore();
  const values = async () => (await f.pool.query('SELECT value FROM preferences')).rows;
  const retry = async () => (await collect(f.http(pathFor(body.requestId) + '/retry', { method: 'POST', ndjson: true }))).at(-1);
  assert.deepEqual(await values(), [{ value: '绿茶' }]);
  assert.equal((await send(submit('记住我的饮品：清茶', { threadId: request.threadId }))).type, 'done');
  assert.match((await retry()).message, /与上次不同/u);
  assert.deepEqual(await values(), [{ value: '清茶' }]);
  await f.pool.query('UPDATE preferences SET value=$1,source=$2', ['绿茶', seed.requestId]);
  await addTurn('这次喝咖啡');
  assert.match((await retry()).message, /与上次不同/u);
  assert.deepEqual(await values(), [{ value: '绿茶' }]);
  assert.equal((await send(submit(body.question, { threadId: request.threadId }))).type, 'done');
  assert.deepEqual(await values(), [{ value: '咖啡' }]);
});
