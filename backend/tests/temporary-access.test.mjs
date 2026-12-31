import assert from 'node:assert/strict';
import { openTraceStore } from '../agent-trace.mjs';
import { conversationId, conversationMemory } from '../conversation.mjs';
import { passageFingerprint } from '../knowledge-history.mjs';
import { webConversation } from '../web-threads.mjs';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture as webFixture, finishedTrace } from './web-lifecycle-fixture.mjs';
import { frames, scopedKnowledge, terminalFrames } from './web-answer-delivery-fixture.mjs';

const passes = '/api/admin/passes';
const fixture = (t, prepare, options) => webFixture(t, prepare, { interview: true, foreignLogin: false, ...options });
const adminRequest = (f, path, options) => f.http(path, { ...options, adminSite: true });
const passRequest = (f, suffix = '', options) => adminRequest(f, passes + suffix, options);
const change = (f, pass, action, data) => passRequest(f, `/${pass.id}/${action}`, { body: { revision: pass.revision, ...data } });

async function json(response, status = 200) {
  assert.equal(response.status, status, await response.clone().text());
  return response.json();
}

async function readPass(f, pass) {
  return json(await passRequest(f, '/' + pass.id));
}

async function issue(f, fields = {}) {
  const { pass } = await json(await passRequest(f, '', { body: { name: 'Interview visit', role: 'user', hours: 6, ...fields } }));
  const { code, shareText } = await json(await change(f, pass, 'reveal', { purpose: 'copy_text' }));
  assert.match(shareText, new RegExp(code, 'u'));
  assert.doesNotMatch(shareText, /https?:/u);
  return { pass, code };
}

async function visit(f, code, adminSite = false) {
  const response = await f.http('/api/login', { body: { code }, cookie: '', adminSite });
  const who = await json(response);
  return { who, cookie: response.headers.get('set-cookie').split(';')[0] };
}

function invalid(f, code) {
  return f.http('/api/login', { body: { code }, cookie: '' }).then(response => json(response, 401));
}

test('passes activate once across concurrent logins and keep a masked, audited lifecycle', { timeout: 18000 }, async t => {
  const f = await fixture(t);
  for (const fields of [{ hours: 0 }, { hours: 1.5 }, { hours: '6' }, { name: ' ' }, { role: 'admin' }, { activation: 'late' }]) {
    await json(await passRequest(f, '', { body: { name: 'Visit', role: 'user', hours: 6, ...fields } }), 422);
  }
  const { pass: pending, code } = await issue(f, { note: 'Candidate afternoon' });
  assert.equal(pending.status, 'pending');
  assert.equal(new Date(pending.activationDeadline) - new Date(pending.createdAt), 7 * 86400000);
  const list = await json(await passRequest(f, `?q=${code.slice(-4)}&status=pending&role=user`));
  assert.deepEqual(list.passes, [pending]);
  assert.doesNotMatch(JSON.stringify(list), new RegExp(code, 'u'));
  assert.deepEqual((await json(await passRequest(f, '?status=active'))).passes, []);
  await json(await passRequest(f, '', { body: { name: 'Cross origin', role: 'user', hours: 1 }, crossOrigin: 'http://foreign.test' }), 403);

  const [a, b] = await Promise.all([visit(f, code), visit(f, code.toLowerCase().replaceAll('-', ''), true)]);
  assert.equal(a.who.id, b.who.id);
  assert.equal(a.who.email, null);
  assert.equal(a.who.temporaryAccess.expiresAt, b.who.temporaryAccess.expiresAt);
  const active = (await readPass(f, pending)).pass;
  assert.equal(new Date(active.expiresAt) - new Date(active.activatedAt), 6 * 3600000);
  await json(await change(f, pending, 'extend', { hours: 1 }), 409);
  const { pass: extended } = await json(await change(f, active, 'extend', { hours: 1 }));
  assert.equal(new Date(extended.expiresAt) - new Date(active.expiresAt), 3600000);
  for (const cookie of [a.cookie, b.cookie]) {
    const who = await json(await f.http('/api/me', { cookie }));
    assert.equal(who.temporaryAccess.expiresAt, extended.expiresAt);
  }
  await json(await f.http('/api/logout', { method: 'POST', cookie: a.cookie }));
  const detail = await readPass(f, extended);
  assert.equal(detail.sessions.total, 2);
  assert.equal(detail.sessions.active, 1);
  assert.equal(detail.events.filter(event => event.kind === 'activated').length, 1);
  assert.equal(detail.events.filter(event => event.kind === 'login').length, 2);
  assert.ok(detail.events.some(event => event.kind === 'logout' && event.detail.reason === 'logout'));
  assert.ok(detail.events.some(event => event.kind === 'login' && event.ip === '127.0.0.1' && event.device));
  assert.ok(detail.events.some(event => event.kind === 'secret_accessed' && event.detail.purpose === 'copy_text'));
  assert.doesNotMatch(JSON.stringify(detail), new RegExp(code, 'u'));
  assert.equal((await json(await passRequest(f, `/${extended.id}?limit=1`))).nextOffset, 1);
});

