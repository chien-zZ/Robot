import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { provisionTravelBinding } from '../travel-bindings.mjs';
import { startResumeProcess, travelWorker } from './travel-resume-fixture.mjs';
import { fixture } from './web-lifecycle-fixture.mjs';

const policy = '酒店发票遗失了，按什么规定报销？';
const followUp = '好的，帮我办理一下';
const oldTopic = '那就麻烦帮我办理一下';
const conflicting = '好的，帮我办理一下，登机牌也弄丢了。';
const revoke = '帮我办理本次差旅的报销，酒店发票弄丢了。';
const negate = '酒店发票遗失了，先不要办理报销。';
const ordinary = '今天杭州天气怎么样？';
const review = '请直接提交工单。';

async function send(http, question, threadId) {
  const body = { lifecycle: 'durable', requestId: randomUUID(), question, ...(threadId && { threadId }) };
  const response = await http('/api/chat', { body, ndjson: true });
  assert.equal(response.status, 200);
  const events = (await response.text()).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(events[0].type, 'start');
  return { ...events[0], done: events.at(-1), body, path: `/api/chat/requests/${events[0].id}` };
}

async function naturalFixture(t, decide, wrapWorker) {
  const attempts = [];
  let directory;
  const service = await fixture(t, async (root, store, employee, approver) => {
    directory = root;
    await provisionTravelBinding(store.pool, 'grant', employee, approver);
    const doc = randomUUID().replaceAll('-', '');
    await store.pool.query(`INSERT INTO documents(id,workspace,owner,visibility,acl_scope,filename,digest,original)
      VALUES ($1,'travel-web','editor','workspace','','差旅制度.md',$1,'synthetic')`, [doc]);
    await store.pool.query(`INSERT INTO chunks(document_id,ordinal,text,terms) VALUES
      ($1,1,'住宿费发票遗失的，须提供书面情况说明和发票复印件。',ARRAY['遗失','报销'])`, [doc]);
    store.knowledge = travelWorker(store.pool, directory);
    t.after(() => store.knowledge.close());
    wrapWorker?.(store.knowledge);
    store.answer = async (_settings, wire, _history, _rules, options) => {
      assert.equal(options.purpose, 'web_intent');
      const input = JSON.parse(wire);
      return options.runTravelModelAttempt(async () => {
        attempts.push(input.current);
        return JSON.stringify(await decide(input, { pool: store.pool, employee, approver }));
      }, options.signal, 12000);
    };
  }, { databaseAuth: true, tracing: false });
  t.mock.method(service.fleet.web, 'answer', async (_account, _id, text, settings, turn) => {
    assert.equal(typeof turn.knowledgeHandoff?.assertAccess, 'function');
    return `${settings.mode}:${text}`;
  });
  return { ...service, attempts, directory };
}

const ordinaryChat = { intent: 'ordinary', stance: 'no_action' };
const prepare = (current, reference = null) => ({ intent: 'prepare_travel', stance: 'explicit_handling', requestText: current, reference });
const receipt = (current, reference) => ({ intent: 'continue_travel', stance: 'receipt_answer', requestText: current,
  receiptType: 'hotel_invoice', reference });

