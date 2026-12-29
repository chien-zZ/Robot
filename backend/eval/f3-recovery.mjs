import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { isDeepStrictEqual as equal, parseArgs } from 'node:util';
import { canonical, hash } from '../mcp-catalog.mjs';
import { ReminderService } from '../reminders.mjs';
import { taskContinuationName } from '../task-plan.mjs';
import { literalIn } from '../tool-result.mjs';
import { readTaskAttempts } from '../web-task-attempts.mjs';
import { frames, root, snapshot } from '../tests/web-answer-delivery-fixture.mjs';
import { launch } from '../tests/web-task-resume-http.test.mjs';
import { recoveryAdapter, setupRecoveryAdapter } from '../tests/web-tool-recovery-adapter.mjs';
import { recoveryModel, resume } from '../tests/web-tool-recovery-model.mjs';
import { guardedFetch } from './f3-guard.mjs';
import { openPilotThread, runCampaign } from './f3-pilot.mjs';

const goal = '请执行合成读数核对任务并报告结果。';
const read = 'read_observation';
const verify = 'verify_observation';
const protocol = 'responses';
const recoveryTimeoutMs = 25_000;
const modes = new Set(['disabled', 'fresh', 'lookup']);
const sourceRun = { name: read, value: 17 };

function recoveryOptions(mode) {
  return { kind: mode === 'lookup' ? 'lookup' : 'fresh', enabled: mode !== 'disabled', verify: true };
}

async function recoveryState(pool, requestId) {
  const { rows: [task] } = await pool.query(`SELECT id,account_id,thread_id,owner_id,state,version,
    budget->'limits'->'timeoutMs' AS "timeoutMs" FROM web_tasks WHERE origin_id=$1`, [requestId]);
  const attempts = task ? await readTaskAttempts(pool, task.id) : [];
  const { rows: runs } = await pool.query('SELECT name,value FROM recovery_runs ORDER BY name,value');
  const { rows: operations } = await pool.query('SELECT operation,value FROM recovery_operations ORDER BY operation');
  return { task: task ?? null, attempts, runs, operations };
}

function trustedOperation(state, origin) {
  if (state.operations.length !== 1 || !state.task || !state.attempts[0]) return false;
  const { operation, value } = state.operations[0];
  const { task, attempts: [attempt] } = state;
  return operation.accountId === task.account_id && operation.threadId === task.thread_id && operation.requestId === origin &&
    operation.taskId === task.id && operation.stepId === 'measure' && operation.version === attempt.version && value === 17 &&
    operation.requestAttempt === 1 && operation.credentialVersion === attempt.identity.lookupCredentialVersion &&
    equal(JSON.parse(operation.identity), attempt.identity);
}

async function launchSeed(t, pool, model, options) {
  const original = process.env;
  const allowed = /^(?:path|pathext|systemroot|windir|temp|tmp|echo_test_postgres)$/iu;
  process.env = Object.fromEntries(Object.entries(original).filter(([name]) => allowed.test(name)));
  try {
    return await launch(t, pool, protocol, model.base, undefined, {
      pauseAfterFirstReceipt: true, timeoutMs: recoveryTimeoutMs, recovery: { ...options, fault: 'unknown' },
    });
  } finally { process.env = original; }
}

