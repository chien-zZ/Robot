import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { problem } from './http-errors.mjs';
import { first } from './storage-query.mjs';
import { claimWebTask } from './web-task-owner.mjs';
import { assertDurableWebAccess } from './web-intent-context.mjs';

export const staleAction = () => problem(409, '操作授权已变化，请刷新会话。', { code: 'WEB_ACTION_STALE' });

export async function resolveWebAction(resolve, db, scope, args, signal) {
  signal?.throwIfAborted();
  const resolved = await resolve(Object.freeze({ ...args }), { db, scope: Object.freeze({ ...scope }), signal });
  signal?.throwIfAborted();
  if (!resolved || resolved.actor !== scope.accountId ||
      !['workspace', 'target', 'impact', 'evidence'].every(key => typeof resolved[key] === 'string' && resolved[key].trim())) return;
  const { actor, workspace, target, impact, evidence } = resolved;
  const value = { actor, workspace, target, impact, evidence };
  if (Buffer.byteLength(JSON.stringify([args, value])) <= 8192) return value;
}

export async function prepareWebAction(db, scope, owner, step, offer, args, identity, signal) {
  const resolved = await resolveWebAction(offer.resolveAction, db, scope, args, signal);
  if (!resolved) throw staleAction();
  const { expiresAt } = await first(db, `SELECT clock_timestamp()+interval '5 minutes' AS "expiresAt"`);
  return { id: randomUUID(), version: owner.version + 1, taskId: owner.id, stepId: step.id,
    tool: step.capability, requestId: owner.request, threadId: owner.thread, accountId: owner.account,
    requestAttempt: scope.attempt, credentialVersion: scope.credentialVersion, adapterRevision: offer.taskRevision,
    arguments: args, resolved, identity, ...(offer.mcpSources && { mcpSources: offer.mcpSources() }),
    expiresAt: expiresAt.toISOString() };
}

export function saveWebAction(db, account, request, patch) {
  return db.query(`UPDATE web_task_events SET payload=payload || $3::jsonb WHERE account_id=$1 AND request_id=$2`,
    [account, request, JSON.stringify(patch)]);
}

export function readWebAction(db, account, request) {
  return first(db, `SELECT e.payload->'proposal' AS proposal,e.payload->'decision' AS decision,
      t.state,t.version,t.budget,t.owner_id AS "owner",t.expires_at>clock_timestamp() AS live,
      a.identity->>'actionId' AS "reservedAction",a.receipt->'result'->>'ok' AS confirmed,
      (e.payload->'proposal'->>'expiresAt')::timestamptz<=clock_timestamp() AS expired
    FROM web_task_events e JOIN web_tasks t ON t.id=e.task_id
    JOIN web_requests r ON r.account_id=e.account_id AND r.id=e.request_id
    LEFT JOIN web_task_attempts a ON a.task_id=t.id AND a.step_id=e.payload->'proposal'->>'stepId'
    WHERE e.account_id=$1 AND e.request_id=$2 AND e.payload ? 'proposal' AND r.status='completed'`,
  [account, request]);
}

export function actionStatus(row) {
  const { proposal, decision, reservedAction, confirmed } = row;
  if (decision?.value === 'decline') return 'declined';
  if (confirmed === 'true' && reservedAction === proposal.id) return 'completed';
  if (decision && row.owner === decision.eventId && row.live) return 'running';
  if (reservedAction === proposal.id) return 'reconciliation';
  if (row.state === 'cancelled') return 'cancelled';
  return !decision && row.state === 'paused' && row.version === proposal.version && !row.expired ? 'pending' : 'stale';
}

export function publicWebAction(proposal, status = 'pending', decision) {
  const { id, requestId } = proposal;
  const summary = { id, requestId, status, ...(decision?.value === 'approve' && { decisionRequestId: decision.eventId }) };
  if (status !== 'pending') return summary;
  const { version, taskId, stepId, threadId, tool, arguments: args, expiresAt, resolved } = proposal;
  return { ...summary, version, taskId, stepId, threadId, tool, arguments: args, expiresAt,
    workspace: resolved.workspace, target: resolved.target, impact: resolved.impact };
}

export async function verifyWebAction(db, proposal, credentialVersion, adapter, signal) {
  if (!adapter?.resolveAction || adapter.taskRevision !== proposal.adapterRevision ||
      proposal.credentialVersion !== credentialVersion) throw staleAction();
  const scope = { accountId: proposal.accountId, threadId: proposal.threadId, requestId: proposal.requestId,
    attempt: proposal.requestAttempt, credentialVersion };
  await assertDurableWebAccess(undefined, scope, db, 'completed');
  const resolved = await resolveWebAction(adapter.resolveAction, db, scope, proposal.arguments, signal);
  if (!isDeepStrictEqual(resolved, proposal.resolved) ||
      !await first(db, 'SELECT 1 WHERE $1::timestamptz>clock_timestamp()', [proposal.expiresAt])) throw staleAction();
}

export async function acceptWebAction(db, account, request, input, verify) {
  const row = await readWebAction(db, account, request);
  if (!row) throw problem(404, '未找到待确认操作。');
  const { proposal } = row;
  if (input.actionId !== proposal.id || input.expectedVersion !== proposal.version || actionStatus(row) !== 'pending') throw staleAction();
  await verify(db, proposal);
  const decision = { value: input.decision, eventId: input.eventId };
  if (decision.value === 'decline') {
    await db.query("UPDATE web_tasks SET state='cancelled',version=version+1 WHERE id=$1", [proposal.taskId]);
  } else {
    const scope = { account, thread: proposal.threadId, request: decision.eventId };
    const { task } = await claimWebTask(db, scope, {
      id: proposal.taskId, version: proposal.version, action: 'approve', values: {},
    }, row.budget);
    await saveWebAction(db, account, request, { decision });
    return { task, proposal };
  }
  await saveWebAction(db, account, request, { decision });
  return { action: publicWebAction(proposal, 'declined') };
}
