import { problem } from './http-errors.mjs';
import { ModelBudgetExceeded } from './model-budget.mjs';
import { first, withTransaction } from './storage-query.mjs';

const conflict = () => problem(409, '差旅任务进度、执行授权或预算已变更。');

export const travelAttemptUsage = `CROSS JOIN LATERAL (
  SELECT count(*) FILTER (WHERE kind='model')::integer AS "modelCalls",
    count(*) FILTER (WHERE kind='tool')::integer AS "toolCalls",
    coalesce(sum(coalesce(settled_ms, reserved_ms)), 0)::integer AS "activeMs",
    count(*) FILTER (WHERE settled_at IS NULL)::integer AS "outstanding"
  FROM travel_task_attempts WHERE task_id=t.id
) usage`;

export function readTravelAttemptBudget(db, taskId) {
  return first(db, `
    SELECT t.budget_model_limit AS "modelLimit", t.budget_tool_limit AS "toolLimit",
      t.budget_active_limit_ms AS "activeLimitMs",
      CASE WHEN t.budget_model_limit IS NULL THEN t.budget END AS "legacyBudget",
      usage.*
    FROM travel_tasks t ${travelAttemptUsage}
    WHERE t.id=$1
  `, [taskId]);
}

export function transferWebIntentAttempts(db, taskId, attempts) {
  return db.query(`INSERT INTO travel_task_attempts(task_id,attempt_id,plan_version,checkpoint_version,execution_owner,
      kind,reserved_at,reserved_ms,settled_at,settled_ms)
    SELECT t.id,a.id,t.plan_version,t.checkpoint_version,t.execution_owner,'model',a.reserved_at,a.reserved_ms,a.settled_at,a.settled_ms
    FROM travel_tasks t CROSS JOIN jsonb_to_recordset($2::jsonb)
      AS a(id uuid,reserved_at timestamptz,reserved_ms integer,settled_at timestamptz,settled_ms integer) WHERE t.id=$1`,
  [taskId, JSON.stringify(attempts)]);
}

export function reserveTravelAttempt(pool, attempt) {
  return withTransaction(pool, db => reserveTravelAttemptInTransaction(db, attempt));
}

// Use a READ COMMITTED transaction. The task lock serializes the separate ledger read and insert.
export async function reserveTravelAttemptInTransaction(db, {
  taskId, planVersion, checkpointVersion, owner, attemptId, kind, stepId = null, operationKey = null, reservedMs,
}) {
  if (!Number.isSafeInteger(reservedMs) || reservedMs < 1 || reservedMs > 2147483647 || !['model', 'tool'].includes(kind)) {
    throw problem(422, '差旅调用预算参数无效。');
  }
  const current = await first(db, `
    SELECT 1 FROM travel_tasks
    WHERE id=$1 AND plan_version=$2 AND checkpoint_version=$3 AND execution_owner=$4
      AND execution_expires_at > clock_timestamp() AND status='running'
    FOR UPDATE
  `, [taskId, planVersion, checkpointVersion, owner]);
  if (!current) throw conflict();

  const identity = [taskId, attemptId, planVersion, checkpointVersion, owner, kind, stepId, operationKey, reservedMs];
  const existing = await first(db, `
    SELECT plan_version=$3 AND checkpoint_version=$4 AND execution_owner=$5 AND kind=$6
      AND step_id IS NOT DISTINCT FROM $7 AND operation_key IS NOT DISTINCT FROM $8 AND reserved_ms=$9 AS matches,
      reserved_at + reserved_ms * interval '1 millisecond' AS "deadlineAt"
    FROM travel_task_attempts WHERE task_id=$1 AND attempt_id=$2
  `, identity);
  if (existing) {
    if (!existing.matches) throw conflict();
    return { dispatch: false, deadlineAt: existing.deadlineAt };
  }

  const budget = await readTravelAttemptBudget(db, taskId);
  // 04A recorded counts but did not meter active time. Keep those snapshots and fail closed.
  if (budget.activeLimitMs === null) throw conflict();
  const available = kind === 'model' ? budget.modelLimit - budget.modelCalls : budget.toolLimit - budget.toolCalls;
  if (available <= 0 || reservedMs > budget.activeLimitMs - budget.activeMs) throw new ModelBudgetExceeded();

  const added = await first(db, `
    WITH stamp AS MATERIALIZED (SELECT clock_timestamp() AS at)
    INSERT INTO travel_task_attempts(task_id, attempt_id, plan_version, checkpoint_version, execution_owner,
      kind, step_id, operation_key, reserved_ms, reserved_at)
    SELECT t.id, $2, $3, $4, $5, $6, $7, $8, $9, stamp.at
    FROM travel_tasks t CROSS JOIN stamp
    WHERE t.id=$1 AND stamp.at + $9::integer * interval '1 millisecond' <= t.execution_expires_at
    RETURNING reserved_at + reserved_ms * interval '1 millisecond' AS "deadlineAt"
  `, identity);
  if (!added) throw conflict();
  return { dispatch: true, deadlineAt: added.deadlineAt };
}

export async function settleTravelAttempt(db, { taskId, attemptId, planVersion, checkpointVersion, owner }) {
  const identity = [taskId, attemptId, planVersion, checkpointVersion, owner];
  // Workflow commits can advance the checkpoint before settlement. Match the original reservation fence.
  const match = 'task_id=$1 AND attempt_id=$2 AND plan_version=$3 AND checkpoint_version=$4 AND execution_owner=$5';
  const settled = await first(db, `
    WITH stamp AS MATERIALIZED (SELECT clock_timestamp() AS at)
    UPDATE travel_task_attempts SET settled_at=stamp.at,
      settled_ms=least(reserved_ms, greatest(0, ceil(extract(epoch FROM stamp.at - reserved_at) * 1000)))::integer
    FROM stamp WHERE ${match} AND settled_at IS NULL
    RETURNING settled_ms AS "settledMs"
  `, identity);
  if (settled) return settled;
  const existing = await first(db, `SELECT settled_ms AS "settledMs" FROM travel_task_attempts WHERE ${match}`, identity);
  if (!existing) throw conflict();
  return existing;
}
