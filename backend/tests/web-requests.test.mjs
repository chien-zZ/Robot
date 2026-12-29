import { applicationPool } from './application-postgres.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { installTracing, openTraceStore, traceScope } from '../agent-trace.mjs';
import { conversationId, conversationMemory } from '../conversation.mjs';
import { replyRuntime } from '../reply.mjs';
import { withTransaction } from '../storage-query.mjs';
import { messageTitle } from '../web-requests.mjs';
import { webConversation, webThreads } from '../web-threads.mjs';

async function fixture(t) {
  const db = await applicationPool(t);
  const open = () => ({ db, memory: conversationMemory(db), threads: webThreads(db) });
  return { open, ...open() };
}

async function count(db, table) {
  return (await db.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;
}

const input = (extra = {}) => ({ requestId: randomUUID(), question: '出差住宿可以报销多少？', mode: 'model', ...extra });
const status = code => error => error.status === code;
const windowFor = (account, thread = 'legacy') => JSON.stringify(conversationId(webConversation(account, thread)));
const historyEntry = index => ({ kind: 'history', index });
const requestEntry = id => ({ kind: 'request', id });

test('first admission is durable, idempotent and isolated from approved model memory', async t => {
  const f = await fixture(t), data = input();
  const { requests } = f.threads;
  assert.deepEqual(await f.threads.list('alice'), []);
  await assert.rejects(async () => requests.admit('alice', input({ question: '  ' })), status(422));
  assert.deepEqual(await f.threads.list('alice'), []);
  const result = await requests.admit('alice', data);
  assert.equal(result.accepted, true);
  assert.equal(result.request.status, 'running');
  assert.equal(await requests.title('alice', result.request.threadId), data.question);
  assert.equal((await f.threads.list('alice')).length, 1);
  assert.equal(await count(f.db, 'conversation_turns'), 0);
  assert.equal((await requests.admit('alice', data)).accepted, false);
  await assert.rejects(async () => requests.admit('alice', { ...data, question: 'different' }), status(409));
  const reopened = f.open();
  assert.deepEqual(await reopened.threads.requests.get('alice', data.requestId), result.request);
  assert.equal((await reopened.threads.requests.admit('alice', data)).accepted, false);
  assert.equal((await reopened.threads.requests.history('alice', result.request.threadId)).length, 1);
});

test('durable repair is single-use under concurrency and stays claimed after reopen and manual retry', async t => {
  const f = await fixture(t);
  const { requests } = f.threads;
  const { request } = await requests.admit('alice', input());
  const { id, attempt } = request;
  const reserve = () => requests.claimRepair('alice', id, attempt, async () => {});
  const denied = new Error('revoked');
  await assert.rejects(requests.claimRepair('alice', id, attempt, async () => { throw denied; }), denied);
  const claims = await Promise.all([reserve(), reserve()]);
  assert.equal(claims.filter(Boolean).length, 1);
  await requests.finish('alice', id, 'failed');
  const reopened = f.open().threads.requests;
  await reopened.start('alice', id, attempt);
  await assert.rejects(reserve(), status(409));
  assert.equal(await reopened.claimRepair('alice', id, attempt + 1, async () => {}), false);
  await reopened.finish('alice', id, 'completed');
  assert.equal(await count(f.db, 'handled'), 0);
});

test('transaction failure rolls back question, title and new thread together', async t => {
  const db = await applicationPool(t);
  const runtime = replyRuntime(db);
  t.after(() => runtime.close());
  await db.query('ALTER TABLE web_requests ADD CHECK (false) NOT VALID');
  await assert.rejects(runtime.threads.requests.admit('alice', input()), { code: '23514' });
  for (const table of ['handled', 'web_threads', 'web_requests']) assert.equal(await count(db, table), 0);
});

test('ownership, active-thread exclusion and immutable terminal states', async t => {
  const { threads } = await fixture(t), data = input();
  const { requests } = threads;
  const { request } = await requests.admit('alice', data);
  await assert.rejects(async () => requests.get('bob', data.requestId), status(404));
  await assert.rejects(async () => requests.finish('bob', data.requestId, 'completed'), status(404));
  await assert.rejects(async () => requests.history('bob', request.threadId), status(404));
  await assert.rejects(async () => requests.title('bob', request.threadId), status(404));
  await assert.rejects(async () => requests.admit('bob', input({ threadId: request.threadId })), status(404));
  await assert.rejects(async () => requests.admit('alice', input({ threadId: request.threadId })), status(409));
  const own = await requests.admit('bob', data);
  assert.notEqual(own.request.threadId, request.threadId);
  await assert.rejects(async () => requests.finish('alice', data.requestId, 'unknown'), status(422));
  assert.equal((await requests.finish('alice', data.requestId, 'completed')).status, 'completed');
  assert.deepEqual(await requests.finish('alice', data.requestId, 'completed'), await requests.get('alice', data.requestId));
  await assert.rejects(async () => requests.finish('alice', data.requestId, 'failed'), status(409));
  assert.equal((await requests.admit('alice', data)).accepted, false);
  const next = await requests.admit('alice', input({ threadId: request.threadId, question: '完全不同的问题' }));
  assert.equal(await requests.title('alice', next.request.threadId), data.question);
  assert.equal((await requests.history('alice', request.threadId)).length, 2);
});

test('restart recovery is explicit and account scoped; all terminal outcomes survive reopen', async t => {
  const f = await fixture(t), alice = input(), bob = input();
  await f.threads.requests.admit('alice', alice);
  await f.threads.requests.admit('bob', bob);
  const { threads } = f.open();
  assert.equal((await threads.requests.get('alice', alice.requestId)).status, 'running');
  assert.equal(await threads.requests.interruptRunning('alice'), 1);
  assert.equal(await threads.requests.interruptRunning('alice'), 0);
  assert.equal((await threads.requests.get('bob', bob.requestId)).status, 'running');
  for (const state of ['failed', 'cancelled']) {
    const data = input();
    await threads.requests.admit('alice', data);
    await threads.requests.finish('alice', data.requestId, state);
  }
  const reopened = f.open();
  assert.equal((await reopened.threads.requests.get('alice', alice.requestId)).status, 'interrupted');
  const states = (await reopened.db.query("SELECT status FROM web_requests WHERE account_id='alice'")).rows;
  assert.deepEqual(states.map(row => row.status).sort(), ['cancelled', 'failed', 'interrupted']);
});

test('repeatable initialization preserves legacy metadata, history and existing thread API', async t => {
  const { db, threads } = await fixture(t);
  const window = JSON.stringify(conversationId(webConversation('alice', 'legacy')));
  await conversationMemory(db).remember(window, '旧标题', '已审核回答');
  const old = await threads.create('alice');
  const before = await threads.list('alice');
  const again = webThreads(db);
  assert.deepEqual(await again.list('alice'), before);
  assert.equal(await again.resolve('alice', old.id), old.id);
  assert.equal(await again.resolve('alice', 'legacy'), 'legacy');
  const legacy = await again.requests.admit('alice', input({ threadId: 'legacy' }));
  assert.equal(legacy.request.threadId, 'legacy');
  assert.equal(await again.requests.title('alice', 'legacy'), '旧标题');
  assert.equal((await db.query('SELECT reply FROM conversation_turns WHERE window_key=$1', [window])).rows[0].reply, '已审核回答');
  assert.deepEqual((await again.list('alice')).map(item => item.id).sort(), before.map(item => item.id).sort());
  assert.equal(await again.requests.title('alice', old.id), null);
});

test('first admissions use the original question for both demo examples and arbitrary topics', async t => {
  const { threads: { requests } } = await fixture(t);
  for (const question of [
    '出差住宿报销标准是什么？',
    '帮我设一个明天上午九点的提醒，提交周报',
    '电子客票报销需要哪些材料？',
    'How do I prune this bonsai?',
  ]) {
    const { request } = await requests.admit('alice', input({ question }));
    assert.equal(await requests.title('alice', request.threadId), question);
  }
});

test('later admissions preserve previously stored titles', async t => {
  const { db, threads: { requests } } = await fixture(t);
  const { request } = await requests.admit('alice', input());
  const { threadId } = request;
  const previousTitle = '出差住宿报销标准';
  await db.query('UPDATE web_threads SET title=$1 WHERE account_id=$2 AND id=$3', [previousTitle, 'alice', threadId]);
  await requests.finish('alice', request.id, 'completed');
  await requests.admit('alice', input({ threadId, question: '现在聊盆景。' }));
  assert.equal(await requests.title('alice', threadId), previousTitle);
});

test('local titles collapse whitespace and end on a Unicode code point', () => {
  assert.equal(messageTitle('　When\n should I\t water my bonsai? '), 'When should I water my bonsai?');
  assert.equal(messageTitle('园'.repeat(59) + '🌱余'), '园'.repeat(59) + '🌱');
});


test('mixed history keeps original admission order through retry, revision, and reopen', async t => {
  const f = await fixture(t);
  const { memory, threads: { requests } } = f;
  const window = windowFor('alice');
  const first = await memory.remember(window, '旧首问', '旧首答');
  const data = input({ threadId: 'legacy' });
  await requests.admit('alice', data);
  await requests.finish('alice', data.requestId, 'failed');
  await memory.remember(window, '修订问题', '修订答案', '', [], { replaced: first });
  await requests.start('alice', data.requestId, (await requests.get('alice', data.requestId)).attempt);
  await memory.remember(window, data.question, '已审核答案', '', [], {
    requestId: data.requestId,
    saved: (turn, db) => requests.completeSaved('alice', data.requestId, 'legacy', turn, db),
  });
  const reopened = f.open();
  const result = await reopened.threads.requests.transcript('alice', 'legacy');
  assert.deepEqual(result.order, [requestEntry(data.requestId), historyEntry(0)]);
  assert.deepEqual(result.history, [{ question: '修订问题', reply: '修订答案' }]);
  assert.equal(result.requests[0].answer, '已审核答案');
  assert.deepEqual((await reopened.memory.transcript(window)).map(turn => turn.reply), ['修订答案', '已审核答案']);
  for (let index = 0; index < 256; index++) await reopened.memory.remember(window, '后续问题', '后续答案');
  const pruned = await reopened.threads.requests.transcript('alice', 'legacy');
  assert.equal(pruned.history.length, 256);
  assert.equal(pruned.requests[0].answer, null);
  assert.equal(pruned.order.length, 257);
  assert.deepEqual(pruned.order.slice(0, 2), [requestEntry(data.requestId), historyEntry(0)]);
});

test('concurrent admissions have one winner per thread and do not share claims across accounts', async t => {
  const { threads, open } = await fixture(t);
  const { id } = await threads.create('alice');
  const inputs = [input({ threadId: id }), input({ threadId: id })];
  const results = await Promise.allSettled(inputs.map(data => open().threads.requests.admit('alice', data)));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.find(result => result.status === 'rejected').reason.status, 409);
  assert.equal((await threads.requests.history('alice', id)).length, 1);
  const { requestId } = inputs[0];
  const other = await threads.requests.admit('bob', input({ requestId }));
  assert.equal(other.request.id, requestId);
  await assert.rejects(threads.requests.history('bob', id), status(404));
});

