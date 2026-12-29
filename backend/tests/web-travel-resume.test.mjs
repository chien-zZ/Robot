import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { responder } from '../reply.mjs';
import { readTravelAttemptBudget, settleTravelAttempt } from '../travel-attempt-budget.mjs';
import { provisionTravelBinding } from '../travel-bindings.mjs';
import { lockWebAccount } from '../web-requests.mjs';
import { draftProposal } from './travel-proposal-fixture.mjs';
import { startResumeProcess, travelWorker } from './travel-resume-fixture.mjs';
import { fixture } from './web-lifecycle-fixture.mjs';

async function openWorker(t, directory, pool) {
  const knowledge = travelWorker(pool, directory);
  t.after(() => knowledge.close());
  const document = randomUUID().replaceAll('-', '');
  const policy = '住宿费发票遗失的，须提供书面情况说明和加盖发票专用章的发票复印件。';
  await pool.query(`INSERT INTO documents(id,workspace,owner,visibility,acl_scope,filename,digest,original)
    VALUES ($1,'travel-web','policy-editor','workspace','','差旅制度.md',$1,$2)`, [document, Buffer.from(policy)]);
  await pool.query(`INSERT INTO chunks(document_id,ordinal,text,terms) VALUES ($1,1,$2,ARRAY['遗失','报销'])`, [document, policy]);
  return knowledge;
}

async function send(http, url, body) {
  return readEvents(await http(url, { body, ndjson: true }));
}

async function readEvents(response) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^application\/x-ndjson/u);
  return (await response.text()).trim().split('\n').map(line => JSON.parse(line));
}

async function resumeFixture(t) {
  const base = 'https://travel-resume-fixture.invalid/v1';
  const originalFetch = globalThis.fetch;
  let modelCalls = 0;
  t.mock.method(globalThis, 'fetch', (url, ...args) => {
    if (url !== base + '/chat/completions') return originalFetch(url, ...args);
    modelCalls++;
    const question = JSON.parse(args[0].body).messages.at(-1).content;
    const proposal = question.includes('登机牌') ? draftProposal() : { goal: 'clarification', missing: 'receipt_type' };
    return Response.json({ choices: [{ message: { content: JSON.stringify(proposal) } }] });
  });
  let directory, employee, approver;
  const service = await fixture(t, async (root, store, alice, bob) => {
    directory = root;
    employee = alice;
    approver = bob;
    await provisionTravelBinding(store.pool, 'grant', employee, approver);
    store.knowledge = await openWorker(t, directory, store.pool);
    store.answer = (settings, ...args) => responder({ reply: settings }, { base, model: 'fixture' })(...args);
  }, { databaseAuth: true, tracing: false });
  async function stopOriginal() {
    service.server.closeAllConnections();
    await new Promise(resolve => service.server.close(resolve));
    await service.store.knowledge.close();
  }
  return { ...service, directory, employee, approver, stopOriginal, modelCalls: () => modelCalls };
}

async function readCheckpoint(http, pause) {
  const response = await http(`${pause.requestUrl}/travel`);
  assert.equal(response.status, 200);
  return response.json();
}

async function pauseTravel(http, classified = false) {
  const detail = classified ? '酒店发票弄丢了，登机牌丢了' : '票据弄丢了';
  const question = `帮我处理一下上周去北京出差的报销，${detail}。`;
  const requestId = randomUUID();
  const requestUrl = `/api/chat/requests/${requestId}`;
  const initial = await send(http, '/api/chat', { lifecycle: 'durable', mode: 'travel_draft', requestId, question });
  assert.match(initial.at(-1).answer, /请说明遗失/u);
  const before = await readCheckpoint(http, { requestUrl });
  assert.equal(before.waiting_reason, 'input');
  assert.equal(before.budget.steps_used, Number(classified));
  const event = { eventId: randomUUID(), expectedCheckpointVersion: before.checkpoint_version, receiptType: 'hotel_invoice' };
  return { requestId, requestUrl, resumeUrl: `${requestUrl}/travel/resume`, initial, before, event, question };
}

async function toolAttempts(pool, taskId) {
  const { rows } = await pool.query(`SELECT attempt_id,step_id,operation_key,plan_version,checkpoint_version,execution_owner,
      settled_at,settled_ms,reserved_ms,xmin::text AS row_version
    FROM travel_task_attempts WHERE task_id=$1 AND kind='tool' ORDER BY plan_version,checkpoint_version`, [taskId]);
  return rows;
}

