import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import { ModelBudgetExceeded } from '../model-budget.mjs';
import { readTravelAttemptBudget, reserveTravelAttempt, settleTravelAttempt } from '../travel-attempt-budget.mjs';
import { applicationPool } from './application-postgres.mjs';

const legacyBudget = { model_calls: 1, model_limit: 6, steps_used: 1, step_limit: 3 };

async function fixture(t, { modelLimit = 1, toolLimit = 2, activeLimit = 120000 } = {}) {
  const pool = await applicationPool(t);
  const account = randomUUID(), request = randomUUID(), owner = randomUUID();
  const taskId = `${account}:${request}`;
  const snapshot = activeLimit === null ? legacyBudget : {};
  await pool.query("INSERT INTO console_accounts(id,email,password_hash) VALUES ($1,'employee@example.test','unused')", [account]);
  await pool.query(`
    INSERT INTO travel_tasks(id, account_id, request_id, workspace, grant_id, plan_version, proposal_attempt_id, budget,
      execution_owner, execution_expires_at, budget_model_limit, budget_tool_limit, budget_active_limit_ms)
    VALUES ($1,$2,$3,'travel-web',$4,1,$5,$6,$7,clock_timestamp()+interval '1 hour',$8,$9,$10)
  `, [taskId, account, request, randomUUID(), randomUUID(), snapshot, owner, modelLimit, toolLimit, activeLimit]);
  const attempt = { taskId, planVersion: 1, checkpointVersion: 0, owner, attemptId: randomUUID(), kind: 'model', reservedMs: 60000 };
  return { pool, attempt, taskId, usage: () => readTravelAttemptBudget(pool, taskId) };
}

test('concurrent reservations and duplicate settlement charge a travel attempt once', async t => {
  const { pool, attempt, usage } = await fixture(t, { toolLimit: 1 });
  const results = await Promise.all([reserveTravelAttempt(pool, attempt), reserveTravelAttempt(pool, attempt)]);
  assert.deepEqual(results.map(({ dispatch }) => dispatch).sort(), [false, true]);
  assert.deepEqual(results[0].deadlineAt, results[1].deadlineAt);
  await assert.rejects(reserveTravelAttempt(pool, { ...attempt, reservedMs: 1 }), { status: 409 });
  assert.deepEqual(await usage(), {
    modelLimit: 1, toolLimit: 1, activeLimitMs: 120000, legacyBudget: null,
    modelCalls: 1, toolCalls: 0, activeMs: 60000, outstanding: 1,
  });

  const settled = await Promise.all([settleTravelAttempt(pool, attempt), settleTravelAttempt(pool, attempt)]);
  assert.deepEqual(settled[0], settled[1]);
  assert.ok(settled[0].settledMs < 60000);
  assert.equal((await usage()).activeMs, settled[0].settledMs);
  assert.equal((await usage()).outstanding, 0);
  assert.equal((await reserveTravelAttempt(pool, attempt)).dispatch, false);
  await assert.rejects(reserveTravelAttempt(pool, { ...attempt, attemptId: randomUUID() }), ModelBudgetExceeded);

  const tool = { ...attempt, kind: 'tool', stepId: 'evidence', operationKey: 'a'.repeat(32), reservedMs: 1000 };
  const race = await Promise.allSettled([0, 1].map(() => reserveTravelAttempt(pool, { ...tool, attemptId: randomUUID() })));
  const accepted = race.filter(result => result.status === 'fulfilled');
  const rejected = race.filter(result => result.status === 'rejected');
  assert.deepEqual(accepted.map(result => result.value.dispatch), [true]);
  assert.equal(rejected.length, 1);
  assert.ok(rejected[0].reason instanceof ModelBudgetExceeded);
  assert.equal((await usage()).toolCalls, 1);
});