test('an interrupted attempt cannot save an answer or complete its retry', async t => {
  const { db, threads } = await fixture(t);
  const { requests } = threads;
  const { request: old } = await requests.admit('alice', input());
  assert.equal(await requests.interruptRunning('alice'), 1);
  const { request: retry } = await requests.start('alice', old.id, old.attempt, () => {}, () => {});
  assert.equal(retry.attempt, old.attempt + 1);
  await assert.rejects(withTransaction(db, tx => requests.guardSave('alice', old.id, old.attempt, tx)), status(409));
  const stale = await requests.finish('alice', old.id, 'completed', { attempt: old.attempt, answer: 'stale' });
  assert.equal(stale.status, 'running');
  const done = await requests.finish('alice', old.id, 'completed', { attempt: retry.attempt, answer: 'current' });
  assert.equal((await requests.outcome('alice', done)).answer, 'current');
});

test('legacy pin persists without filling null recency or changing the legacy list', async t => {
  const f = await fixture(t);
  for (const account of ['alice', 'bob']) await f.memory.remember(windowFor(account), '旧问题', '答案');
  await f.threads.create('alice');
  const before = await f.threads.list('alice');
  await f.threads.requests.pin('alice', 'legacy', true);
  const { threads } = f.open();
  const [pinned] = await threads.list('alice', { durable: true });
  assert.deepEqual({ id: pinned.id, updatedAt: pinned.updatedAt, pinned: pinned.pinned }, { id: 'legacy', updatedAt: null, pinned: true });
  assert.equal((await threads.describe('bob', 'legacy')).pinned, false);
  assert.deepEqual(await threads.list('alice'), before);
  assert.equal((await threads.requests.pin('alice', 'legacy', false)).updatedAt, null);
  assert.equal((await threads.list('alice', { durable: true }))[1].pinned, false);
  await threads.requests.pin('alice', 'legacy', true);
  await threads.note('alice', 'legacy');
  const active = await threads.describe('alice', 'legacy');
  assert.ok(active.updatedAt);
  assert.equal(active.pinned, true);
  assert.equal((await threads.requests.pin('alice', 'legacy', false)).updatedAt, active.updatedAt);
});

