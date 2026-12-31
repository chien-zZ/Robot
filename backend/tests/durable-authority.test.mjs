import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { knowledgeToolName, turnTools } from '../assistant-tools.mjs';
import { accountSession } from '../console-auth.mjs';
import { scriptedCompletion } from '../eval/general-model.mjs';
import { responder } from '../reply.mjs';
import { ReminderService } from '../reminders.mjs';
import { toolLoop } from '../tool-loop.mjs';
import { assertDurableWebAccess } from '../web-intent-context.mjs';
import { webConversation } from '../web-threads.mjs';
import { loginCookie } from './account-fixtures.mjs';
import { travelWorker } from './travel-resume-fixture.mjs';
import { fixture } from './web-lifecycle-fixture.mjs';

const origin = 'https://durable-authority.invalid';
const quote = '育苗托盘在西侧水槽清洗。';
const greeting = '你好。';
const documentId = 'a'.repeat(32);

async function openStream(response) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^application\/x-ndjson/u);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  return async () => {
    while (!pending.includes('\n')) {
      const part = await reader.read();
      if (part.done) return undefined;
      pending += part.value;
    }
    const end = pending.indexOf('\n');
    const event = JSON.parse(pending.slice(0, end));
    pending = pending.slice(end + 1);
    return event;
  };
}

async function pausedTurn(t, { grounded, now, pauseOnDraft = false, configuredMode = 'model' }) {
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const modelCalls = [];
  let accountId, worker;
  const evidence = t.mock.fn(async (...args) => {
    assert.ok(grounded, 'An ordinary answer should not retrieve evidence');
    entered.resolve();
    await resume.promise;
    return worker.evidence(...args);
  });
  const validateEvidence = t.mock.fn((...args) => worker.validateEvidence(...args));
  const service = await fixture(t, async (directory, store, account) => {
    accountId = account;
    if (grounded) {
      worker = travelWorker(store.pool, directory);
      t.after(() => worker.close());
      await store.pool.query(`WITH doc AS (
        INSERT INTO documents(id,workspace,owner,visibility,acl_scope,filename,digest,original)
        VALUES ($1,'robot-chat','robot-reader','workspace','','值班手册.md',$1,$2) RETURNING id
      ) INSERT INTO chunks(document_id,ordinal,text,terms) SELECT id,1,$3,ARRAY['育苗','托盘','清洗'] FROM doc`,
      [documentId, Buffer.from(quote), quote]);
    }
    const knowledge = grounded ? { evidence, validateEvidence } : undefined;
    store.knowledge = knowledge;
    store.model = () => ({ mode: configuredMode });
    store.answer = (reply, ...args) => responder({ reply }, {
      pool: [{ id: 'authority', base: origin, model: 'fixture', protocol: 'chat' }], knowledge,
    })(...args);
  }, { tracing: false, databaseAuth: true, now });
  const fetchHttp = globalThis.fetch;
  const script = grounded ? { tool: knowledgeToolName, knowledge: { quote } } : { answer: greeting };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url !== `${origin}/chat/completions`) return fetchHttp(url, options);
    const body = JSON.parse(options.body);
    modelCalls.push(body);
    if (!grounded && Boolean(body.stream) === pauseOnDraft) {
      entered.resolve();
      await resume.promise;
    }
    return scriptedCompletion(body, script);
  });
  return { ...service, accountId, entered: entered.promise, resume: resume.resolve, modelCalls, evidence, validateEvidence };
}