test('expiry, reactivation, reissue and soft deletion enforce deadlines and preserve one identity', { timeout: 18000 }, async t => {
  const f = await fixture(t);
  const late = await issue(f, { hours: 1 });
  await f.pool.query("UPDATE temporary_passes SET activation_deadline=clock_timestamp()-interval '1 second' WHERE id=$1", [late.pass.id]);
  assert.equal((await invalid(f, late.code)).code, 'TEMPORARY_ACCESS_INVALID');
  assert.equal((await json(await change(f, late.pass, 'reveal'), 409)).code, 'TEMPORARY_ACCESS_STALE');
  const { pass: renewed } = await json(await change(f, late.pass, 'reactivate', { hours: 12 }));
  assert.equal(new Date(renewed.expiresAt) - new Date(renewed.activatedAt), 12 * 3600000);
  await visit(f, late.code);

  const { pass, code } = await issue(f, { activation: 'immediate', hours: 1 });
  assert.equal(pass.status, 'active');
  const original = await visit(f, code);
  await f.pool.query(`UPDATE temporary_passes SET activated_at=clock_timestamp()-interval '2 hours',
    expires_at=clock_timestamp()-interval '1 hour' WHERE id=$1`, [pass.id]);
  assert.equal((await json(await f.http('/api/me', { cookie: original.cookie }), 401)).code, 'TEMPORARY_ACCESS_EXPIRED');
  const { pass: active } = await json(await change(f, pass, 'reactivate', { hours: 2 }));
  const read = await visit(f, code);
  assert.equal(read.who.id, original.who.id);
  const { pass: revoked } = await json(await change(f, active, 'revoke'));
  await json(await change(f, revoked, 'reactivate', { hours: 6 }), 409);
  await invalid(f, code);
  const { pass: reissued } = await json(await change(f, revoked, 'reissue'));
  assert.equal(reissued.expiresAt, revoked.expiresAt);
  const next = (await json(await change(f, reissued, 'reveal', { purpose: 'copy_code' }))).code;
  assert.notEqual(next, code);
  await invalid(f, code);
  const last = await visit(f, next);
  assert.equal(last.who.id, original.who.id);
  const { pass: deleted } = await json(await change(f, reissued, 'delete'));
  assert.equal(deleted.status, 'deleted');
  assert.ok(!(await json(await passRequest(f))).passes.some(item => item.id === deleted.id));
  assert.equal((await json(await f.http('/api/me', { cookie: last.cookie }), 401)).code, 'TEMPORARY_ACCESS_REVOKED');
  await invalid(f, next);
  const audit = await readPass(f, deleted);
  for (const kind of ['expired', 'reactivated', 'revoked', 'reissued', 'deleted']) {
    assert.ok(audit.events.some(event => event.kind === kind), kind);
  }
});

const question = (text, threadId) => ({ lifecycle: 'durable', requestId: randomUUID(), question: text, threadId });

async function say(f, cookie, input) {
  const result = await terminalFrames(frames(await f.http('/api/chat', { body: input, cookie, progress: true })));
  assert.equal(result.at(-1).type, 'done', JSON.stringify(result));
  return { threadId: result[0].threadId, answer: result.at(-1).answer };
}

test('pass usage counts legacy answers and counts a retried durable request once', { timeout: 18000 }, async t => {
  const f = await fixture(t);
  const { pass, code } = await issue(f);
  const { cookie } = await visit(f, code);
  const legacy = { question: '查看我的偏好' };
  assert.equal(typeof (await json(await f.http('/api/chat', { body: legacy, cookie }))).answer, 'string');
  assert.equal(typeof (await say(f, cookie, legacy)).answer, 'string');
  await json(await f.http('/api/chat', { body: legacy }));
  const legacyTotals = (await readPass(f, pass)).usage.chat;
  assert.equal(legacyTotals.requests, 2);
  assert.equal(legacyTotals.completed, 2);

  const input = question('写一句感谢的话。');
  const first = frames(await f.http('/api/chat', { body: input, cookie, progress: true }));
  assert.equal((await first.next()).value.type, 'start');
  await f.connected();
  const path = '/api/chat/requests/' + input.requestId;
  const { request } = await json(await f.http(path + '/stop', { method: 'POST', cookie }));
  assert.equal(request.status, 'cancelled');
  assert.equal((await terminalFrames(first)).at(-1).type, 'error');
  const stopped = (await readPass(f, pass)).usage.chat;
  assert.equal(stopped.requests, 3);
  assert.equal(stopped.completed, 2);

  const retry = frames(await f.http(path + '/retry', { method: 'POST', cookie, progress: true }));
  assert.equal((await retry.next()).value.type, 'start');
  await f.connected();
  f.finish();
  assert.equal((await terminalFrames(retry)).at(-1).type, 'done');
  const completed = (await readPass(f, pass)).usage.chat;
  assert.equal(completed.requests, 3);
  assert.equal(completed.completed, 3);
  assert.equal(completed.tracedAttempts, 4);
});