test('durable natural language routes contextual travel with the original transcript and rechecks the grant', { timeout: 60000 }, async t => {
  const { attempts, http, pool } = await naturalFixture(t, async ({ current, prior }, accounts) => {
    if (current === revoke) await replaceGrant(accounts);
    const contextual = [followUp, conflicting].includes(current);
    if (contextual) assert.equal(prior[0].question, policy);
    return prepare(current, contextual ? prior[0].ref : null);
  });

  const lookedUp = await send(http, policy);
  assert.equal(lookedUp.done.answer, `model:${policy}`);
  assert.deepEqual(attempts, []);
  assert.equal((await http(`${lookedUp.path}/travel`)).status, 404);
  const started = await send(http, followUp, lookedUp.threadId);
  assert.equal(started.done.type, 'done', JSON.stringify(started.done));
  const checkpoint = await (await http(`${started.path}/travel`)).json();
  assert.deepEqual([checkpoint.waiting_reason, checkpoint.budget.model_calls, checkpoint.budget.steps_used], ['confirmation', 1, 3]);
  const preview = await (await http(`${started.path}/travel/draft`)).json();
  assert.equal(preview.receipt_type, 'hotel_invoice');
  assert.match(preview.checklist.join(' '), /发票复印件/u);
  const history = await (await http(`/api/chat/history?lifecycle=durable&threadId=${lookedUp.threadId}`)).json();
  assert.deepEqual(history.requests.map(({ question, mode }) => [question, mode]), [[policy, null], [followUp, 'travel_draft']]);
  const persisted = await pool.query(`SELECT r.question,t.case_question,r.intent_attempts,a.settled_ms FROM travel_tasks t
    JOIN web_requests r ON r.id=t.request_id::text AND r.account_id=t.account_id::text
    JOIN travel_task_attempts a ON a.task_id=t.id AND a.kind='model' WHERE t.request_id=$1`, [started.id]);
  assert.equal(persisted.rowCount, 1);
  assert.equal(persisted.rows[0].question, followUp);
  assert.equal(persisted.rows[0].case_question, `${policy}\n${followUp}`);
  assert.deepEqual(persisted.rows[0].intent_attempts, []);
  assert.ok(Number.isInteger(persisted.rows[0].settled_ms));
  assert.equal((await http('/api/chat', { body: started.body })).status, 200);
  assert.equal(attempts.filter(question => question === followUp).length, 1);
  assert.equal((await http('/api/chat', { body: { ...started.body, mode: 'travel_draft' } })).status, 422);

  const second = await send(http, policy);
  const change = await send(http, ordinary, second.threadId);
  assert.equal(change.done.answer, `model:${ordinary}`);
  assert.ok(!attempts.includes(ordinary));
  const ambiguous = await send(http, oldTopic, second.threadId);
  assert.match(ambiguous.done.answer, /请说明/u);
  const declined = await send(http, negate);
  assert.equal(declined.done.answer, `model:${negate}`);
  const third = await send(http, policy);
  const unresolved = await send(http, conflicting, third.threadId);
  const waiting = await (await http(`${unresolved.path}/travel`)).json();
  assert.deepEqual([waiting.waiting_reason, waiting.draft_number], ['input', null]);
  const resumed = await http(`${unresolved.path}/travel/resume`, { ndjson: true, body: {
    eventId: randomUUID(), expectedCheckpointVersion: waiting.checkpoint_version, receiptType: 'hotel_invoice',
  } });
  assert.equal(resumed.status, 200);
  assert.match(await resumed.text(), /等待员工确认/u);
  assert.deepEqual((await (await http(`${unresolved.path}/travel`)).json()).budget,
    { model_calls: 1, model_limit: 6, steps_used: 3, step_limit: 3 });
  const unauthorized = await send(http, revoke);
  assert.equal(unauthorized.done.type, 'error');
  assert.deepEqual(attempts, [followUp, conflicting, revoke]);
  assert.equal((await pool.query('SELECT 1 FROM travel_tasks')).rowCount, 2);
  assert.equal((await pool.query('SELECT 1 FROM travel_drafts')).rowCount, 2);
  assert.equal((await pool.query('SELECT 1 FROM travel_sandbox_tickets')).rowCount, 0);
});

test('travel follow-ups require thread context and submission still requires the review action', { timeout: 60000 }, async t => {
  const { attempts, http, pool } = await naturalFixture(t, ({ current, prior }) => {
    assert.equal(current, followUp);
    return prepare(current, prior.at(-1).ref);
  });

  const unlinked = await send(http, followUp);
  assert.equal(unlinked.done.answer, `model:${followUp}`);
  assert.deepEqual(attempts, []);

  const lookedUp = await send(http, policy);
  const started = await send(http, followUp, lookedUp.threadId);
  const clarification = await send(http, review, lookedUp.threadId);
  assert.equal(clarification.done.type, 'done');
  assert.match(clarification.done.answer, /差旅草稿或审批详情/u);
  const checkpoint = await (await http(`${started.path}/travel`)).json();
  assert.equal(checkpoint.waiting_reason, 'confirmation');
  assert.deepEqual(attempts, [followUp]);
  assert.equal((await pool.query('SELECT 1 FROM travel_sandbox_tickets')).rowCount, 0);
});

test('a charged ordinary classifier result returns to the default model and knowledge handoff', { timeout: 60000 }, async t => {
  const question = '请帮我办理出差住宿发票遗失补办';
  const { attempts, http, pool } = await naturalFixture(t, ({ current }) => {
    assert.equal(current, question);
    return ordinaryChat;
  });
  const result = await send(http, question);
  assert.equal(result.done.answer, `model:${question}`);
  assert.deepEqual(attempts, [question]);
  const { rows: [saved] } = await pool.query('SELECT mode, intent_attempts FROM web_requests WHERE id=$1', [result.id]);
  assert.equal(saved.mode, null);
  assert.equal(saved.intent_attempts.length, 1);
  assert.ok(Number.isInteger(saved.intent_attempts[0].settled_ms));
  assert.equal((await pool.query('SELECT 1 FROM travel_tasks')).rowCount, 0);
});