for (const change of ['logout', 'expiry', 'credential change']) {
  test(`durable answer authority after subscriber ${change}`, { timeout: 20000 }, async t => {
    let now = Date.now();
    const grounded = change === 'logout';
    const service = await pausedTurn(t, { grounded, now: () => now });
    const question = grounded ? '按值班手册，育苗托盘在哪里清洗？' : '请打个招呼。';
    const requestId = randomUUID(), path = `/api/chat/requests/${requestId}`;
    const initial = await openStream(await service.http('/api/chat', { ndjson: true, body: { lifecycle: 'durable', requestId, question } }));
    assert.equal((await initial()).type, 'start');
    let observer, cookie;
    try {
      await service.entered;
      if (change === 'expiry') now += 168 * 60 * 60 * 1000 - 1000;
      cookie = await loginCookie(service.origin);
      observer = await openStream(await service.http(`${path}/resume`, { ndjson: true, cookie }));
      assert.equal((await observer()).type, 'start');
      if (change === 'expiry') now += 1000;
      if (change === 'logout') {
        assert.equal((await service.http('/api/logout', { method: 'POST' })).status, 200);
        assert.equal(await initial(), undefined);
      }
      if (change === 'credential change') {
        const updated = await service.pool.query('UPDATE console_accounts SET credential_version=credential_version+1 WHERE id=$1',
          [service.accountId]);
        assert.equal(updated.rowCount, 1);
      }
    } finally { service.resume(); }

    const terminal = await observer();
    assert.equal(await observer(), undefined);
    if (change === 'credential change') {
      assert.deepEqual(terminal, { type: 'error', status: 'failed', message: '请登录账号' });
      assert.equal((await service.http(path, { cookie })).status, 401);
      cookie = await loginCookie(service.origin);
      const { request } = await (await service.http(path, { cookie })).json();
      assert.equal(request.status, 'failed');
      assert.equal(request.answer, null);
      assert.equal((await service.pool.query('SELECT 1 FROM conversation_turns WHERE web_request_id=$1', [requestId])).rowCount, 0);
      assert.equal(service.modelCalls.length, 2);
      return;
    }
    assert.equal(await initial(), undefined);
    assert.equal((await service.http(path)).status, 401);
    assert.equal(terminal.type, 'done');
    if (grounded) {
      assert.match(terminal.answer, /西侧水槽清洗。\[1\]/u);
      assert.ok(terminal.answer.includes(`citation=${documentId}:1`));
      assert.deepEqual(service.evidence.mock.calls[0].arguments.slice(0, 2), [question, question]);
      assert.equal(service.validateEvidence.mock.callCount(), 5);
      for (const { arguments: [references, scopedQuestion] } of service.validateEvidence.mock.calls) {
        assert.equal(scopedQuestion, question);
        assert.deepEqual(references.map(item => [item.document_id, item.ordinal]), [[documentId, 1]]);
      }
    } else assert.equal(terminal.answer, greeting);
    const { request } = await (await service.http(path, { cookie })).json();
    assert.deepEqual([request.status, request.answer], ['completed', terminal.answer]);
    assert.equal(service.modelCalls.length, grounded ? 3 : 2);
  });
}

for (const change of ["status='disabled'", 'credential_version=credential_version+1']) {
  test(`durable stream reports the failed job when polling observes ${change} before completion`, { timeout: 15000 }, async t => {
    const service = await pausedTurn(t, {});
    const requestId = randomUUID();
    const account = await service.auth.require({ headers: { cookie: service.cookies[0] } }, false, false);
    const body = { lifecycle: 'durable', requestId, question: '请打个招呼。' };
    const next = await openStream(await service.http('/api/chat', { ndjson: true, body }));
    assert.equal((await next()).type, 'start');
    await service.entered;
    const revoked = Promise.withResolvers();
    const stop = account[accountSession].observe(revoked.resolve);
    try {
      await service.pool.query(`UPDATE console_accounts SET ${change} WHERE id=$1`, [service.accountId]);
      await revoked.promise;
      assert.equal((await service.http('/api/me')).status, 401);
    } finally {
      stop();
      service.resume();
    }
    assert.deepEqual(await next(), { type: 'error', message: '请登录账号', status: 'failed' });
    assert.equal(await next(), undefined);
    const { rows } = await service.pool.query('SELECT status,display_reply FROM web_requests WHERE id=$1', [requestId]);
    assert.deepEqual(rows, [{ status: 'failed', display_reply: null }]);
  });
}

test('a superseded durable attempt cannot audit, save, deliver or attach to its replacement', { timeout: 20000 }, async t => {
  const service = await pausedTurn(t, { pauseOnDraft: true });
  const requestId = randomUUID(), path = `/api/chat/requests/${requestId}`;
  const next = await openStream(await service.http('/api/chat', { ndjson: true,
    body: { lifecycle: 'durable', mode: 'model', requestId, question: '请打个招呼。' } }));
  assert.equal((await next()).type, 'start');
  try {
    await service.entered;
    const bumped = await service.pool.query('UPDATE web_requests SET attempt=attempt+1 WHERE id=$1 AND account_id=$2 AND attempt=1',
      [requestId, service.accountId]);
    assert.equal(bumped.rowCount, 1);
    const resume = await service.http(`${path}/resume`, { ndjson: true });
    const { request } = await resume.json();
    assert.deepEqual([request.status, request.answer], ['running', null]);
  } finally { service.resume(); }
  assert.deepEqual(await next(), { type: 'error', message: '请求状态已变化，请刷新后重试。' });
  assert.equal(await next(), undefined);
  assert.equal(service.modelCalls.length, 1);
  const { rows } = await service.pool.query('SELECT attempt,status,display_reply FROM web_requests WHERE id=$1', [requestId]);
  assert.deepEqual(rows, [{ attempt: 2, status: 'running', display_reply: null }]);
  assert.equal((await service.pool.query('SELECT 1 FROM conversation_turns WHERE web_request_id=$1', [requestId])).rowCount, 0);
});