test('new owners retain crash reservations and cannot exceed the active limit', async t => {
  const { pool, attempt, taskId } = await fixture(t, { modelLimit: 2, activeLimit: 60000 });
  const stale = { ...attempt, checkpointVersion: 1 };
  await assert.rejects(reserveTravelAttempt(pool, stale), { status: 409 });
  assert.equal((await reserveTravelAttempt(pool, attempt)).dispatch, true);
  // Leave the attempt unsettled past its deadline as a crashed process would.
  await pool.query("UPDATE travel_task_attempts SET reserved_at=reserved_at-interval '1 hour' WHERE task_id=$1", [taskId]);
  const restarted = new pg.Pool(pool.options);
  t.after(() => restarted.end());
  const owner = randomUUID();
  await restarted.query(`UPDATE travel_tasks SET execution_owner=$2, plan_version=2, checkpoint_version=1
    WHERE id=$1`, [taskId, owner]);

  await assert.rejects(settleTravelAttempt(restarted, { ...attempt, owner }), { status: 409 });
  await assert.rejects(reserveTravelAttempt(restarted, { ...attempt, attemptId: randomUUID() }), { status: 409 });
  await assert.rejects(reserveTravelAttempt(restarted, {
    ...stale, owner, planVersion: 2, attemptId: randomUUID(), reservedMs: 1,
  }), ModelBudgetExceeded);
  const { modelCalls, activeMs, outstanding } = await readTravelAttemptBudget(restarted, taskId);
  assert.deepEqual({ modelCalls, activeMs, outstanding }, { modelCalls: 1, activeMs: 60000, outstanding: 1 });
});

test('settled active time excludes human waiting and preserves tool identity across plans', async t => {
  const { pool, attempt, taskId, usage } = await fixture(t);
  const classify = { ...attempt, kind: 'tool', stepId: 'classify', operationKey: 'a'.repeat(32), reservedMs: 5000 };
  await reserveTravelAttempt(pool, classify);
  await pool.query("UPDATE travel_task_attempts SET reserved_at=reserved_at-interval '10 seconds' WHERE task_id=$1", [taskId]);
  await pool.query("UPDATE travel_tasks SET status='waiting_input', checkpoint_version=1 WHERE id=$1", [taskId]);
  assert.deepEqual(await settleTravelAttempt(pool, classify), { settledMs: 5000 });
  await pool.query(`UPDATE travel_task_attempts SET reserved_at=reserved_at-interval '1 day',
    settled_at=settled_at-interval '1 day' WHERE task_id=$1`, [taskId]);
  const owner = randomUUID();
  const resumed = { ...classify, planVersion: 2, checkpointVersion: 2, owner, attemptId: randomUUID(), reservedMs: 115000 };
  await assert.rejects(reserveTravelAttempt(pool, resumed), { status: 409 });
  await pool.query(`UPDATE travel_tasks SET status='running', plan_version=2, checkpoint_version=2, execution_owner=$2
    WHERE id=$1`, [taskId, owner]);
  await assert.rejects(reserveTravelAttempt(pool, { ...resumed, reservedMs: 115001 }), ModelBudgetExceeded);
  assert.equal((await reserveTravelAttempt(pool, resumed)).dispatch, true);
  const { activeMs, toolCalls, outstanding } = await usage();
  assert.deepEqual({ activeMs, toolCalls, outstanding }, { activeMs: 120000, toolCalls: 2, outstanding: 1 });
  const { rows } = await pool.query('SELECT DISTINCT step_id, operation_key FROM travel_task_attempts WHERE task_id=$1', [taskId]);
  assert.deepEqual(rows, [{ step_id: 'classify', operation_key: classify.operationKey }]);
});

test('04A snapshots retain recorded counts and cannot acquire an unmetered reservation', async t => {
  const { pool, attempt, usage } = await fixture(t, { modelLimit: null, toolLimit: null, activeLimit: null });
  assert.deepEqual((await usage()).legacyBudget, legacyBudget);
  await assert.rejects(reserveTravelAttempt(pool, attempt), { status: 409 });
  assert.equal((await usage()).outstanding, 0);
});