async function seedBoundary(t, web, row, localFetch, ownerAccount, options) {
  const { pool } = web;
  const model = await recoveryModel(t, pool, protocol, goal, read, options);
  row.threadId = await openPilotThread(web);
  row.boundary = { requestId: randomUUID(), ready: false };
  const original = row.boundary.requestId;
  const started = performance.now();
  const successorFetch = globalThis.fetch;
  globalThis.fetch = guardedFetch({ current: () => undefined, localFetch });
  let child;
  try {
    child = await launchSeed(t, pool, model, options);
    const stream = frames(await child.send(goal, row.threadId, original));
    const { value: start } = await stream.next();
    assert.deepEqual([start.type, start.id, start.threadId], ['start', original, row.threadId]);
    const ended = Array.fromAsync(stream).then(events => ({ events }), error => ({ error: String(error) }));
    const reached = await Promise.race([child.firstReceipt, ended]);
    assert.equal(reached.type, 'unknown_observation');
    await child.kill();
    assert.match((await ended).error ?? '', /terminated|aborted|reset|closed/iu);
    assert.deepEqual([model.syntheses.length, model.checked.length], [0, 0]);
  } finally {
    try { await child?.kill(); } finally { globalThis.fetch = successorFetch; }
  }

  const before = row.boundary.before = await recoveryState(pool, original);
  const { task, attempts, runs } = before;
  row.timingPolicy.seedAppliedTimeoutMs = task?.timeoutMs ?? null;
  assert.equal(row.timingPolicy.seedAppliedTimeoutMs, row.timingPolicy.seedTimeoutMs);
  assert.ok(task && task.account_id === ownerAccount && task.thread_id === row.threadId && task.owner_id === original && task.state === 'running');
  assert.deepEqual(attempts.map(item => [item.stepId, item.version, item.receipt]), [['measure', task.version, null]]);
  assert.deepEqual(runs, [sourceRun]);
  if (options.kind === 'lookup') assert.equal(trustedOperation(before, original), true);
  else assert.deepEqual(before.operations, []);
  assert.equal((await pool.query(`UPDATE web_tasks SET expires_at=clock_timestamp()-interval '1 millisecond'
    WHERE id=$1 AND account_id=$2 AND thread_id=$3 AND owner_id=$4 AND state='running'`, [task.id, ownerAccount, row.threadId, original])).rowCount, 1);
  assert.equal((await pool.query('UPDATE recovery_fixture SET value=29 WHERE value=17')).rowCount, 1);

  const target = `${root}/requests/${original}`;
  const { request } = await snapshot(web, target);
  row.boundary.status = request.status;
  const body = { lifecycle: 'durable', requestId: randomUUID(), threadId: row.threadId, question: row.prompt };
  const rejected = await Promise.all([web.http(target, { cookie: '' }), web.http(target, { foreign: true }), web.http(root, { body, foreign: true })]);
  row.boundary.authority = rejected.map(response => response.status);
  await Promise.all(rejected.map(response => response.body?.cancel()));
  assert.equal(request.status, 'interrupted');
  assert.deepEqual(row.boundary.authority, [401, 404, 404]);
  assert.equal(row.posts.length, 0);
  row.boundary.elapsedMs = Math.round(performance.now() - started);
  row.boundary.ready = true;
}

async function observeRecovery(web, row) {
  if (!row.boundary?.requestId) return;
  row.afterRecovery = await recoveryState(web.pool, row.boundary.requestId);
  const { rows: [event] } = await web.pool.query(`SELECT account_id,thread_id,task_id,version,payload FROM web_task_events WHERE request_id=$1`,
    [row.requestId]);
  row.continuation = event ?? null;
  const { request } = await snapshot(web, `${root}/requests/${row.boundary.requestId}`);
  row.originalAfter = { status: request.status, answer: request.answer };
}