for (const [entry, configuredMode, mode, prefix] of [
  ['configured strict mode', 'knowledge', undefined, ''],
  ['explicit knowledge mode', 'model', 'knowledge', ''],
  ['the /kb prefix', 'model', undefined, '/kb '],
]) {
  test(`revocation during retrieval stops all provider dispatches for ${entry}`, { timeout: 20000 }, async t => {
    const service = await pausedTurn(t, { grounded: true, configuredMode });
    const requestId = randomUUID();
    const next = await openStream(await service.http('/api/chat', { progress: true,
      body: { lifecycle: 'durable', requestId, mode, question: `${prefix}值班手册规定育苗托盘在哪里清洗？` } }));
    assert.equal((await next()).type, 'start');
    try {
      await service.entered;
      const disabled = await service.pool.query("UPDATE console_accounts SET status='disabled' WHERE id=$1", [service.accountId]);
      assert.equal(disabled.rowCount, 1);
    } finally { service.resume(); }
    const frames = [];
    for (let frame; (frame = await next());) frames.push(frame);
    assert.ok(frames.slice(0, -1).every(frame => frame.type === 'progress'));
    assert.deepEqual(frames.at(-1), { type: 'error', message: '请登录账号', status: 'failed' });
    assert.equal(service.modelCalls.length, 0);
    assert.equal(service.validateEvidence.mock.callCount(), 0);
    assert.equal((await service.pool.query('SELECT 1 FROM conversation_turns WHERE web_request_id=$1', [requestId])).rowCount, 0);
  });
}

test('credential revocation after commit suppresses the durable answer frame', { timeout: 20000 }, async t => {
  const service = await pausedTurn(t, {});
  const { requests } = service.channel.threads;
  const outcome = requests.outcome;
  let revoked = false;
  requests.outcome = async (...args) => {
    const result = await outcome(...args);
    if (result?.answer && !revoked) {
      await service.pool.query('UPDATE console_accounts SET credential_version=credential_version+1 WHERE id=$1', [service.accountId]);
      revoked = true;
    }
    return result;
  };
  const requestId = randomUUID();
  const next = await openStream(await service.http('/api/chat', { ndjson: true,
    body: { lifecycle: 'durable', requestId, question: '请打个招呼。' } }));
  assert.equal((await next()).type, 'start');
  await service.entered;
  service.resume();
  assert.deepEqual(await next(), { type: 'error', message: '请登录账号' });
  assert.equal(await next(), undefined);
  assert.equal(revoked, true);
  assert.equal(service.modelCalls.length, 2);
  const cookie = await loginCookie(service.origin);
  const { request } = await (await service.http(`/api/chat/requests/${requestId}`, { cookie })).json();
  assert.deepEqual([request.status, request.answer], ['completed', greeting]);
});

test('a superseded attempt cannot reuse local results, stage a reminder or commit an already staged reminder', async t => {
  let accountId;
  const f = await fixture(t, (_directory, _store, id) => { accountId = id; }, { tracing: false });
  const input = { requestId: randomUUID(), question: '计算 2+3，并提醒我交材料。' };
  const { request } = await f.channel.threads.requests.admit(accountId, input);
  const signal = AbortSignal.timeout(5000);
  const scope = { accountId, credentialVersion: 0, threadId: request.threadId, requestId: request.id, attempt: request.attempt };
  const assertAccess = db => assertDurableWebAccess(f.pool, scope, db, 'running');
  const loop = toolLoop({ toolDispatches: 2 });
  const count = turnTools(input.question, { assertAccess, signal }).offer('calculate');
  const read = expression => loop.run(count, { expression }, takeDispatch => count.execute({ expression }, { takeDispatch }), signal);
  assert.equal((await read('2+3')).data.result, 5);
  assert.equal((await read('2+3')).data.result, 5);
  const service = new ReminderService(f.pool);
  const event = { ...webConversation(accountId, request.threadId), sender: accountId };
  const session = service.session(event, 'web', { signal, assertAccess });
  const args = { text: '交材料', dueAt: '2099-05-02T09:00:00+08:00' };
  assert.equal((await session.run('create_reminder', args)).ok, true);
  await f.pool.query('UPDATE web_requests SET attempt=attempt+1 WHERE id=$1 AND account_id=$2', [request.id, accountId]);
  await assert.rejects(read('2+3'), { status: 409 });
  await assert.rejects(read('3+4'), { status: 409 });
  assert.equal(loop.exhausted(), false);
  const staleSession = service.session(event, 'web', { signal, assertAccess });
  await assert.rejects(staleSession.run('create_reminder', args), { status: 409 });
  assert.equal(staleSession.pending, false);
  await assert.rejects(session.commit(), { status: 409 });
  assert.equal((await f.pool.query('SELECT 1 FROM private_reminders WHERE chat=$1', [accountId])).rowCount, 0);
});
