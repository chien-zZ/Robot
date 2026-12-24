import { isDeepStrictEqual } from 'node:util';
import { problem } from './http-errors.mjs';
import { taskModelBudgetAvailable } from './model-budget.mjs';
import { withTransaction } from './storage-query.mjs';
import { lockWebAccount } from './web-requests.mjs';
import { pendingWebTasks } from './web-task-state.mjs';
import { claimWebTask, closeWebTask, guardWebTask, openWebTask, taskConflict, taskLeaseMs } from './web-task-owner.mjs';
import { fitsTaskReceipt, readTaskAttempts, reserveTaskAttempt, settleTaskAttempt } from './web-task-attempts.mjs';
import { freshTaskStep } from './web-task-receipts.mjs';
import { lookupTaskOperation, taskOperation } from './web-task-operations.mjs';
import { prepareWebAction, publicWebAction, saveWebAction, staleAction, verifyWebAction } from './web-task-actions.mjs';

const tighten = (current, previous) => Object.fromEntries(
  ['timeoutMs', 'toolDispatches', 'toolDispatchesPerTool', 'toolBatches'].map(key =>
    [key, Math.min(current[key], previous?.[key] ?? Infinity)]));

function taskBudget(model, old, limits, setupMs) {
  const current = model.taskUsage();
  const previous = old?.model;
  return { limits, setupMs: (old?.setupMs ?? 0) + setupMs, model: {
    generated: current.generated + (previous?.generated ?? 0),
    reviewed: current.reviewed + (previous?.reviewed ?? 0),
    finalized: current.finalized || Boolean(previous?.finalized),
    limit: Math.min(current.limit, previous?.limit ?? Infinity),
    ...((current.repaired || previous?.repaired) && { repaired: true }),
  } };
}

function taskLease(pool, scope, viewer, { signal, authority }) {
  const { account } = scope;
  const assertAccess = authority.assertAccess;
  const loss = new AbortController();
  let owner, heartbeat, expires, disposed;
  const assertLive = () => {
    signal.throwIfAborted();
    viewer.assertLive();
    loss.signal.throwIfAborted();
    if (owner && performance.now() >= expires) throw problem(422, '任务的处理时间已用完。');
  };
  const mutate = work => withTransaction(pool, async db => {
    await lockWebAccount(db, account);
    assertLive();
    await assertAccess(db);
    const result = await work(db);
    assertLive();
    return result;
  });
  const guard = (db, parameters) => guardWebTask(db, owner, parameters);
  authority.assertAccess = async (db, status) => {
    if (!owner) return assertAccess(db, status);
    assertLive();
    if (db) {
      await assertAccess(db, status);
      await guard(db);
    } else await mutate(connection => guard(connection));
    assertLive();
  };
  const renew = () => {
    if (disposed) return;
    heartbeat = setTimeout(() => {
      mutate(db => guard(db, { renew: true })).then(renew, () => loss.abort(taskConflict()));
    }, Math.floor(taskLeaseMs / 3));
    heartbeat.unref();
  };
  return {
    assertLive, mutate, guard, signal: loss.signal,
    start(task, deadline) {
      owner = { ...scope, id: task.id, version: task.version };
      expires = deadline;
      renew();
      return owner;
    },
    dispose() { disposed = true; clearTimeout(heartbeat); },
  };
}

async function taskCheckpoint(pool, { task, owner, requestScope, limits, resumedExpired, taskSignal, lease, consent, onProposal }) {
  const { mutate, guard } = lease;
  const { credentialVersion } = requestScope;
  return {
    inputs: task.inputs,
    credentialVersion,
    attempts: new Map((await readTaskAttempts(pool, task.id)).map(attempt => [attempt.stepId, attempt])),
    reserve: (step, identity) => mutate(db => reserveTaskAttempt(db, owner, step, identity, limits)),
    operation: (step, identity) => taskOperation(requestScope, owner, step, identity),
    lookup(step, prior, identity, offer, signal) {
      if (resumedExpired) return mutate(db => lookupTaskOperation(db, owner, requestScope, step, prior, identity, offer, limits, signal));
    },
    async reserveFresh(step, identity, offer) {
      if (!resumedExpired) return false;
      const key = freshTaskStep(step);
      const perTool = Math.min(offer.limits?.callsPerTurn ?? Infinity, offer.limits?.plannedCallsPerTurn ?? Infinity);
      return mutate(db => reserveTaskAttempt(db, owner, key, identity, limits, { replaces: step, perTool }));
    },
    propose: (step, offer, args, identity) => mutate(async db => {
      await guard(db);
      onProposal(await prepareWebAction(db, requestScope, owner, step, offer, args, identity, taskSignal), offer);
    }),
    reserveAction: (step, offer, args, identity, validateEvidence) => mutate(async db => {
      if (!consent || consent.stepId !== step.id || !isDeepStrictEqual([args, identity], [consent.arguments, consent.identity])) {
        throw staleAction();
      }
      await validateEvidence?.(db);
      await verifyWebAction(db, consent, credentialVersion, offer, taskSignal);
      if (!await reserveTaskAttempt(db, owner, step.id, { ...identity, actionId: consent.id }, limits)) throw staleAction();
      return Object.freeze({ id: consent.id, ...consent.resolved });
    }),
    async settle(step, receipt) {
      const fits = fitsTaskReceipt(receipt);
      await settleTaskAttempt(pool, owner, step, fits ? receipt : {});
      return fits;
    },
  };
}

