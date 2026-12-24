import { randomUUID } from 'node:crypto';
import { traceId } from './agent-trace.mjs';
import { problem } from './http-errors.mjs';
import { travelStepTimeoutMs } from './knowledge-runtime.mjs';
import { generationLimit, ModelBudgetExceeded } from './model-budget.mjs';
import { first, withTransaction } from './storage-query.mjs';
import { toolFailure } from './tool-result.mjs';
import { readTravelAttemptBudget, reserveTravelAttemptInTransaction, settleTravelAttempt, travelAttemptUsage } from './travel-attempt-budget.mjs';
import { travelTools } from './travel-plan.mjs';

export const checkpointAccess = `
  JOIN active_console_travel_bindings b ON (t.account_id,t.grant_id,t.workspace)=(b.employee_id,b.grant_id,b.workspace)
  JOIN web_requests r ON (r.account_id,r.id)=(t.account_id::text,t.request_id::text) AND r.mode='travel_draft'
`;
const runningRequest = "r.status='running' AND r.attempt=t.plan_version";
const authorized = `authorized AS MATERIALIZED (
  SELECT t.id FROM travel_tasks t ${checkpointAccess}
  WHERE t.id=$1 AND ${runningRequest} FOR SHARE OF b,r
)`;
const workerTerminal = new Map([
  ['clarification_required', 'waiting_input'], ['insufficient_evidence', 'insufficient_evidence'], ['draft', 'waiting_confirmation'],
]);
const conflict = () => problem(409, '差旅任务进度或授权已变更。');
export const activeLimitMs = 150000;
export const executionLeaseMs = 2 * activeLimitMs;

async function reserveAuthorizedAttempt(db, reservation, maxMs) {
  const allowed = await first(db, `
    SELECT t.id FROM travel_tasks t ${checkpointAccess}
    WHERE t.id=$1 AND ${runningRequest} FOR SHARE OF b,r
  `, [reservation.taskId]);
  if (!allowed) throw conflict();
  const budget = await readTravelAttemptBudget(db, reservation.taskId);
  const reservedMs = Math.min(maxMs, budget.activeLimitMs - budget.activeMs);
  if (reservedMs <= 0) throw new ModelBudgetExceeded();
  const reserved = await reserveTravelAttemptInTransaction(db, { ...reservation, reservedMs });
  if (!reserved.dispatch) throw conflict();
  return reservedMs;
}

function remainingAttemptMs(started, reservedMs) {
  const remaining = reservedMs - Math.ceil(performance.now() - started);
  if (remaining <= 0) throw new DOMException('Travel attempt expired', 'TimeoutError');
  return remaining;
}

function attemptSignal(signal, started, reservedMs) {
  const timeout = AbortSignal.timeout(remainingAttemptMs(started, reservedMs));
  const bounded = signal ? AbortSignal.any([signal, timeout]) : timeout;
  bounded.throwIfAborted();
  return bounded;
}

async function reserveTool(pool, reservation, step) {
  return withTransaction(pool, async db => {
    const reservedMs = await reserveAuthorizedAttempt(db, reservation, travelStepTimeoutMs);
    const reserved = await first(db, `
      WITH checkpoint AS (
        UPDATE travel_tasks SET checkpoint_version=checkpoint_version+1,
          status=CASE WHEN $3='draft' THEN 'waiting_reconciliation' ELSE status END,
          stop_reason=CASE WHEN $3='draft' THEN 'unknown_write' ELSE stop_reason END
        WHERE id=$1 AND checkpoint_version=$2 RETURNING id,checkpoint_version
      ), reserved AS (
        INSERT INTO travel_task_steps(task_id,step_id,attempt_id,operation_key)
        SELECT id,$3,$4,$5 FROM checkpoint RETURNING task_id
      ) SELECT checkpoint_version FROM checkpoint JOIN reserved ON reserved.task_id=checkpoint.id
    `, [reservation.taskId, reservation.checkpointVersion, step.step_id, step.attempt_id, step.operation_key]);
    if (!reserved) throw conflict();
    return { reservedMs, version: reserved.checkpoint_version };
  });
}