test('session and reminder probes check live passes without advancing visitor activity', { timeout: 18000 }, async t => {
  const f = await fixture(t);
  const { pass, code } = await issue(f);
  const a = await visit(f, code);
  const b = await visit(f, code);
  const activity = async () => (await readPass(f, pass)).sessions.lastActiveAt;
  const initial = await activity();
  await delay(10);
  assert.equal((await json(await f.http('/api/me', { cookie: a.cookie }))).id, a.who.id);
  assert.deepEqual(await json(await f.http('/api/chat', { cookie: b.cookie })), { reminders: [] });
  assert.equal(await activity(), initial);

  await json(await f.http('/api/chat/threads', { cookie: a.cookie }));
  assert.ok(new Date(await activity()) > new Date(initial));
  await f.pool.query('UPDATE temporary_passes SET revoked_at=clock_timestamp() WHERE id=$1', [pass.id]);
  for (const [path, { cookie }] of [['/api/me', a], ['/api/chat', b]]) {
    const result = await json(await f.http(path, { cookie }), 401);
    assert.equal(result.code, 'TEMPORARY_ACCESS_REVOKED');
  }
});

test('demo admin has only scoped views and both passes resume separate chat and preferences', { timeout: 24000 }, async t => {
  const f = await fixture(t, undefined, { autoFinish: true });
  const one = await issue(f, { role: 'demo_admin' });
  const two = await issue(f);
  const a = await visit(f, one.code, true);
  const b = await visit(f, two.code);
  assert.equal(a.who.role, 'user');
  assert.equal(a.who.temporaryAccess.role, 'demo_admin');
  const { workflows } = await json(await adminRequest(f, '/api/demo/config', { cookie: a.cookie }));
  assert.ok(workflows.includes('tasks'));
  const { users } = await json(await adminRequest(f, '/api/admin/users'));
  assert.ok(users.every(user => user.id !== a.who.id && user.id !== b.who.id));
  await json(await adminRequest(f, `/api/admin/users/${a.who.id}/events`), 404);
  await json(await adminRequest(f, '/api/admin/users/' + a.who.id, { method: 'PATCH', body: { role: 'admin' } }), 404);
  for (const endpoint of [passes, '/api/admin/users', '/api/model', '/api/me/password']) {
    await json(await adminRequest(f, endpoint, { cookie: a.cookie }), 403);
  }
  await json(await adminRequest(f, '/api/demo/config', { cookie: b.cookie }), 403);
  await json(await f.http('/api/chat', { body: { ...question('办理报销'), mode: 'travel_draft' }, cookie: a.cookie }), 403);

  const start = question('写一句感谢的话。');
  const aThread = (await say(f, a.cookie, start)).threadId;
  const trace = await finishedTrace(f.pool, start.requestId);
  const bStart = question('记住我的出行方式：飞机');
  const bThread = (await say(f, b.cookie, bStart)).threadId;
  await say(f, a.cookie, question('记住我的出行方式：高铁', aThread));
  const returned = await visit(f, one.code);
  assert.equal(returned.who.id, a.who.id);
  assert.match((await say(f, returned.cookie, question('查看我的偏好', aThread))).answer, /高铁/u);
  assert.doesNotMatch((await say(f, b.cookie, question('查看我的偏好', bThread))).answer, /高铁/u);
  await json(await f.http('/api/chat/history?threadId=' + aThread, { cookie: b.cookie }), 404);
  await json(await f.http('/api/chat/requests/' + start.requestId, { cookie: b.cookie }), 404);
  const { threads } = await json(await f.http('/api/chat/threads?lifecycle=durable', { cookie: returned.cookie }));
  assert.deepEqual(threads.map(thread => thread.id), [aThread]);
  assert.equal((await json(await adminRequest(f, '/api/traces/' + trace.id, { cookie: a.cookie }))).id, trace.id);
  const foreignTrace = await finishedTrace(f.pool, bStart.requestId);
  await json(await adminRequest(f, '/api/traces/' + foreignTrace.id, { cookie: a.cookie }), 404);
  await json(await adminRequest(f, `/api/traces/${trace.id}/events/${trace.events[0].id}/body`, { cookie: a.cookie }), 403);
  const { usage } = await readPass(f, one.pass);
  assert.equal(usage.chat.requests, 3);
  assert.equal(usage.chat.completed, 3);
  assert.ok(usage.modelAttempts >= 1);
  assert.ok(usage.tokens.total_tokens.total >= 15);
  assert.doesNotMatch(JSON.stringify(usage), /感谢|高铁|待审核正文/u);
  assert.ok(trace.events.every(event => event.bodyStatus === 'not_captured'));
});