export function webTaskTurn(pool, job, viewer, credentialVersion, actions) {
  const { accountId: account, threadId: thread, request, modelTurn } = job;
  const { budget: model, loop } = modelTurn;
  const scope = { account, thread, request: request.id, goal: request.question };
  const started = performance.now();
  const lease = taskLease(pool, scope, viewer, job);
  const { assertLive, mutate, guard } = lease;
  let owner, budget, limits, closeState, proposal, proposedOffer;
  const requestScope = { accountId: account, threadId: thread, requestId: request.id, attempt: request.attempt, credentialVersion };
  const start = async (task, cancelling = false, resumedExpired = false) => {
    const expires = cancelling ? modelTurn.deadline : performance.now() + limits.timeoutMs - task.activeMs - budget.setupMs;
    owner = lease.start(task, expires);
    const timeLimit = AbortSignal.timeout(Math.max(0, Math.floor(expires - performance.now())));
    const taskSignal = AbortSignal.any([lease.signal, timeLimit]);
    if (!cancelling) model.bindTask(budget.model, next => mutate(async db => {
      budget = { ...budget, model: next };
      await guard(db, { budget });
      return taskSignal;
    }));
    const checkpoint = await taskCheckpoint(pool, { task, owner, requestScope, limits, resumedExpired, taskSignal, lease,
      consent: job.actionDecision?.proposal,
      onProposal(value, offer) {
        proposal = value;
        proposedOffer = offer;
        closeState = 'paused';
      },
    });
    return { ...task, limits, deadline: expires, signal: taskSignal, checkpoint };
  };
  const buildBudget = old => {
    limits = tighten(loop.policy, old?.limits);
    budget = taskBudget(model, old, limits, Math.ceil(performance.now() - started));
  };
  return {
    actions,
    mayRepairDirect: request.attempt === 1,
    async adopt() {
      const { task, proposal } = job.actionDecision;
      buildBudget(task.budget);
      if (!taskModelBudgetAvailable(budget.model) || task.activeMs + budget.setupMs >= limits.timeoutMs) throw staleAction();
      return { ...await start(task), approvedStep: proposal.stepId };
    },
    async pending() {
      await job.authority.assertAccess();
      return pendingWebTasks(pool, account, thread);
    },
    async open(graph, intent) {
      buildBudget();
      return start(await mutate(db => openWebTask(db, scope, graph, intent, budget)));
    },
    async claim(decision, task) {
      buildBudget(task.budget);
      const cancelling = decision.action === 'cancel';
      const exhausted = !taskModelBudgetAvailable(budget.model) || task.activeMs + budget.setupMs >= limits.timeoutMs;
      if (!cancelling && exhausted) throw problem(422, '任务的处理额度已用完。');
      const result = await mutate(db => claimWebTask(db, scope, decision, budget));
      if (result.duplicate) throw taskConflict();
      return start(result.task, cancelling, result.resumedExpired);
    },
    closeAs(state) { closeState = state; },
    async beforeSave(db) {
      if (!owner) return;
      assertLive();
      await guard(db);
    },
    async complete(db) {
      if (!owner) return;
      assertLive();
      if (proposal) {
        await verifyWebAction(db, proposal, credentialVersion, proposedOffer, job.signal);
        await saveWebAction(db, account, request.id, { proposal });
        job.action = publicWebAction(proposal);
      }
      await closeWebTask(db, owner, closeState ?? 'closed', budget);
    },
    dispose: lease.dispose,
    get active() { return Boolean(owner); },
  };
}