export async function openTravelCheckpoint(pool, account, { id, attempt }, { db = pool, caseQuestion = null } = {}) {
  const taskId = `${account}:${id}`;
  const proposalAttempt = randomUUID();
  const owner = randomUUID();
  const admitted = await first(db, `
    WITH binding AS MATERIALIZED (
      SELECT b.*,r.id::uuid AS request_id,r.attempt FROM web_requests r JOIN active_console_travel_bindings b ON b.employee_id::text=r.account_id
      WHERE r.account_id=$2 AND r.id=$3 AND r.attempt=$4 AND r.mode='travel_draft' AND r.status='running' FOR SHARE OF b,r
    ) INSERT INTO travel_tasks(id,account_id,request_id,workspace,grant_id,plan_version,trace_id,proposal_attempt_id,budget,
      execution_owner,execution_expires_at,budget_model_limit,budget_tool_limit,budget_active_limit_ms,case_question)
    SELECT $1,employee_id,request_id,workspace,grant_id,attempt,$5,$6,'{}',$7,
      clock_timestamp()+$8::integer*interval '1 millisecond',$9,$10,$11,$12 FROM binding
    ON CONFLICT DO NOTHING RETURNING checkpoint_version
  `, [taskId, account, id, attempt, traceId(), proposalAttempt, owner, executionLeaseMs, generationLimit,
    travelTools.length, activeLimitMs, caseQuestion]);
  if (!admitted) throw problem(409, '差旅任务已存在或当前不可用。');
  return { ...checkpointRunner(pool, taskId, attempt, owner, proposalAttempt, admitted.checkpoint_version), caseQuestion };
}

export async function openResumedTravelCheckpoint(pool, account, { id, attempt }, owner) {
  const taskId = `${account}:${id}`;
  const admitted = await first(pool, `
    SELECT t.checkpoint_version,t.proposal_attempt_id,t.case_question,e.receipt_type,
      s.result->>'status'='clarification_required' AS reuse_classification
    FROM travel_tasks t ${checkpointAccess}
    JOIN travel_resume_events e ON (e.task_id,e.plan_version)=(t.id,t.plan_version)
    LEFT JOIN travel_task_steps s ON s.task_id=t.id AND s.step_id='classify'
    WHERE t.id=$1 AND t.execution_owner=$2 AND t.execution_expires_at > clock_timestamp()
      AND t.plan_version=$3 AND t.status='running' AND ${runningRequest}
  `, [taskId, owner, attempt]);
  if (!admitted) throw conflict();
  const runner = checkpointRunner(pool, taskId, attempt, owner, admitted.proposal_attempt_id, admitted.checkpoint_version);
  return { ...runner, caseQuestion: admitted.case_question,
    resume: { receiptType: admitted.receipt_type, reuseClassification: admitted.reuse_classification } };
}

function checkpointRunner(pool, taskId, planVersion, owner, proposalAttempt, checkpointVersion) {
  let version = checkpointVersion;
  const identity = () => ({ taskId, planVersion, checkpointVersion: version, owner });
  let settled, draftReservation, writeNotApplied;
  return {
    taskId, proposalAttempt,
    async runModelAttempt(run, signal, maxMs) {
      signal?.throwIfAborted();
      const started = performance.now();
      const reservation = { ...identity(), attemptId: randomUUID(), kind: 'model' };
      const reservedMs = await withTransaction(pool, db => reserveAuthorizedAttempt(db, reservation, maxMs));
      try {
        const bounded = attemptSignal(signal, started, reservedMs);
        const result = await run(bounded);
        bounded.throwIfAborted();
        remainingAttemptMs(started, reservedMs);
        return result;
      }
      finally { await settleTravelAttempt(pool, reservation); }
    },
    async dispatch(step, run) {
      step.signal?.throwIfAborted();
      const started = performance.now();
      const reservation = { ...identity(), kind: 'tool', attemptId: step.attempt_id, stepId: step.step_id, operationKey: step.operation_key };
      const reserved = await reserveTool(pool, reservation, step);
      version = reserved.version;
      if (step.step_id === 'draft') draftReservation = version;
      let boundedSignal;
      try { boundedSignal = attemptSignal(step.signal, started, reserved.reservedMs); }
      catch {
        if (step.step_id === 'draft') writeNotApplied = true;
        await settleTravelAttempt(pool, reservation);
        return toolFailure(step.tool, 'WRITE_NOT_APPLIED', '差旅操作尚未派发。');
      }
      const response = await run({ ...step, signal: boundedSignal, checkpoint_version: version });
      if (response?.ok === true) {
        version++;
        settled = workerTerminal.get(response.data?.status);
      }
      const denied = response?.ok === false && response.tool === step.tool && response.data === null &&
        ['WRITE_NOT_APPLIED', 'TRAVEL_DENIED', 'TRAVEL_UNAVAILABLE'].includes(response.error?.code);
      if (step.step_id === 'draft') writeNotApplied = denied && response.error.code === 'WRITE_NOT_APPLIED';
      if (response?.ok === true || denied) await settleTravelAttempt(pool, reservation);
      return response;
    },
    async finish(status, reason) {
      const state = status === 'clarification_required' ? 'waiting_input' :
        status === 'cancelled' && draftReservation !== undefined && !writeNotApplied ? 'waiting_reconciliation' : status;
      if (settled === state || state === 'waiting_confirmation' || state === 'waiting_reconciliation') {
        const saved = await first(pool, `
          SELECT t.checkpoint_version,t.status FROM travel_tasks t ${checkpointAccess}
          WHERE t.id=$1 AND ${runningRequest} AND t.execution_owner=$2
        `, [taskId, owner]);
        if (settled === state && saved?.checkpoint_version === version && saved.status === state) return;
        if (state === 'waiting_reconciliation' && draftReservation !== undefined && saved && (
          (saved.checkpoint_version === draftReservation && saved.status === state) ||
          (saved.checkpoint_version === draftReservation + 1 && ['waiting_confirmation', 'insufficient_evidence'].includes(saved.status))
        )) return;
        throw conflict();
      }
      const { rowCount } = await pool.query(`
        WITH ${authorized}
        UPDATE travel_tasks t SET checkpoint_version=checkpoint_version+1, status=$3, stop_reason=$4
        FROM authorized a WHERE t.id=a.id AND checkpoint_version=$2 AND execution_owner=$5 AND execution_expires_at > clock_timestamp()
          AND (status='running' OR (status='waiting_reconciliation' AND $6))
      `, [taskId, version, state, reason, owner, writeNotApplied === true]);
      if (rowCount !== 1) throw conflict();
    },
  };
}