test('only full admins receive allowlisted task rejection diagnostics', async t => {
  const f = await fixture(t);
  const demo = await visit(f, (await issue(f, { role: 'demo_admin' })).code, true);
  const store = openTraceStore(f.pool);
  const trace = await store.begin('web', 'web-chat', null, false, demo.who.id);
  const input = { reason: 'references', rule: 'input_duplicate', stepIndex: 0, inputIndex: 1 };
  const binding = { reason: 'bindings', rule: 'result_path', stepIndex: 2, argumentIndex: 0 };
  const unused = { reason: 'references', rule: 'missing_unused', missingIndex: 0 };
  const cases = [
    [{ ...input, argumentIndex: 3 }, input],
    [{ ...binding, inputIndex: 3 }, binding],
    [{ ...unused, stepIndex: 2 }, unused],
    [{ ...binding, rule: 'argument_required' }, { reason: 'bindings', rule: 'argument_required', stepIndex: 2 }],
    [{ ...input, stepIndex: -1, inputIndex: 1.5 }, { reason: 'references', rule: 'input_duplicate' }],
    [{ ...binding, stepIndex: '1', argumentIndex: Number.MAX_SAFE_INTEGER + 1 }, { reason: 'bindings', rule: 'result_path' }],
    [{ ...binding, argumentIndex: 9999 }, { reason: 'bindings', rule: 'result_path', stepIndex: 2 }],
    [{ ...binding, argumentIndex: 450 }, { ...binding, argumentIndex: 450 }],
    [{ ...unused, missingIndex: 9999 }, { reason: 'references', rule: 'missing_unused' }],
    [{ ...input, reason: 'private_reason' }, {}],
    [{ ...input, rule: 'private_rule' }, { reason: 'references' }],
    [{ ...input, rule: 'result_path' }, { reason: 'references' }],
    [{ reason: 'bindings' }, { reason: 'bindings' }],
    [input, {}, 'validated'],
  ];
  for (const [fields, , status = 'rejected'] of cases) {
    await store.write(trace, 'task.plan', status, { attempt: 1, ...fields, ref: 'private-ref', arguments: { value: 'private-arg' } })();
  }
  await store.end(trace.id);
  const read = async cookie => {
    const result = await json(await adminRequest(f, '/api/traces/' + trace.id, { cookie }));
    assert.doesNotMatch(JSON.stringify(result), /private[-_]/u);
    return result.events.map(event => event.detail);
  };
  assert.deepEqual(await read(), cases.map(([, expected]) => ({ attempt: 1, ...expected })));
  assert.deepEqual(await read(demo.cookie), cases.map(() => ({ attempt: 1 })));
});

test('revocation stops generation and both live subscriptions', { timeout: 18000 }, async t => {
  const f = await fixture(t);
  const { pass, code } = await issue(f, { activation: 'immediate' });
  const a = await visit(f, code);
  const b = await visit(f, code);
  const input = question('写一句感谢的话。');
  const active = frames(await f.http('/api/chat', { body: input, cookie: a.cookie, progress: true }));
  assert.equal((await active.next()).value.type, 'start');
  await f.connected();
  const path = '/api/chat/requests/' + input.requestId;
  const resumed = frames(await f.http(path + '/resume', { cookie: b.cookie, progress: true }));
  assert.equal((await resumed.next()).value.type, 'start');
  await json(await change(f, pass, 'revoke'));
  for (const stream of [active, resumed]) {
    const output = await terminalFrames(stream);
    assert.deepEqual(output.map(frame => [frame.type, frame.code]), [['error', 'TEMPORARY_ACCESS_REVOKED']]);
  }
  for (const { cookie } of [a, b]) assert.equal((await json(await f.http(path, { cookie }), 401)).code, 'TEMPORARY_ACCESS_REVOKED');
  const until = Date.now() + 4000;
  let stored;
  do {
    ({ rows: [stored] } = await f.pool.query('SELECT status,display_reply FROM web_requests WHERE id=$1', [input.requestId]));
    if (stored.status !== 'running') break;
    await delay(25);
  } while (Date.now() < until);
  assert.deepEqual(stored, { status: 'cancelled', display_reply: null });
  assert.equal(f.calls(), 1);
});