async function assertDraftResume(http, pool, pause, events, event, earlierAttempts) {
  assert.deepEqual(events[0], pause.initial[0]);
  assert.match(events.at(-1).answer, /等待员工确认。工单尚未提交。/u);
  assert.match(events.at(-1).answer, /发票复印件/u);
  const after = await readCheckpoint(http, pause);
  assert.deepEqual([after.task_id, after.plan_version, after.waiting_reason], [pause.before.task_id, 2, 'confirmation']);
  assert.equal(after.draft_status, 'draft');
  assert.match(after.draft_number, /^TRD-/u);
  assert.deepEqual(after.budget, { ...pause.before.budget, steps_used: 3 });
  assert.deepEqual(after.steps.map(({ step_id }) => step_id), ['classify', 'evidence', 'draft']);
  assert.equal(after.steps[0].outcome, 'classified');
  const attempts = await toolAttempts(pool, after.task_id);
  assert.deepEqual(attempts.filter(row => row.plan_version === 1), earlierAttempts);
  const remaining = earlierAttempts.length ? ['evidence', 'draft'] : ['classify', 'evidence', 'draft'];
  assert.deepEqual(attempts.filter(row => row.plan_version === 2).map(row => row.step_id), remaining);
  const steps = await pool.query(`SELECT step_id,attempt_id,operation_key FROM travel_task_steps WHERE task_id=$1
    ORDER BY array_position(ARRAY['classify','evidence','draft'],step_id)`, [after.task_id]);
  assert.deepEqual(steps.rows, attempts.map(({ step_id, attempt_id, operation_key }) => ({ step_id, attempt_id, operation_key })));

  const { request } = await (await http(pause.resumeUrl, { body: event })).json();
  const accepted = await pool.query('SELECT event_id FROM travel_resume_events WHERE task_id=$1', [after.task_id]);
  assert.deepEqual(accepted.rows, [{ event_id: event.eventId }]);
  assert.deepEqual([request.id, request.threadId, request.question], [pause.requestId, pause.initial[0].threadId, pause.question]);
  assert.equal((await http(pause.resumeUrl, { body: { ...event, receiptType: 'boarding_pass' } })).status, 409);
  const afterConfirmation = { ...event, eventId: randomUUID(), expectedCheckpointVersion: after.checkpoint_version };
  assert.equal((await http(pause.resumeUrl, { body: afterConfirmation })).status, 409);
  assert.deepEqual(await toolAttempts(pool, after.task_id), attempts);
}

async function assertRevokedSessionReplay(service, { http }, pause, event) {
  const { pool, employee } = service;
  const lock = await pool.connect();
  let replay;
  try {
    await lock.query('BEGIN');
    await lockWebAccount(lock, employee);
    replay = http(pause.resumeUrl, { body: event });
    const timeout = AbortSignal.timeout(8000);
    for (;;) {
      const { rows: [row] } = await pool.query(`SELECT EXISTS (SELECT 1 FROM pg_locks
        WHERE locktype='advisory' AND NOT granted AND $1=ANY(pg_blocking_pids(pid))) AS waiting`, [lock.processID]);
      if (row.waiting) break;
      await delay(20, undefined, { signal: timeout });
    }
    assert.equal((await http('/api/logout', { body: {} })).status, 200);
  } finally {
    await lock.query('ROLLBACK');
    lock.release();
  }
  assert.equal((await replay).status, 401);
}

