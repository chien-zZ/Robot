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
import { approvalReference, verifySettlement } from './web-task-status.mjs';
import { selectorProof } from './web-task-lineage.mjs';
import { probeCheckpoint } from './web-readback-store.mjs';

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

function approvalSchedule(graph, consent) {
  // Non-approval recovery can lack a graph. Only explicitly scheduled approvals can authorize an action.
  const authorization = graph?.plan?.authorization;
  const approvals = Array.isArray(authorization)
    ? authorization.filter(item => item?.confirmationRequired === true && item.effect === 'staged_write') : [];
  const mcpApprovals = approvals.some(item => item.scope === 'external');
  const expected = approvals.map(item => item.stepId);
  const batches = graph?.batches;
  const ordered = Array.isArray(batches) && batches.every(Array.isArray) ? batches.flat().filter(id => expected.includes(id)) : [];
  if (consent && (!ordered.includes(consent.stepId) || !isDeepStrictEqual(ordered.toSorted(), expected.toSorted()) ||
      !Array.isArray(graph.plan.steps) || !graph.plan.steps.some(step => step?.id === consent.stepId && step.capability === consent.tool))) {
    throw staleAction();
  }
  return { mcpApprovals, expected, ordered };
}

function actionReservation({ consent, owner, task, taskSignal, lease, credentialVersion, limits, proofs }) {
  return (step, offer, args, identity, validateEvidence) => lease.mutate(async db => {
    if (!consent || consent.stepId !== step.id || !isDeepStrictEqual([args, identity], [consent.arguments, consent.identity])) {
      throw staleAction();
    }
    const pinned = { ...identity, actionId: consent.id };
    const validate = async (connection, reserved) => {
      await validateEvidence?.(connection);
      await verifyWebAction(connection, consent, credentialVersion, offer, taskSignal);
      if ((reserved || proofs.size) && !isDeepStrictEqual((await lease.guard(connection)).graph, task.graph)) throw staleAction();
      for (const check of proofs.values()) await check(connection, reserved);
    };
    await validate(db);
    if (!await reserveTaskAttempt(db, owner, step.id, pinned, limits)) throw staleAction();
    const revalidate = async connection => {
      const rows = await readTaskAttempts(connection, owner.id, { lock: true });
      const reserved = rows.find(row => row.stepId === step.id);
      if (reserved?.version !== owner.version || reserved.receipt !== null || !isDeepStrictEqual(reserved.identity, pinned)) throw staleAction();
      await validate(connection, reserved);
    };
    return Object.freeze({ id: consent.id, ...consent.resolved, ...(offer.external && { revalidate }) });
  });
}

async function taskCheckpoint(pool, { task, owner, requestScope, limits, resumedExpired, taskSignal, lease, consent, onProposal, viewer }) {
  const { mutate, guard } = lease;
  const { credentialVersion } = requestScope;
  const { mcpApprovals, expected, ordered } = approvalSchedule(task.graph, consent);
  const attempts = new Map((await readTaskAttempts(pool, task.id)).map(attempt => [attempt.stepId, attempt]));
  const actor = { id: owner.account, version: credentialVersion, viewer };
  const proofs = new Map();
  let proposedStep, reference;
  return {
    inputs: task.inputs,
    approvalCount: expected.length,
    mcpApprovals,
    probes: consent && mcpApprovals && probeCheckpoint({ task, owner, consent, limits, lease }),
    get pendingReference() { return reference; },
    credentialVersion,
    attempts,
    async checkSelector(source, current, offers) {
      if (!consent || !mcpApprovals || proofs.has(source.id)) throw staleAction();
      const check = selectorProof({ graph: task.graph, ordered, attempts, consent, owner, actor, signal: taskSignal }, source, current, offers);
      await mutate(async db => {
        if (!isDeepStrictEqual((await guard(db)).graph, task.graph)) throw staleAction();
        await check(db);
      });
      proofs.set(source.id, check);
    },
    verifyStatus(db, effects, nextStep) {
      // A partial report ends immediately before this turn's newly prepared card.
      const end = nextStep === undefined ? ordered.length : ordered.indexOf(nextStep);
      if (!consent || consent.stepId !== effects.at(-1)?.step || !(task.graph.observed?.length || mcpApprovals) ||
          !isDeepStrictEqual(ordered.toSorted(), expected.toSorted()) || task.graph.observed && !isDeepStrictEqual(ordered, expected) ||
          proposedStep !== nextStep || end < 1 || !isDeepStrictEqual(ordered.slice(0, end), effects.map(item => item.step))) throw staleAction();
      const check = connection => verifySettlement(connection, owner, actor, effects, taskSignal, consent);
      return db ? check(db) : mutate(async connection => {
        await guard(connection);
        return check(connection);
      });
    },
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
      if (!ordered.includes(step.id)) throw staleAction();
      await guard(db);
      const card = await prepareWebAction(db, requestScope, owner, step, offer, args, identity, taskSignal);
      if (mcpApprovals) reference = approvalReference(card, ordered.indexOf(step.id));
      onProposal(card, offer);
      proposedStep = step.id;
    }),
    reserveAction: actionReservation({ consent, owner, task, taskSignal, lease, credentialVersion, limits, proofs }),
    async settle(step, receipt) {
      if (receipt.snapshot && !fitsTaskReceipt(receipt)) {
        const { snapshot, ...original } = receipt;
        receipt = original;
      }
      if (receipt.completedId && !fitsTaskReceipt(receipt)) receipt = { result: receipt.result };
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
    const checkpoint = await taskCheckpoint(pool, { task, owner, requestScope, limits, resumedExpired, taskSignal, lease, viewer,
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
    assertIntentBudget(task) {
      buildBudget(task.budget);
      const usage = { ...budget.model, generated: budget.model.generated + 1 };
      if (!taskModelBudgetAvailable(usage) || task.activeMs + budget.setupMs >= limits.timeoutMs) throw problem(422, '任务的处理额度已用完。');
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