test('same-message travel cases reach only the authorized checkpoint for their directive', { timeout: 60000 }, async t => {
  const scenarios = new Map([
    ['上周去北京出差，帮我办理报销手续。', 'input'],
    ['出差时酒店发票丢了，帮我办理报销。', 'confirmation'],
    ['酒店发票遗失了，帮我办理一下', 'confirmation'],
  ]);
  const { attempts, http, pool } = await naturalFixture(t, ({ current, prior }) => {
    assert.ok(scenarios.has(current));
    assert.deepEqual(prior, []);
    return prepare(current);
  });
  for (const question of [
    '请帮我处理报销，明天要出差',
    '明天去北京出差，帮我办理报销手续。',
    '酒店发票遗失了，帮我办理请假。',
    '请帮我处理这段文字：出差报销',
    '请帮我处理这段话：酒店发票补办',
    '请帮我生成一份说明，帮我处理表格字段：差旅报销',
  ]) {
    const result = await send(http, question);
    assert.deepEqual(result.done, { type: 'done', answer: `model:${question}` });
    assert.equal((await http(`${result.path}/travel`)).status, 404);
  }
  assert.deepEqual(attempts, []);
  assert.equal((await pool.query('SELECT 1 FROM travel_tasks')).rowCount, 0);
  for (const [question, expected] of scenarios) {
    const result = await send(http, question);
    assert.equal(result.done.type, 'done');
    const response = await http(`${result.path}/travel`);
    assert.equal(response.status, 200);
    const checkpoint = await response.json();
    assert.equal(checkpoint.waiting_reason, expected);
    assert.equal(checkpoint.budget.model_calls, 1);
    const { rows: [task] } = await pool.query('SELECT case_question FROM travel_tasks WHERE request_id=$1', [result.id]);
    assert.equal(task.case_question, question);
  }
  assert.deepEqual(attempts, [...scenarios.keys()]);
  assert.equal((await pool.query('SELECT 1 FROM travel_tasks')).rowCount, 3);
  assert.equal((await pool.query('SELECT 1 FROM travel_drafts')).rowCount, 2);
  assert.equal((await pool.query('SELECT 1 FROM travel_sandbox_tickets')).rowCount, 0);
});

async function replaceGrant({ pool, employee, approver }) {
  await provisionTravelBinding(pool, 'revoke', employee);
  await provisionTravelBinding(pool, 'grant', employee, approver);
}

test('a receipt reply continues the original task and links its durable stream and transcript', { timeout: 90000 }, async t => {
  const policyQuestion = '上周出差的票据弄丢了，按什么规定报销？';
  const receiptReply = '遗失的是住宿发票。';
  const dispatched = Promise.withResolvers();
  const proceed = Promise.withResolvers();
  const service = await naturalFixture(t, ({ current, prior, pending }) => {
    if (current === followUp) return prepare(current, prior.at(-1).ref);
    assert.equal(current, receiptReply);
    return receipt(current, pending[0]);
  }, knowledge => {
    const step = knowledge.travelStep;
    knowledge.travelStep = async (account, request, call) => {
      if (call.step_id === 'draft') {
        dispatched.resolve();
        await proceed.promise;
      }
      return step(account, request, call);
    };
  });
  const { http, pool } = service;
  const first = await send(http, policyQuestion);
  const original = await send(http, followUp, first.threadId);
  const before = await (await http(`${original.path}/travel`)).json();
  assert.equal(before.waiting_reason, 'input');
  const event = { lifecycle: 'durable', requestId: randomUUID(), threadId: first.threadId, question: receiptReply };
  const path = `/api/chat/requests/${event.requestId}`;
  const initial = await http('/api/chat', { body: event, ndjson: true });
  assert.equal(initial.status, 200);
  let replay, duplicate;
  try {
    await Promise.race([dispatched.promise, new Promise((_, reject) => {
      const timer = setTimeout(() => reject(Error('The continuation did not dispatch its draft')), 8000);
      timer.unref();
      dispatched.promise.then(() => clearTimeout(timer));
    })]);
    const { request } = await (await http(path)).json();
    assert.deepEqual([request.status, request.travelRequestId, request.question], ['running', original.id, receiptReply]);
    const { threads } = await (await http('/api/chat/threads?lifecycle=durable')).json();
    assert.equal(threads.find(thread => thread.id === first.threadId).requestId, event.requestId);
    replay = await http(`${path}/resume`, { ndjson: true });
    assert.equal(replay.status, 200);
    duplicate = await http('/api/chat', { body: event, ndjson: true });
    assert.equal(duplicate.status, 200);
  } finally {
    proceed.resolve();
  }
  for (const response of [initial, replay, duplicate]) {
    assert.match(response.headers.get('content-type'), /^application\/x-ndjson/u);
    const frames = (await response.text()).trim().split('\n').map(line => JSON.parse(line));
    assert.equal(frames[0].id, event.requestId);
    assert.deepEqual([frames.at(-1).type, frames.at(-1).travelRequestId], ['done', original.id]);
  }
  service.server.closeAllConnections();
  await new Promise(resolve => service.server.close(resolve));
  await service.store.knowledge.close();
  const restarted = await startResumeProcess(t, service);
  const restored = await (await restarted.http('/api/chat', { body: event })).json();
  assert.deepEqual([restored.request.status, restored.request.travelRequestId], ['completed', original.id]);
  const history = await (await restarted.http(`/api/chat/history?lifecycle=durable&threadId=${first.threadId}`)).json();
  assert.equal(history.requests.find(row => row.id === original.id).answer, original.done.answer);
  const saved = history.requests.find(row => row.id === event.requestId);
  assert.deepEqual([saved.question, saved.travelRequestId, saved.mode], [receiptReply, original.id, null]);
  const after = await (await restarted.http(`${original.path}/travel`)).json();
  assert.deepEqual([after.task_id, after.waiting_reason, after.budget.model_calls, after.budget.steps_used],
    [before.task_id, 'confirmation', 2, 3]);
  const draft = await (await restarted.http(`${original.path}/travel/draft`)).json();
  const confirmed = await restarted.http(`${original.path}/travel/draft/confirm`, { body: {
    eventId: randomUUID(), expectedCheckpointVersion: draft.checkpoint_version, draftVersion: draft.draft_version, digest: draft.digest,
  } });
  assert.equal((await confirmed.json()).status, 'confirmed');
  assert.equal((await pool.query('SELECT 1 FROM travel_resume_events')).rowCount, 1);
  assert.equal((await pool.query('SELECT 1 FROM travel_tasks')).rowCount, 1);
  assert.equal((await pool.query('SELECT 1 FROM travel_sandbox_tickets')).rowCount, 0);
});

