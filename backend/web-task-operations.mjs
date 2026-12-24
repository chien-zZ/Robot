import { isDeepStrictEqual } from 'node:util';
import { canonical } from './mcp-catalog.mjs';
import { first } from './storage-query.mjs';
import { lookupTaskStep } from './web-task-receipts.mjs';
import { fitsTaskReceipt, reserveTaskAttempt, settleTaskAttempt } from './web-task-attempts.mjs';

export function taskOperation(scope, owner, stepId, identity) {
  return Object.freeze({
    accountId: owner.account, threadId: owner.thread, taskId: owner.id, stepId, version: owner.version,
    requestId: scope.requestId, requestAttempt: scope.attempt, credentialVersion: scope.credentialVersion,
    identity: JSON.stringify(canonical(identity)),
  });
}

export async function lookupTaskOperation(db, owner, scope, step, prior, identity, offer, limits, signal) {
  if (prior.receipt !== null || prior.version >= owner.version || !isDeepStrictEqual(prior.identity, identity) ||
      identity.lookupCredentialVersion !== scope.credentialVersion) return;
  const original = await first(db, `SELECT r.id AS "requestId",r.attempt FROM web_task_events e
    JOIN web_requests r ON r.account_id=e.account_id AND r.id=e.request_id AND r.thread_id=e.thread_id
    WHERE e.account_id=$1 AND e.thread_id=$2 AND e.task_id=$3 AND e.version=$4
      AND r.status IN ('running','interrupted') FOR SHARE OF r`, [owner.account, owner.thread, owner.id, prior.version]);
  if (!original) return;
  signal.throwIfAborted();
  const key = lookupTaskStep(step);
  const perTool = Math.min(offer.limits?.callsPerTurn ?? Infinity, offer.limits?.plannedCallsPerTurn ?? Infinity);
  if (!await reserveTaskAttempt(db, owner, key, identity, limits, { replaces: step, perTool })) return;
  const operation = taskOperation({ ...original, credentialVersion: scope.credentialVersion },
    { ...owner, version: prior.version }, step, identity);
  const result = await offer.lookupOperation(operation, db, signal);
  signal.throwIfAborted();
  const receipt = result?.ok && fitsTaskReceipt({ result }) ? { result } : undefined;
  await settleTaskAttempt(db, owner, key, receipt ?? {});
  return receipt;
}