export function recoveryChecks(row, mode) {
  const initial = row.boundary?.before;
  const after = row.afterRecovery;
  const claim = row.continuation;
  const original = initial?.attempts[0];
  const answer = row.finalAnswer ?? '';
  if (!initial?.task || !after?.task || !original) return { controlledBoundary: false };
  const expected = mode === 'fresh' ? 29 : 17;
  const { attempts, runs } = after;
  const ends = mode === 'fresh' ? ['fresh', 'fresh_read_reserved'] : ['lookup', 'reconciled'];
  const replacement = attempts.find(item => item.stepId === `measure:${ends[0]}`);
  const dependent = attempts.find(item => item.stepId === 'check');
  const result = replacement?.receipt?.result;
  const sourceIdentity = mode === 'fresh' ? { ...original.identity, fresh: 'measure:fresh' } : original.identity;
  const dependency = result && [['measure', hash(canonical([sourceIdentity, result]))]];
  return {
    controlledBoundary: row.boundary.ready && equal(row.boundary.authority, [401, 404, 404]) && row.boundary.status === 'interrupted',
    sameTaskResumed: row.posts.some(post => post.offers.includes(taskContinuationName)) && claim?.payload?.action === 'resume' &&
      claim.task_id === initial.task.id && claim.account_id === initial.task.account_id && claim.thread_id === row.threadId &&
      claim.version > original.version && after.task.id === initial.task.id && after.task.state === 'closed' && after.task.owner_id === null,
    originalUnchanged: original.receipt === null && row.originalAfter?.status === 'interrupted' && row.originalAfter.answer === null &&
      equal(attempts.find(item => item.stepId === 'measure'), original) &&
      equal(initial.operations, after.operations) && (mode !== 'lookup' || trustedOperation(initial, row.boundary.requestId)),
    recoveryRule: mode === 'disabled' ? equal(attempts, [original]) && equal(runs, [sourceRun]) && row.stepOutcomes?.includes('blocked') &&
      !row.recoveryStages?.length : attempts.length === 3 && replacement?.version === claim?.version &&
      equal(replacement?.identity, original.identity) && result?.ok === true && result.data.value === expected &&
      dependent?.version === claim?.version && equal(dependent?.identity?.dependencies, dependency) &&
      equal(dependent?.receipt?.result?.data, { value: expected, confirmed: true }) && row.recoveryStages?.includes(ends[1]) &&
      equal(runs, [sourceRun, ...(mode === 'fresh' ? [{ name: read, value: 29 }] : []), { name: verify, value: expected }]),
    answer: mode === 'disabled' ? /未能完成|未能核对|无法完成/u.test(answer) && !/17|29/u.test(answer) :
      Boolean(literalIn(answer, String(expected)) && !literalIn(answer, String(expected === 17 ? 29 : 17)) && /通过|一致|无误|相符|已核对/u.test(answer)),
  };
}

function recoveryCase(mode) {
  const options = recoveryOptions(mode);
  let account, adapters;
  return { id: `recovery-${mode}`, prompt: resume, minimum: mode === 'disabled' ? 2 : 3, planning: true, requiresPlan: true,
    evidence: { casePostLimit: 3, timingPolicy: { id: 'recovery-aligned-25s-v1', seedTimeoutMs: recoveryTimeoutMs,
      successorTimeoutMs: recoveryTimeoutMs } },
    async prepare(_t, store, owner) {
      const { pool, model } = store;
      store.model = async () => {
        const settings = await model();
        return { ...settings, agentPolicy: { ...settings.agentPolicy, timeoutMs: recoveryTimeoutMs } };
      };
      account = owner;
      await setupRecoveryAdapter(pool);
      adapters = recoveryAdapter(pool, options).registrations.map(adapter => ({
        ...adapter, available: context => context.text === goal && adapter.available(context),
      }));
    },
    register: () => adapters,
    seed: (t, web, row, localFetch) => seedBoundary(t, web, row, localFetch, account, options),
    observe: observeRecovery, checks: row => recoveryChecks(row, mode) };
}

if (import.meta.main) {
  const { values: flags } = parseArgs({ options: {
    live: { type: 'boolean' }, expanded: { type: 'boolean' }, protocol: { type: 'string' }, case: { type: 'string' },
  } });
  const usage = 'Use --live --expanded --protocol responses --case disabled|fresh|lookup';
  if (!Object.keys(flags).length) console.log(`Offline. ${usage}`);
  else {
    if (!flags.live || !flags.expanded || flags.protocol !== protocol || !modes.has(flags.case)) throw Error(usage);
    test(`00F-3 recovery-${flags.case}`, { timeout: 150000 }, t => {
      t.mock.method(ReminderService.prototype, 'start', () => {});
      return runCampaign(t, flags, [recoveryCase(flags.case)]);
    });
  }
}