export async function readTravelCheckpoint(pool, account, request) {
  const snapshot = await first(pool, `
    SELECT t.id AS task_id,t.plan_version,t.checkpoint_version,t.stop_reason,
      CASE WHEN t.budget_model_limit IS NULL THEN t.budget ELSE jsonb_build_object(
        'model_calls',usage."modelCalls",'model_limit',t.budget_model_limit,
        'steps_used',usage."toolCalls",'step_limit',t.budget_tool_limit) END AS budget,
      CASE WHEN t.status='waiting_confirmation' AND d.status='delivered' THEN 'completed'
           WHEN t.status IN ('waiting_input','waiting_confirmation','waiting_reconciliation') THEN 'waiting'
           WHEN t.status='insufficient_evidence' OR t.stop_reason='budget_exhausted' THEN 'blocked' ELSE t.status END AS status,
      CASE t.status WHEN 'waiting_input' THEN 'input'
           WHEN 'waiting_confirmation' THEN CASE WHEN d.status='confirmed' THEN 'approval' WHEN d.status='pending' THEN 'reconciliation'
                                                 WHEN d.status='delivered' THEN NULL ELSE 'confirmation' END
           WHEN 'waiting_reconciliation' THEN 'reconciliation' END AS waiting_reason,
      d.number AS draft_number, ref.draft_version, d.status AS draft_status, ARRAY(
        SELECT jsonb_build_object('step_id',s.step_id,'outcome', CASE
          WHEN e.event_id IS NOT NULL AND s.step_id='classify' AND s.result->>'status'='clarification_required' THEN 'classified'
          ELSE s.result->>'status' END,'status', CASE
          WHEN e.event_id IS NOT NULL AND s.step_id='classify' AND s.result->>'status'='clarification_required' THEN 'succeeded'
          WHEN s.result->>'status' IN ('classified','grounded','draft') THEN 'succeeded'
          WHEN s.result->>'status'='insufficient_evidence' THEN 'failed'
          WHEN s.result->>'status'='clarification_required' OR t.status='waiting_reconciliation' THEN 'waiting'
          WHEN t.status IN ('failed','cancelled') THEN t.status ELSE 'running' END)
        FROM travel_task_steps s WHERE s.task_id=t.id ORDER BY array_position(ARRAY['classify','evidence','draft'],s.step_id)
      ) AS steps
    FROM travel_tasks t ${checkpointAccess} ${travelAttemptUsage}
    LEFT JOIN travel_resume_events e ON (e.task_id,e.plan_version)=(t.id,t.plan_version)
    LEFT JOIN travel_task_drafts ref ON ref.task_id=t.id
    LEFT JOIN travel_drafts d ON d.number=ref.draft_number AND d.workspace=t.workspace AND d.subject=t.account_id::text
    WHERE t.account_id=$1 AND t.request_id=$2 AND (ref.task_id IS NULL OR d.number IS NOT NULL)
  `, [account, request]);
  if (!snapshot) throw problem(404, '未找到差旅任务。');
  return snapshot;
}