test('new web processes resume both clarification paths and elect one event across concurrent HTTP requests', { timeout: 45000 }, async t => {
  const service = await resumeFixture(t);
  const { pool } = service;
  const proposal = await pauseTravel(service.http);
  const classified = await pauseTravel(service.http, true);
  assert.equal((await service.http(proposal.resumeUrl, { body: proposal.event, foreign: true })).status, 404);
  await service.stopOriginal();
  const first = await startResumeProcess(t, service);
  const second = await startResumeProcess(t, service);
  assert.notEqual(first.pid, second.pid);
  const connected = await Promise.all([first.http(proposal.requestUrl), second.http(proposal.requestUrl)]);
  assert.deepEqual(connected.map(response => response.status), [200, 200]);
  await Promise.all(connected.map(response => response.text()));

  const competing = [proposal.event, { ...proposal.event, eventId: randomUUID() }];
  const race = await Promise.all([first, second].map(({ http }, i) => http(proposal.resumeUrl, { body: competing[i], ndjson: true })));
  assert.deepEqual(race.map(response => response.status).sort(), [200, 409]);
  const winner = race.findIndex(response => response.ok);
  await race[1 - winner].text();
  await assertDraftResume(first.http, pool, proposal, await readEvents(race[winner]), competing[winner], []);

  const prior = await readTravelAttemptBudget(pool, classified.before.task_id);
  await pool.query(`UPDATE travel_task_attempts SET reserved_at=reserved_at-interval '1 day', settled_at=settled_at-interval '1 day'
    WHERE task_id=$1`, [classified.before.task_id]);
  await pool.query('UPDATE web_requests SET created_at=$2,updated_at=$2 WHERE id=$1',
    [classified.requestId, new Date(Date.now() - 86400000).toISOString()]);
  await pool.query("UPDATE travel_tasks SET execution_expires_at=execution_expires_at-interval '1 day' WHERE id=$1",
    [classified.before.task_id]);
  assert.deepEqual(await readTravelAttemptBudget(pool, classified.before.task_id), prior);
  const earlier = await toolAttempts(pool, classified.before.task_id);
  const repeat = await Promise.all([first, second].map(({ http }) => http(classified.resumeUrl, { body: classified.event, ndjson: true })));
  assert.deepEqual(repeat.map(response => response.status), [200, 200]);
  const streamed = repeat.find(response => response.headers.get('content-type').startsWith('application/x-ndjson'));
  assert.ok(streamed);
  await assertDraftResume(second.http, pool, classified, await readEvents(streamed), classified.event, earlier);
  for (const response of repeat.filter(response => response !== streamed)) await response.text();
  await assertRevokedSessionReplay(service, first, classified, classified.event);
  assert.equal((await second.http(classified.resumeUrl, { body: classified.event })).status, 200);

  assert.equal(service.modelCalls(), 2);
  for (const table of ['web_requests', 'travel_tasks', 'travel_resume_events', 'travel_drafts']) {
    assert.equal((await pool.query(`SELECT 1 FROM ${table}`)).rowCount, 2);
  }
  assert.equal((await pool.query('SELECT 1 FROM conversation_turns')).rowCount, 0);
  assert.equal((await pool.query('SELECT 1 FROM travel_sandbox_tickets')).rowCount, 0);
});

test('a fresh web process rejects stale, exhausted and revoked resumes and rechecks signed evidence', { timeout: 45000 }, async t => {
  const service = await resumeFixture(t);
  const { pool, employee, approver } = service;
  const revoked = await pauseTravel(service.http);
  const exhausted = await pauseTravel(service.http, true);
  const changed = await pauseTravel(service.http);
  await service.stopOriginal();
  const { http } = await startResumeProcess(t, service, { requestId: changed.requestId, action: 'change-evidence' });

  const stale = { ...revoked.event, expectedCheckpointVersion: revoked.before.checkpoint_version + 1 };
  assert.equal((await http(revoked.resumeUrl, { body: stale })).status, 409);
  assert.deepEqual(await readCheckpoint(http, revoked), revoked.before);

  await pool.query('UPDATE travel_tasks SET budget_tool_limit=2 WHERE id=$1', [exhausted.before.task_id]);
  const limited = await readCheckpoint(http, exhausted);
  assert.equal((await http(exhausted.resumeUrl, { body: exhausted.event })).status, 409);
  assert.deepEqual(await readCheckpoint(http, exhausted), limited);
  const charged = await readTravelAttemptBudget(pool, exhausted.before.task_id);
  assert.ok(charged.activeMs > 0);
  await pool.query('UPDATE travel_tasks SET budget_tool_limit=$2,budget_active_limit_ms=$3 WHERE id=$1',
    [exhausted.before.task_id, exhausted.before.budget.step_limit, charged.activeMs]);
  assert.equal((await http(exhausted.resumeUrl, { body: exhausted.event })).status, 409);
  await pool.query(`UPDATE travel_tasks SET budget=$2,budget_model_limit=NULL,budget_tool_limit=NULL,budget_active_limit_ms=NULL WHERE id=$1`,
    [exhausted.before.task_id, exhausted.before.budget]);
  assert.equal((await http(exhausted.resumeUrl, { body: exhausted.event })).status, 409);
  assert.deepEqual(await readCheckpoint(http, exhausted), exhausted.before);

  const events = await send(http, changed.resumeUrl, changed.event);
  assert.match(events.at(-1).answer, /本次没有生成草稿/u);
  const blocked = await readCheckpoint(http, changed);
  assert.deepEqual([blocked.status, blocked.stop_reason, blocked.draft_number], ['blocked', 'missing_policy_evidence', null]);
  const attempts = await toolAttempts(pool, changed.before.task_id);
  assert.deepEqual(attempts.map(row => row.step_id), ['classify', 'evidence', 'draft']);
  assert.ok(attempts.every(row => row.settled_ms !== null));

  await provisionTravelBinding(pool, 'revoke', employee);
  assert.equal((await http(revoked.resumeUrl, { body: revoked.event })).status, 404);
  assert.equal((await http(changed.resumeUrl, { body: changed.event })).status, 404);
  await provisionTravelBinding(pool, 'grant', employee, approver);
  assert.equal((await http(revoked.resumeUrl, { body: revoked.event })).status, 404);
  assert.equal((await http(changed.resumeUrl, { body: changed.event })).status, 404);
  assert.deepEqual(await toolAttempts(pool, revoked.before.task_id), []);
  assert.equal((await pool.query('SELECT 1 FROM travel_resume_events')).rowCount, 1);
  assert.equal((await pool.query('SELECT 1 FROM travel_drafts')).rowCount, 0);
  assert.equal((await pool.query('SELECT 1 FROM travel_sandbox_tickets')).rowCount, 0);
});

