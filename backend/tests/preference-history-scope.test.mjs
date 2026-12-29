import { withDeliveryReview } from './review-packets.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { installTracing, openTraceStore, traceScope } from '../agent-trace.mjs';
import { conversationId, conversationMemory } from '../conversation.mjs';
import { replyRuntime } from '../reply.mjs';
import { assertDurableWebAccess } from '../web-intent-context.mjs';
import { lockWebAccount } from '../web-requests.mjs';
import { legacyThread, webConversation } from '../web-threads.mjs';
import { applicationPool } from './application-postgres.mjs';

test('an ordinary durable preference can refer to ordinary history while excluding travel drafts and linked turns', async t => {
  const pool = await applicationPool(t);
  const account = randomUUID();
  const draft = randomUUID();
  const linked = randomUUID();
  const conversation = webConversation(account, legacyThread);
  const window = JSON.stringify(conversationId(conversation));
  const ordinary = '这次我选高铁。';
  const stale = ['这次差旅草稿选头等舱。', '差旅补充凭证含住宿发票。'];
  await pool.query("INSERT INTO web_threads(account_id,id,updated_at) VALUES ($1,$2,'now')", [account, legacyThread]);
  await pool.query(`INSERT INTO web_requests(account_id,id,thread_id,question,mode,status,created_at,updated_at,travel_request_id)
    VALUES ($1,$3,$2,$5,'travel_draft','completed','now','now',NULL),($1,$4,$2,$6,NULL,'completed','now','now',$3)`,
  [account, legacyThread, draft, linked, ...stale]);
  await pool.query(`INSERT INTO conversation_turns(window_key,question,reply,web_request_id)
    VALUES ($1,$2,'收到。',NULL),($1,$3,'草稿已生成。',$4),($1,$5,'凭证已记录。',$6)`, [window, ordinary, stale[0], draft, stale[1], linked]);

  const memory = conversationMemory(pool);
  const scope = { accountId: account, threadId: legacyThread };
  assert.deepEqual(await memory.ownRecent(window, ''), stale.toReversed());
  assert.deepEqual(await memory.ownRecent(window, '', null, scope), [ordinary]);
  const history = await memory.history(window, '交通', account, [], null, scope);
  assert.deepEqual(history.filter(message => message.role === 'user').map(message => message.content), [ordinary]);

  const runtime = replyRuntime(pool);
  t.after(() => runtime.close());
  const recent = [];
  let value = '头等舱';
  const generate = (input, _current, _history, _rules, options) => {
    assert.equal(options.purpose, 'preference');
    recent.push(JSON.parse(input).本人最近发言);
    return JSON.stringify({ op: 'set', topic: '出行方式', value });
  };
  const handler = runtime.handler({ reply: { mode: 'model' }, web: { friends: [account] } }, withDeliveryReview(generate));
  const submitted = () => handler({ ...conversation, sender: account, id: randomUUID(), text: '以后都这样', webReserved: true,
    turn: { memory: {}, completeSaved: assert.fail }, knowledgeHandoff: { assertAccess() {} } }, text => sent.push(text));
  const sent = [];
  await submitted();
  assert.match(sent[0], /请说清要记住/u);
  assert.deepEqual(await memory.profiles.list(window, account), []);
  value = '高铁';
  await submitted();
  assert.equal(sent[1], '已记住你在这个窗口的出行方式：高铁。');
  assert.deepEqual(recent, [[ordinary], [ordinary]]);
  assert.deepEqual(await memory.profiles.list(window, account), [{ topic: '出行方式', value: '高铁' }]);
});

async function preferenceTurn(t, { answer = assert.fail, beforeReview } = {}) {
  const pool = await applicationPool(t);
  const account = randomUUID(), id = randomUUID();
  await pool.query("INSERT INTO console_accounts(id,email,password_hash) VALUES ($1,'reader@example.test','unused')", [account]);
  const runtime = replyRuntime(pool);
  t.after(() => runtime.close());
  const { request } = await runtime.threads.requests.admit(account, { requestId: id, question: '出行偏好' });
  const conversation = webConversation(account, request.threadId);
  const window = JSON.stringify(conversationId(conversation));
  const memory = conversationMemory(pool);
  const profile = { topic: '出行方式', value: '高铁' };
  await memory.applyPreference(window, account, '', 'seed', { op: 'set', ...profile });
  await memory.remember(window, '长期出行方式', '已保存。', account, [profile]);
  await memory.remember(window, '普通问答', '你好。');
  const store = openTraceStore(pool);
  t.after(await installTracing(() => store));
  const trace = await store.begin('web', 'web', traceScope(window), true);
  const body = await store.write(trace, 'reply', 'ready', {}, '原有诊断正文')();
  await store.end(trace.id);
  const controller = new AbortController();
  const scope = { accountId: account, threadId: request.threadId, requestId: id, attempt: request.attempt, credentialVersion: 0 };
  const turn = { memory: { id }, signal: controller.signal,
    completeSaved: (row, db, answer) => runtime.threads.requests.completeSaved(account, id, request.threadId, row, db, answer),
    authority: { assertAccess: (db, status = 'running') => assertDurableWebAccess(pool, scope, db, status) } };
  const handle = runtime.handler({ reply: { mode: 'model' }, web: { friends: [account] } }, withDeliveryReview(answer, beforeReview), undefined, 'web');
  const sent = [];
  return { pool, account, id, window, sent, controller, reminders: runtime.reminders,
    ask: text => handle({ ...conversation, id, text, sender: account, turn, webReserved: true }, message => sent.push(message)),
    attemptChanged: () => pool.query('UPDATE web_requests SET attempt=attempt+1 WHERE account_id=$1 AND id=$2', [account, id]),
    prefs: () => memory.profiles.list(window, account),
    history: () => memory.transcript(window),
    async bodyState() { return (await pool.query('SELECT body_status FROM event WHERE id=$1', [body])).rows[0].body_status; },
  };
}