test('a pass deadline closes an already-open stream without a protected polling request', { timeout: 18000 }, async t => {
  const f = await fixture(t);
  const { pass, code } = await issue(f, { activation: 'immediate' });
  await f.pool.query(`UPDATE temporary_passes SET expires_at=clock_timestamp()+interval '4 seconds'
    WHERE id=$1`, [pass.id]);
  const visitor = await visit(f, code);
  const input = question('写一句感谢的话。');
  const stream = frames(await f.http('/api/chat', { body: input, cookie: visitor.cookie, progress: true }));
  assert.equal((await stream.next()).value.type, 'start');
  const output = await terminalFrames(stream);
  assert.deepEqual(output.map(frame => [frame.type, frame.code]), [['error', 'TEMPORARY_ACCESS_EXPIRED']]);
  const { pass: ended, sessions, events } = await readPass(f, pass);
  assert.equal(ended.status, 'expired');
  assert.equal(sessions.active, 0);
  assert.ok(events.some(event => event.kind === 'logout' && event.detail.reason === 'expired'));
});

test('temporary citations use the demo workspace and the actual pass principal', { timeout: 24000 }, async t => {
  const f = await fixture(t, (directory, store) => { store.knowledge = scopedKnowledge(t, directory, store.pool); });
  const a = await visit(f, (await issue(f)).code);
  const b = await visit(f, (await issue(f)).code);
  async function upload(workspace, principal, visibility, name) {
    const headers = { 'X-KB-Workspace': workspace, 'X-KB-Principal': principal, 'X-KB-Role': 'writer',
      'Content-Type': 'application/octet-stream', Authorization: 'Bearer synthetic-delivery-upload-service' };
    const path = `/v1/documents?filename=${name}.md&visibility=${visibility}`;
    const response = await adminRequest(f, path, { method: 'POST', headers, raw: '# ' + name + '\n\n示例资料。' });
    const { id } = await json(response);
    return `/api/chat?citation=${id}:1`;
  }
  const ordinary = await upload('robot-chat', 'robot-admin', 'workspace', 'ordinary');
  const shared = await upload('interview-demo', 'robot-admin', 'workspace', 'shared');
  const privateDoc = await upload('interview-demo', a.who.id, 'private', 'private');
  await json(await f.http(ordinary, { cookie: a.cookie }), 404);
  await json(await f.http(shared, { cookie: a.cookie }));
  await json(await f.http(privateDoc, { cookie: a.cookie }));
  await json(await f.http(privateDoc, { cookie: b.cookie }), 404);
  const binding = async path => {
    const id = path.split('=')[1].split(':')[0];
    const { rows: [row] } = await f.pool.query(`SELECT d.filename,c.document_id,c.ordinal,c.page,c.line_start,c.line_end,c.text
      FROM chunks c JOIN documents d ON d.id=c.document_id WHERE c.document_id=$1 AND c.ordinal=1`, [id]);
    return id + ':1:' + passageFingerprint(row);
  };
  const memory = conversationMemory(f.pool);
  const sources = await Promise.all([shared, privateDoc].map(binding));
  const demoReply = '访客资料[1][2]\n\n资料来源\n[1] 共享资料\n[2] 个人资料';
  const ordinaryReply = '正式资料[1]\n\n资料来源\n[1] 正式资料';
  for (const { who, cookie } of [a, b]) {
    const window = JSON.stringify(conversationId(webConversation(who.id)));
    await memory.remember(window, '双来源', demoReply, '', [], { knowledgeSources: sources });
    await memory.remember(window, '其他工作区', ordinaryReply, '', [], { knowledgeSources: [await binding(ordinary)] });
    const { history } = await json(await f.http('/api/chat/history', { cookie }));
    const owner = who.id === a.who.id;
    assert.deepEqual(history, [
      { question: '双来源', reply: demoReply, ...(!owner && { citationStates: ['available', 'restricted'] }) },
      { question: '其他工作区', reply: ordinaryReply, citationStates: ['restricted'] },
    ]);
    const context = await memory.history(window);
    assert.equal(context.some(item => item.content === demoReply), owner);
    assert.ok(!JSON.stringify(context).includes('正式资料'));
  }
});
