import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { installTracing, openTraceStore, traceScope } from '../agent-trace.mjs';
import { conversationId, conversationMemory } from '../conversation.mjs';
import { replyRuntime } from '../reply.mjs';
import { topicTitle } from '../web-requests.mjs';
import { webConversation, webThreads } from '../web-threads.mjs';

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'web-admission-'));
  const filename = join(directory, 'messages.sqlite3');
  let db;
  const closers = [];
  t.after(async () => {
    for (const close of closers) await close();
    db?.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const open = () => {
    db?.close();
    db = new DatabaseSync(filename);
    const memory = conversationMemory(db);
    return { db, memory, threads: webThreads(db) };
  };
  return { directory, filename, open, closers, ...open() };
}

const input = (extra = {}) => ({ requestId: randomUUID(), question: '出差住宿可以报销多少？', mode: 'model', ...extra });
const status = code => error => error.status === code;
const windowFor = (account, thread = 'legacy') => JSON.stringify(conversationId(webConversation(account, thread)));
const historyEntry = index => ({ kind: 'history', index });
const requestEntry = id => ({ kind: 'request', id });

test('first admission is durable, idempotent and isolated from approved model memory', t => {
  const f = fixture(t), data = input();
  const { requests } = f.threads;
  assert.deepEqual(f.threads.list('alice'), []);
  assert.throws(() => requests.admit('alice', input({ question: '  ' })), status(422));
  assert.deepEqual(f.threads.list('alice'), []);
  const result = requests.admit('alice', data);
  assert.equal(result.accepted, true);
  assert.equal(result.request.status, 'running');
  assert.equal(requests.title('alice', result.request.threadId), '出差住宿报销标准');
  assert.equal(f.threads.list('alice').length, 1);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM conversation_turns').get().n, 0);
  assert.equal(requests.admit('alice', data).accepted, false);
  assert.throws(() => requests.admit('alice', { ...data, question: 'different' }), status(409));
  const reopened = f.open();
  assert.deepEqual(reopened.threads.requests.get('alice', data.requestId), result.request);
  assert.equal(reopened.threads.requests.admit('alice', data).accepted, false);
  assert.equal(reopened.threads.requests.history('alice', result.request.threadId).length, 1);
});

test('transaction failure rolls back question, title and new thread together', t => {
  const { db, filename, closers } = fixture(t);
  const runtime = replyRuntime(filename);
  closers.push(() => runtime.close());
  const { threads } = runtime;
  db.exec(`CREATE TRIGGER reject_admission BEFORE INSERT ON web_history_order
    BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END;`);
  assert.throws(() => threads.requests.admit('alice', input()), /synthetic write failure/u);
  for (const table of ['handled', 'web_threads', 'web_thread_topics', 'web_requests', 'web_history_order']) {
    assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
  }
});

test('ownership, active-thread exclusion and immutable terminal states', t => {
  const { threads } = fixture(t), data = input();
  const { requests } = threads;
  const { request } = requests.admit('alice', data);
  assert.throws(() => requests.get('bob', data.requestId), status(404));
  assert.throws(() => requests.finish('bob', data.requestId, 'completed'), status(404));
  assert.throws(() => requests.history('bob', request.threadId), status(404));
  assert.throws(() => requests.title('bob', request.threadId), status(404));
  assert.throws(() => requests.admit('bob', input({ threadId: request.threadId })), status(404));
  assert.throws(() => requests.admit('alice', input({ threadId: request.threadId })), status(409));
  const own = requests.admit('bob', data);
  assert.notEqual(own.request.threadId, request.threadId);
  assert.throws(() => requests.finish('alice', data.requestId, 'unknown'), status(422));
  assert.equal(requests.finish('alice', data.requestId, 'completed').status, 'completed');
  assert.deepEqual(requests.finish('alice', data.requestId, 'completed'), requests.get('alice', data.requestId));
  assert.throws(() => requests.finish('alice', data.requestId, 'failed'), status(409));
  assert.equal(requests.admit('alice', data).accepted, false);
  const next = requests.admit('alice', input({ threadId: request.threadId, question: '完全不同的问题' }));
  assert.equal(requests.title('alice', next.request.threadId), '出差住宿报销标准');
  assert.equal(requests.history('alice', request.threadId).length, 2);
});

test('restart recovery is explicit and account scoped; all terminal outcomes survive reopen', t => {
  const f = fixture(t), alice = input(), bob = input();
  f.threads.requests.admit('alice', alice);
  f.threads.requests.admit('bob', bob);
  const { threads } = f.open();
  assert.equal(threads.requests.get('alice', alice.requestId).status, 'running');
  assert.equal(threads.requests.interruptRunning('alice'), 1);
  assert.equal(threads.requests.interruptRunning('alice'), 0);
  assert.equal(threads.requests.get('bob', bob.requestId).status, 'running');
  for (const state of ['failed', 'cancelled']) {
    const data = input();
    threads.requests.admit('alice', data);
    threads.requests.finish('alice', data.requestId, state);
  }
  const reopened = f.open();
  assert.equal(reopened.threads.requests.get('alice', alice.requestId).status, 'interrupted');
  const states = reopened.db.prepare("SELECT status FROM web_requests WHERE account_id='alice'").all();
  assert.deepEqual(states.map(row => row.status).sort(), ['cancelled', 'failed', 'interrupted']);
});

test('repeatable initialization preserves legacy metadata, history and existing thread API', t => {
  const { db, threads } = fixture(t);
  const window = JSON.stringify(conversationId(webConversation('alice', 'legacy')));
  db.prepare('INSERT INTO conversation_turns(window,question,reply) VALUES (?,?,?)').run(window, '旧标题', '已审核回答');
  const old = threads.create('alice');
  const before = threads.list('alice');
  const again = webThreads(db);
  assert.deepEqual(again.list('alice'), before);
  assert.equal(again.resolve('alice', old.id), old.id);
  assert.equal(again.resolve('alice', 'legacy'), 'legacy');
  const legacy = again.requests.admit('alice', input({ threadId: 'legacy' }));
  assert.equal(legacy.request.threadId, 'legacy');
  assert.equal(db.prepare('SELECT reply FROM conversation_turns WHERE window=?').get(window).reply, '已审核回答');
  assert.deepEqual(again.list('alice'), before);
  assert.equal(again.requests.title('alice', old.id), null);
});

test('first admissions persist a local title for each quick-start prompt', t => {
  const { threads: { requests } } = fixture(t);
  for (const [question, title] of [
    ['出差住宿报销标准是什么？', '出差住宿报销标准'],
    ['帮我设一个明天上午九点的提醒，提交周报', '周报提交提醒'],
    ['电子客票报销需要哪些材料？', '电子客票报销材料'],
  ]) {
    const { request } = requests.admit('alice', input({ question }));
    assert.equal(requests.title('alice', request.threadId), title);
  }
});

test('local titles use stable intent words and a non-verbatim fallback', () => {
  assert.equal(topicTitle('请问出差住宿费用可以报销多少呢？'), '出差住宿报销标准');
  assert.equal(topicTitle('住宿报销有什么限制'), '出差住宿报销标准');
  assert.equal(topicTitle('这个问题比较特殊，应该怎么办？'), '新话题');
  assert.equal(topicTitle('我怎么请年假'), '休假咨询');
});


test('mixed history keeps original admission order through retry, revision, and reopen', t => {
  const f = fixture(t);
  const { memory, threads: { requests } } = f;
  const window = windowFor('alice');
  const first = memory.remember(window, '旧首问', '旧首答');
  const data = input({ threadId: 'legacy' });
  requests.admit('alice', data);
  requests.finish('alice', data.requestId, 'failed');
  memory.remember(window, '修订问题', '修订答案', '', [], { replaced: first });
  requests.start('alice', data.requestId, requests.get('alice', data.requestId).attempt);
  memory.remember(window, data.question, '已审核答案', '', [], {
    saved: turn => requests.completeSaved('alice', data.requestId, 'legacy', turn),
  });
  const reopened = f.open();
  const result = reopened.threads.requests.transcript('alice', 'legacy');
  assert.deepEqual(result.order, [requestEntry(data.requestId), historyEntry(0)]);
  assert.deepEqual(result.history, [{ question: '修订问题', reply: '修订答案' }]);
  assert.equal(result.requests[0].answer, '已审核答案');
  assert.deepEqual(reopened.memory.transcript(window).map(turn => turn.reply), ['修订答案', '已审核答案']);
  for (let index = 0; index < 256; index++) reopened.memory.remember(window, '后续问题', '后续答案');
  const pruned = reopened.threads.requests.transcript('alice', 'legacy');
  assert.equal(pruned.history.length, 256);
  assert.equal(pruned.requests[0].answer, null);
  assert.equal(pruned.order.length, 257);
  assert.deepEqual(pruned.order.slice(0, 2), [requestEntry(data.requestId), historyEntry(0)]);
});

test('pre-upgrade history uses only same-window anchors and orders unanchored requests deterministically', t => {
  const f = fixture(t), { db, memory } = f;
  const alice = windowFor('alice'), bob = windowFor('bob');
  const anchored = randomUUID(), collision = randomUUID(), other = randomUUID();
  db.exec(
    'DROP TRIGGER web_history_record_turn; DROP TRIGGER web_history_link_turn; DROP TRIGGER web_history_legacy_delete; DROP TABLE web_history_order',
  );
  const request = db.prepare(`INSERT INTO web_requests(account_id,id,thread_id,question,status,created_at,updated_at)
    VALUES (?,?,'legacy','旧问题',?,'2026-12-01','2026-12-01')`);
  const link = db.prepare('UPDATE conversation_turns SET web_request_id=? WHERE turn=?');
  request.run('bob', collision, 'completed');
  link.run(collision, memory.remember(bob, '其他账号问题', '其他账号答案'));
  memory.remember(alice, '升级前一', '答案一');
  request.run('alice', anchored, 'completed');
  link.run(anchored, memory.remember(alice, '旧问题', '已审核旧答案'));
  memory.remember(alice, '升级前二', '答案二');
  request.run('alice', collision, 'failed');
  request.run('alice', other, 'cancelled');
  const expected = [historyEntry(0), requestEntry(anchored), historyEntry(1), requestEntry(collision), requestEntry(other)];
  const firstOpen = f.open().threads.requests.transcript('alice', 'legacy');
  const again = f.open().threads.requests;
  assert.deepEqual(firstOpen.order, expected);
  assert.deepEqual(firstOpen.requests.map(row => row.answer), ['已审核旧答案', null, null]);
  assert.deepEqual(again.transcript('alice', 'legacy'), firstOpen);
  assert.equal(again.transcript('bob', 'legacy').requests[0].answer, '其他账号答案');
});

test('legacy pin persists without filling null recency or changing the legacy list', t => {
  const f = fixture(t);
  for (const account of ['alice', 'bob']) f.memory.remember(windowFor(account), '旧问题', '答案');
  f.threads.create('alice');
  const before = f.threads.list('alice');
  f.threads.requests.pin('alice', 'legacy', true);
  const { db, threads } = f.open();
  const [pinned] = threads.list('alice', { durable: true });
  assert.deepEqual({ id: pinned.id, updatedAt: pinned.updatedAt, pinned: pinned.pinned }, { id: 'legacy', updatedAt: null, pinned: true });
  assert.equal(threads.describe('bob', 'legacy').pinned, false);
  assert.deepEqual(threads.list('alice'), before);
  assert.equal(threads.requests.pin('alice', 'legacy', false).updatedAt, null);
  assert.equal(threads.list('alice', { durable: true })[1].pinned, false);
  threads.requests.pin('alice', 'legacy', true);
  threads.note('alice', 'legacy');
  const active = threads.describe('alice', 'legacy');
  assert.ok(active.updatedAt);
  assert.equal(active.pinned, true);
  assert.equal(db.prepare('SELECT count(*) AS n FROM web_legacy_pins').get().n, 0);
  assert.equal(threads.requests.pin('alice', 'legacy', false).updatedAt, active.updatedAt);
});

test('confirmed deletion clears only the selected thread scope and keeps account reminders', async t => {
  const f = fixture(t);
  const runtime = replyRuntime(f.filename);
  const tracePath = join(f.directory, 'trace.sqlite3');
  const traces = openTraceStore(tracePath);
  const uninstall = installTracing(() => traces);
  const traceDb = new DatabaseSync(tracePath);
  f.closers.push(async () => {
    traceDb.close();
    uninstall();
    traces.close();
    await runtime.close();
  });
  const { requests } = runtime.threads;
  const account = 'alice', id = runtime.threads.create(account).id;
  const window = windowFor(account, id), sibling = windowFor(account);
  const data = input({ threadId: id });
  requests.admit(account, data);
  requests.finish(account, data.requestId, 'completed');
  const captured = [];
  for (const scope of [window, sibling, windowFor('bob', id)]) {
    f.memory.remember(scope, '私有问答', '已审核答案');
    runtime.reminders.saveContext.run(scope, 'web-chat', '{"pending":true}');
    const trace = traces.begin('web', 'web', traceScope(scope), true);
    traces.knowledge(trace.id);
    captured.push({ trace, event: traces.write(trace, 'test', 'ok', {}, '诊断正文') });
  }
  const event = { ...webConversation(account, id), sender: account };
  const session = runtime.reminders.session(event, 'web-chat');
  session.run('create_reminder', { text: '账号提醒', dueAt: new Date(Date.now() + 3600000).toISOString() });
  const code = session.commit();
  assert.ok(code);
  assert.throws(() => requests.remove('bob', id, true), status(404));
  assert.throws(() => requests.remove(account, id, false), status(422));
  const body = traceDb.prepare('SELECT content FROM body WHERE id=?');
  const [deletedTrace, ...otherTraces] = captured;
  assert.ok(body.get(deletedTrace.event));
  traceDb.exec('BEGIN IMMEDIATE');
  try {
    assert.throws(() => requests.remove(account, id, true), status(503));
  } finally {
    traceDb.exec('ROLLBACK');
  }
  assert.ok(body.get(deletedTrace.event));
  assert.equal(requests.get(account, data.requestId).status, 'completed');
  assert.deepEqual(requests.remove(account, id, true), { threadId: id });
  assert.throws(() => requests.admit(account, data), status(409));
  assert.equal(body.get(deletedTrace.event), undefined);
  const late = traces.write(deletedTrace.trace, 'knowledge.late', 'ok', {}, '迟到的正文');
  assert.equal(body.get(late), undefined);
  assert.equal(traceDb.prepare('SELECT body_status FROM event WHERE id=?').get(late).body_status, 'cleared');
  for (const item of otherTraces) assert.ok(body.get(item.event));
  const contexts = f.db.prepare('SELECT window FROM reminder_follow_up ORDER BY window').all();
  assert.deepEqual(contexts.map(row => row.window), [sibling, windowFor('bob', id)].sort());
  assert.deepEqual(f.memory.transcript(window), []);
  assert.equal(f.db.prepare('SELECT state FROM private_reminders WHERE code=?').get(code).state, 'pending');
});