test('confirmed deletion clears only the selected thread scope and keeps account reminders', async t => {
  const f = await fixture(t);
  const runtime = replyRuntime(f.db);
  const traces = openTraceStore(f.db);
  const uninstall = await installTracing(() => traces);
  t.after(async () => { uninstall(); await runtime.close(); });
  const { requests } = runtime.threads;
  const account = 'alice', { id } = await runtime.threads.create(account);
  const window = windowFor(account, id), sibling = windowFor(account);
  const data = input({ threadId: id });
  await requests.admit(account, data);
  await requests.finish(account, data.requestId, 'completed');
  const captured = [];
  for (const scope of [window, sibling, windowFor('bob', id)]) {
    await f.memory.remember(scope, '私有问答', '已审核答案');
    await runtime.reminders.saveContext(scope, 'web-chat', '{"pending":true}');
    const trace = await traces.begin('web', 'web', traceScope(scope), true);
    await traces.knowledge(trace.id);
    captured.push({ trace, event: await traces.write(trace, 'test', 'ok', {}, '诊断正文')() });
  }
  const event = { ...webConversation(account, id), sender: account };
  const session = runtime.reminders.session(event, 'web-chat');
  await session.run('create_reminder', { text: '账号提醒', dueAt: new Date(Date.now() + 3600000).toISOString() });
  const code = await session.commit();
  assert.ok(code);
  await assert.rejects(requests.remove('bob', id, true), status(404));
  await assert.rejects(requests.remove(account, id, false), status(422));
  const body = async id => (await f.db.query('SELECT content FROM body WHERE id=$1', [id])).rows[0];
  const [deletedTrace, ...otherTraces] = captured;
  assert.ok(await body(deletedTrace.event));
  await f.db.query('ALTER TABLE trace ADD CONSTRAINT synthetic_failure CHECK (revoked=false) NOT VALID');
  await assert.rejects(requests.remove(account, id, true), status(503));
  await f.db.query('ALTER TABLE trace DROP CONSTRAINT synthetic_failure');
  assert.ok(await body(deletedTrace.event));
  assert.equal((await requests.get(account, data.requestId)).status, 'completed');
  assert.deepEqual(await requests.remove(account, id, true), { threadId: id });
  await assert.rejects(f.open().threads.requests.admit(account, data), status(409));
  assert.equal(await body(deletedTrace.event), undefined);
  const late = await traces.write(deletedTrace.trace, 'knowledge.late', 'ok', {}, '迟到的正文')();
  assert.equal(await body(late), undefined);
  assert.equal((await f.db.query('SELECT body_status FROM event WHERE id=$1', [late])).rows[0].body_status, 'cleared');
  for (const item of otherTraces) assert.ok(await body(item.event));
  const { rows: contexts } = await f.db.query('SELECT window_key FROM reminder_follow_up ORDER BY window_key');
  assert.deepEqual(contexts.map(row => row.window_key), [sibling, windowFor('bob', id)].sort());
  assert.deepEqual(await f.memory.transcript(window), []);
  assert.equal((await f.db.query('SELECT state FROM private_reminders WHERE code=$1', [code])).rows[0].state, 'pending');
});