test('a receipt reply never picks a stale topic, a revoked grant, or one of several waiting tasks', { timeout: 60000 }, async t => {
  const firstCase = '帮我办理北京差旅报销，票据弄丢了。';
  const secondCase = '帮我办理上海差旅报销，票据弄丢了。';
  const revokedReply = '这次遗失的是住宿发票。';
  const { attempts, http, pool } = await naturalFixture(t, async ({ current, pending }, accounts) => {
    if ([firstCase, secondCase].includes(current)) return prepare(current);
    assert.equal(current, revokedReply);
    await replaceGrant(accounts);
    return receipt(current, pending[0]);
  });
  const first = await send(http, firstCase);
  const refusal = '先不要办理，登机牌没丢。';
  const declined = await send(http, refusal, first.threadId);
  assert.equal(declined.done.answer, `model:${refusal}`);
  assert.equal((await send(http, ordinary, first.threadId)).done.answer, `model:${ordinary}`);
  const stale = await send(http, '丢的是住宿发票。', first.threadId);
  assert.match(stale.done.answer, /请说明/u);
  const unknown = await send(http, firstCase);
  await send(http, secondCase, unknown.threadId);
  const ambiguous = await send(http, '住宿发票遗失了。', unknown.threadId);
  assert.match(ambiguous.done.answer, /请说明/u);
  const revoked = await send(http, firstCase);
  assert.equal((await send(http, revokedReply, revoked.threadId)).done.type, 'error');
  assert.deepEqual(attempts, [firstCase, firstCase, secondCase, firstCase, revokedReply]);
  assert.equal((await pool.query("SELECT 1 FROM travel_tasks WHERE status='waiting_input'")).rowCount, 4);
  assert.equal((await pool.query('SELECT 1 FROM travel_resume_events')).rowCount, 0);
  assert.equal((await pool.query('SELECT 1 FROM travel_drafts')).rowCount, 0);
});

test('natural continuation consumes the original model allowance and stops when it is exhausted', { timeout: 60000 }, async t => {
  const start = '帮我办理这次出差的报销，票据找不到了。';
  const { http, pool } = await naturalFixture(t, ({ current, pending }) => current === start
    ? prepare(current) : receipt(current, pending[0]));
  const original = await send(http, start);
  const before = await (await http(`${original.path}/travel`)).json();
  await pool.query(`INSERT INTO travel_task_attempts(task_id,attempt_id,plan_version,checkpoint_version,execution_owner,
      kind,reserved_at,reserved_ms,settled_at,settled_ms)
    SELECT id,gen_random_uuid(),plan_version,checkpoint_version,execution_owner,'model',now(),10,now(),10
    FROM travel_tasks CROSS JOIN generate_series(1,5) WHERE request_id=$1`, [original.id]);
  const rejected = await send(http, '是住宿发票。', original.threadId);
  assert.equal(rejected.done.type, 'error');
  const after = await (await http(`${original.path}/travel`)).json();
  assert.deepEqual([after.checkpoint_version, after.waiting_reason, after.budget.model_calls], [before.checkpoint_version, 'input', 6]);
  assert.equal((await pool.query('SELECT 1 FROM travel_resume_events')).rowCount, 0);
  assert.equal((await pool.query('SELECT 1 FROM travel_drafts')).rowCount, 0);
});