for (const committed of [false, true]) {
  const phase = committed ? 'after draft commit' : 'before draft dispatch';
  test(`a killed web process ${phase} retains the draft charge without replay`, { timeout: 45000 }, async t => {
    await assertInterruptedDraft(t, committed);
  });
}

async function assertInterruptedDraft(t, committed) {
  const service = await resumeFixture(t);
  const { pool } = service;
  const pause = await pauseTravel(service.http);
  await service.stopOriginal();
  const action = committed ? 'interrupt-after-commit' : 'interrupt';
  const writer = await startResumeProcess(t, service, { requestId: pause.requestId, action });
  const observed = writer.observingDraft();
  const response = send(writer.http, pause.resumeUrl, pause.event).then(events => ({ events }), error => ({ error }));
  const [interrupted] = await observed;
  assert.equal(interrupted.requestId, pause.requestId);
  const frozen = await readCheckpoint(writer.http, pause);
  assert.equal(frozen.waiting_reason, committed ? 'confirmation' : 'reconciliation');
  assert.equal(frozen.draft_number, interrupted.draftNumber);
  if (committed) assert.match(interrupted.draftNumber, /^TRD-/u);
  else assert.equal(interrupted.draftNumber, null);
  const attempts = await toolAttempts(pool, frozen.task_id);
  const [pending] = attempts.filter(row => row.settled_ms === null);
  assert.deepEqual([pending.step_id, pending.attempt_id], ['draft', interrupted.attemptId]);
  const budget = await readTravelAttemptBudget(pool, frozen.task_id);
  assert.deepEqual([budget.toolCalls, budget.outstanding], [3, 1]);
  assert.ok(budget.activeMs >= pending.reserved_ms);
  await writer.kill();
  assert.ok((await response).error instanceof Error);

  const restarted = await startResumeProcess(t, service);
  assert.deepEqual(await readCheckpoint(restarted.http, pause), frozen);
  const replay = await restarted.http(pause.resumeUrl, { body: pause.event });
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).request.status, 'running');
  await pool.query("UPDATE travel_tasks SET execution_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [frozen.task_id]);
  assert.deepEqual(await readCheckpoint(restarted.http, pause), frozen);
  const status = await restarted.http(pause.requestUrl);
  assert.equal(status.status, 200);
  assert.equal((await status.json()).request.status, 'interrupted');
  const afterExpiry = await restarted.http(pause.resumeUrl, { body: pause.event });
  assert.equal(afterExpiry.status, 200);
  assert.equal((await afterExpiry.json()).request.status, 'interrupted');
  const newEvent = { ...pause.event, eventId: randomUUID(), expectedCheckpointVersion: frozen.checkpoint_version };
  assert.equal((await restarted.http(pause.resumeUrl, { body: newEvent })).status, 409);
  const evidence = attempts.find(row => row.step_id === 'evidence');
  const identity = { taskId: frozen.task_id, attemptId: evidence.attempt_id, planVersion: evidence.plan_version,
    checkpointVersion: evidence.checkpoint_version, owner: evidence.execution_owner };
  assert.deepEqual(await Promise.all([settleTravelAttempt(pool, identity), settleTravelAttempt(pool, identity)]),
    [{ settledMs: evidence.settled_ms }, { settledMs: evidence.settled_ms }]);
  assert.deepEqual(await toolAttempts(pool, frozen.task_id), attempts);
  assert.deepEqual(await readTravelAttemptBudget(pool, frozen.task_id), budget);
  assert.equal((await pool.query('SELECT 1 FROM travel_resume_events')).rowCount, 1);
  assert.equal((await pool.query('SELECT 1 FROM travel_drafts')).rowCount, Number(committed));
  assert.equal((await pool.query('SELECT 1 FROM travel_sandbox_tickets')).rowCount, 0);
}
