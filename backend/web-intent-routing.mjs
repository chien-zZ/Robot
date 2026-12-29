import { randomUUID } from 'node:crypto';
import { problem } from './http-errors.mjs';
import { knowledgeQuestion } from './knowledge-answer.mjs';
import { generationLimit, ModelBudgetExceeded } from './model-budget.mjs';
import { createModelTurn } from './reply.mjs';
import { first, withTransaction } from './storage-query.mjs';
import { travelDraftMode } from './travel-demo.mjs';
import { assertDurableWebAccess, readWebIntentContext } from './web-intent-context.mjs';

const conflict = () => problem(409, '差旅会话进度或授权已变更，请刷新后重试。');
const clarification = {
  ambiguous_reference: '请说明需要办理哪一次差旅或哪项凭证。',
  receipt_type: '请说明遗失的是车船票、登机牌还是住宿发票。',
  explicit_review_required: '请在差旅草稿或审批详情中选择需要执行的操作。',
};

async function intentLedger(pool, job, modify) {
  return withTransaction(pool, async db => {
    const keys = [job.accountId, job.request.id, job.request.attempt];
    const row = await first(db, `SELECT coalesce(intent_attempts,'[]') AS attempts,clock_timestamp() AS now,status
      FROM web_requests WHERE account_id=$1 AND id=$2 AND attempt=$3 AND mode IS NULL FOR UPDATE`, keys);
    if (!row) throw conflict();
    const result = modify(row.attempts, row.now, row.status);
    await db.query('UPDATE web_requests SET intent_attempts=$4::jsonb WHERE account_id=$1 AND id=$2 AND attempt=$3',
      [...keys, JSON.stringify(row.attempts)]);
    return result;
  });
}

async function runIntentAttempt(pool, job, send, signal, maxMs) {
  const { activeLimitMs } = await import('./travel-checkpoint.mjs');
  signal.throwIfAborted();
  const started = performance.now();
  const attempt = await intentLedger(pool, job, (attempts, now, status) => {
    signal.throwIfAborted();
    if (status !== 'running') throw conflict();
    const charged = attempts.reduce((total, item) => total + (item.settled_ms ?? item.reserved_ms), 0);
    const reserved = Math.min(maxMs, activeLimitMs - charged);
    if (attempts.length >= generationLimit || reserved <= 0) throw new ModelBudgetExceeded();
    const entry = { id: randomUUID(), reserved_ms: reserved, reserved_at: now };
    attempts.push(entry);
    return entry;
  });
  try {
    const remaining = attempt.reserved_ms - Math.ceil(performance.now() - started);
    if (remaining <= 0) throw new ModelBudgetExceeded();
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(remaining)]);
    const response = await send(bounded);
    bounded.throwIfAborted();
    return response;
  } finally {
    await intentLedger(pool, job, (attempts, now) => {
      const entry = attempts.find(item => item.id === attempt.id);
      entry.settled_at = now;
      entry.settled_ms = Math.min(entry.reserved_ms, Math.max(0, now - new Date(entry.reserved_at)));
    });
  }
}

async function admitTravel(pool, job, context, reference, viewer) {
  const [{ openTravelCheckpoint }, { transferWebIntentAttempts }] = await Promise.all([
    import('./travel-checkpoint.mjs'), import('./travel-attempt-budget.mjs'),
  ]);
  const { request, accountId, signal } = job;
  return withTransaction(pool, async db => {
    viewer.assertLive();
    signal.throwIfAborted();
    const row = await first(db, `
      SELECT r.seq,r.question,r.intent_attempts AS attempts FROM web_requests r
      JOIN active_console_travel_bindings b ON b.employee_id::text=r.account_id
      JOIN console_accounts a ON a.id=b.employee_id
      WHERE r.account_id=$1 AND r.id=$2 AND r.attempt=$3 AND r.status='running' AND r.mode IS NULL
        AND b.grant_id=$4 AND a.credential_version=$5 FOR SHARE OF b,a FOR UPDATE OF r
    `, [accountId, request.id, request.attempt, context.grant.id, context.credentialVersion]);
    if (!row) throw conflict();
    let caseQuestion = row.question;
    if (reference) {
      const prior = await first(db, `SELECT id,question FROM web_requests
        WHERE account_id=$1 AND thread_id=$2 AND seq<$3 AND status IN ('completed','interrupted') ORDER BY seq DESC LIMIT 1 FOR SHARE`,
      [accountId, request.threadId, row.seq]);
      if (prior?.id !== reference.requestId || prior.question !== reference.question) throw conflict();
      caseQuestion = `${prior.question}\n${row.question}`;
    }
    await db.query("UPDATE web_requests SET mode='travel_draft',intent_attempts='[]' WHERE account_id=$1 AND id=$2",
      [accountId, request.id]);
    const checkpoint = await openTravelCheckpoint(pool, accountId, request, { db, caseQuestion });
    await transferWebIntentAttempts(db, checkpoint.taskId, row.attempts);
    viewer.assertLive();
    signal.throwIfAborted();
    return checkpoint;
  });
}

export async function routeDurableWebIntent(store, settings, job, auth, travelDemo = store.knowledge?.travelDemo === true) {
  const { request, accountId, signal } = job;
  if (request.mode === travelDraftMode) return {};
  const { viewer, credentialVersion } = auth ?? {};
  const natural = request.mode === null && viewer && knowledgeQuestion('model', request.question) === undefined;
  const travel = !job.actionDecision && natural && travelDemo && typeof store.knowledge?.travelStep === 'function';
  const scope = { accountId, credentialVersion, threadId: request.threadId, requestId: request.id, attempt: request.attempt };
  const assertAccess = async (db, status = 'running') => {
    const active = job.modelTurn?.signal ?? signal;
    active.throwIfAborted();
    await assertDurableWebAccess(store.pool, scope, db, status);
    active.throwIfAborted();
  };
  job.authority = { assertAccess };
  await assertAccess();
  const ordinary = () => {
    if (!natural || settings.mode !== 'model' || typeof store.knowledge?.evidence !== 'function') return {};
    job.modelTurn ??= createModelTurn(signal, settings.agentPolicy);
    return { knowledgeHandoff: { assertAccess } };
  };
  const intent = travel ? await import('./web-intent.mjs') : undefined;
  const candidate = intent?.travelAction(request.question);
  if (!candidate) return ordinary();
  viewer.assertLive();
  const context = await readWebIntentContext(store.pool, scope);
  const decision = await intent.routeTravelIntent(candidate, { context, question: request.question, signal,
    answer: (data, history, rules, options) => store.answer(settings, data, history, rules, { ...options, assertAccess }),
    runModelAttempt: (...args) => runIntentAttempt(store.pool, job, ...args),
  });
  if (decision.intent === 'knowledge') return { mode: 'knowledge' };
  if (decision.intent === 'ordinary') return ordinary();
  if (decision.intent === 'continue_travel') return { continuation: {
    ...decision, grantId: context.grant.id, credentialVersion: context.credentialVersion,
  } };
  if (decision.intent === 'clarify') return { answer: clarification[decision.reason] ?? '请说明想查询哪项规定，或需要办理哪项业务。' };
  job.semanticCheckpoint = await admitTravel(store.pool, job, context, decision.reference, viewer);
  request.mode = travelDraftMode;
  return {};
}
