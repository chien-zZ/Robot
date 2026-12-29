import { randomUUID } from 'node:crypto';
import { problem } from './http-errors.mjs';
import { first } from './storage-query.mjs';
import { readTravelAttemptBudget, transferWebIntentAttempts } from './travel-attempt-budget.mjs';
import { checkpointAccess, executionLeaseMs } from './travel-checkpoint.mjs';
import { selectedTravelReceipt, travelTools } from './travel-plan.mjs';
import { isUuid } from './web-threads.mjs';

const resumeConflict = () => problem(409, '差旅任务当前无法补充信息，请刷新任务进度。');

export function travelResumeInput(input) {
  const { eventId, expectedCheckpointVersion, receiptType } = input;
  if (Object.keys(input).length !== 3 || typeof eventId !== 'string' || !isUuid(eventId) ||
      !Number.isSafeInteger(expectedCheckpointVersion) || expectedCheckpointVersion < 0 || expectedCheckpointVersion > 2147483647 ||
      !selectedTravelReceipt(receiptType)) throw problem(422, '差旅补充信息无效。');
  return { eventId: eventId.toLowerCase(), expectedCheckpointVersion, receiptType };
}

// Runs under the web account lock, in the transaction that reopens the original request.
export async function acceptTravelResume(db, account, current, { eventId, expectedCheckpointVersion, receiptType }, natural) {
  const task = await first(db, `
    SELECT t.id,t.grant_id,t.plan_version,t.checkpoint_version,t.status,t.budget_active_limit_ms,s.result->>'status' AS classification,
      EXISTS (SELECT 1 FROM travel_task_steps p WHERE p.task_id=t.id AND p.step_id IN ('evidence','draft')) AS advanced
    FROM travel_tasks t ${checkpointAccess}
    LEFT JOIN travel_task_steps s ON s.task_id=t.id AND s.step_id='classify'
    WHERE t.account_id=$1 AND t.request_id=$2 FOR SHARE OF b,r
  `, [account, current.id]);
  if (!task || (natural && task.grant_id !== natural.grantId)) throw problem(404, '未找到差旅任务。');
  const prior = await first(db, `SELECT expected_checkpoint_version,receipt_type FROM travel_resume_events
    WHERE task_id=$1 AND event_id=$2`, [task.id, eventId]);
  if (prior) {
    if (prior.expected_checkpoint_version !== expectedCheckpointVersion || prior.receipt_type !== receiptType) throw resumeConflict();
    return undefined;
  }
  if (!['completed', 'interrupted'].includes(current.status) || current.attempt !== task.plan_version ||
      task.status !== 'waiting_input' || task.advanced || task.checkpoint_version !== expectedCheckpointVersion ||
      ![null, 'clarification_required'].includes(task.classification) || task.budget_active_limit_ms === null) throw resumeConflict();

  const budget = await readTravelAttemptBudget(db, task.id);
  const remainingSteps = travelTools.length - Number(task.classification === 'clarification_required');
  if (budget.toolLimit - budget.toolCalls < remainingSteps || budget.activeMs >= budget.activeLimitMs) throw resumeConflict();
  if (natural) {
    const spent = natural.attempts.reduce((total, item) => total + (item.settled_ms ?? item.reserved_ms), 0);
    if (budget.modelCalls + natural.attempts.length > budget.modelLimit || budget.activeMs + spent >= budget.activeLimitMs) {
      throw resumeConflict();
    }
  }
  const owner = randomUUID();
  const claimed = await first(db, `
    UPDATE travel_tasks SET status='running',stop_reason=NULL,plan_version=plan_version+1,checkpoint_version=checkpoint_version+1,
      execution_owner=$3,execution_expires_at=clock_timestamp()+$4::integer*interval '1 millisecond'
    WHERE id=$1 AND checkpoint_version=$2 AND status='waiting_input' RETURNING plan_version
  `, [task.id, expectedCheckpointVersion, owner, executionLeaseMs]);
  if (!claimed) throw resumeConflict();
  await db.query(`INSERT INTO travel_resume_events(task_id,event_id,expected_checkpoint_version,plan_version,receipt_type)
    VALUES ($1,$2,$3,$4,$5)`, [task.id, eventId, expectedCheckpointVersion, claimed.plan_version, receiptType]);
  if (natural) await transferWebIntentAttempts(db, task.id, natural.attempts);
  return owner;
}