async function waitingForLock(pool, classId, objectId = null) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const { rowCount } = await pool.query(`SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted
      AND database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND classid=$1::oid
      AND ($2::oid IS NULL OR objid=$2::oid)`, [classId, objectId]);
    if (rowCount) return;
    await delay(20);
  }
  assert.fail('the durable write did not reach the expected lock');
}

test('a stale attempt after preference classification cannot forget a profile or clear trace bodies', async t => {
  const f = await preferenceTurn(t, { async answer(input, _config, _history, _rules, { purpose }) {
    assert.equal(purpose, 'preference');
    assert.equal(JSON.parse(input).当前档案[0].topic, '出行方式');
    await f.attemptChanged();
    return JSON.stringify({ op: 'forget', topic: '出行方式' });
  } });
  await assert.rejects(f.ask('请忘记我的出行相关偏好'), { status: 409 });
  assert.deepEqual(await f.prefs(), [{ topic: '出行方式', value: '高铁' }]);
  assert.equal((await f.history()).length, 2);
  assert.equal(await f.bodyState(), 'stored');
  assert.deepEqual(f.sent, []);
});

test('preference set rechecks credentials after waiting for the account lock', { timeout: 15000 }, async t => {
  const reviewing = Promise.withResolvers(), resume = Promise.withResolvers();
  const f = await preferenceTurn(t, { async beforeReview() { reviewing.resolve(); await resume.promise; } });
  const pending = f.ask('记住我的出行方式：飞机');
  await Promise.race([reviewing.promise, pending.then(() => assert.fail('the preference did not wait for audit'))]);
  const db = await f.pool.connect();
  try {
    await db.query('BEGIN');
    await lockWebAccount(db, f.account);
    resume.resolve();
    await waitingForLock(f.pool, 4411081);
    await f.pool.query('UPDATE console_accounts SET credential_version=credential_version+1 WHERE id=$1', [f.account]);
  } finally {
    resume.resolve();
    try { await db.query('ROLLBACK'); } finally { db.release(); }
  }
  await assert.rejects(pending, { status: 401 });
  assert.deepEqual(await f.prefs(), [{ topic: '出行方式', value: '高铁' }]);
  assert.deepEqual(f.sent, []);
});

test('cancellation while clearing waits on the trace lock preserves both the profile and its trace', { timeout: 15000 }, async t => {
  const f = await preferenceTurn(t);
  const db = await f.pool.connect();
  let pending;
  try {
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(4411083)');
    pending = f.ask('忘记我的所有偏好');
    await Promise.race([waitingForLock(f.pool, 0, 4411083), pending.then(() => assert.fail('the clear did not wait for the trace lock'))]);
    f.controller.abort();
  } finally {
    try { await db.query('ROLLBACK'); } finally { db.release(); }
  }
  await assert.rejects(pending, { name: 'AbortError' });
  assert.deepEqual(await f.prefs(), [{ topic: '出行方式', value: '高铁' }]);
  assert.equal(await f.bodyState(), 'stored');
  assert.deepEqual(f.sent, []);
});

test('authorized clear removes profile history and trace bodies while preserving ordinary history', async t => {
  const f = await preferenceTurn(t);
  await f.ask('忘记我的所有偏好');
  assert.deepEqual(await f.prefs(), []);
  assert.deepEqual(await f.history(), [{ question: '普通问答', reply: '你好。' }]);
  assert.equal(await f.bodyState(), 'cleared');
  assert.deepEqual(f.sent, ['已清除你在这个窗口的全部已保存偏好。']);
});

test('a superseded turn leaves its reminder follow-up context available', async t => {
  const f = await preferenceTurn(t, { async answer() { await f.attemptChanged(); throw Error('model unavailable'); } });
  await f.reminders.saveContext(f.window, 'web', JSON.stringify({ code: 'synthetic-follow-up' }));
  await assert.rejects(f.ask('你好。'), { status: 409 });
  assert.equal((await f.pool.query('SELECT 1 FROM reminder_follow_up WHERE window_key=$1', [f.window])).rowCount, 1);
  assert.deepEqual(f.sent, []);
});
