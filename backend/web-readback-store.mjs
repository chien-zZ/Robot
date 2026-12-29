import { isDeepStrictEqual } from 'node:util';
import { offerRevision } from './mcp-actions.mjs';
import { canonical, externalName, hash } from './mcp-catalog.mjs';
import { approvedOffers, liveOffer } from './mcp-dispatch.mjs';
import { saveWebAction, staleAction } from './web-task-actions.mjs';
import { readTaskAttempts, reserveTaskAttempt, settleTaskAttempt } from './web-task-attempts.mjs';

const states = new Set(['satisfied', 'pending', 'failed', 'not_met']);
const probeKey = (step, pass) => step + ':verify:' + pass;
const binding = (input, state, result) => hash([input, state, canonical(result)]);

function probeIdentity(card, pass, capability, revision) {
  // A disjoint input digest keeps probe accounting out of normal read deduplication.
  const input = hash(['verify', card.taskId, card.stepId, card.id, pass, capability, revision]);
  return { capability, revision, input };
}

function probeCapacity(graph, attempts, limits, offer) {
  // Reserve the entire plan. Each probe, even if interrupted, occupies a separate batch.
  const used = attempts.filter(row => /:verify:[12]$/u.test(row.stepId)).length;
  const remaining = graph.plan.steps.filter(step => !attempts.some(row => row.stepId === step.id));
  const dispatches = [...attempts.map(row => row.identity), ...remaining];
  const perTool = Math.min(limits.toolDispatchesPerTool, offer.limits.callsPerTurn ?? Infinity);
  return Math.min(limits.toolBatches - graph.batches.length - used, limits.toolDispatches - dispatches.length,
    perTool - dispatches.filter(item => item.capability === offer.definition.name).length);
}

export function probeCheckpoint({ task, owner, consent, limits, lease }) {
  const run = work => lease.mutate(async db => {
    if (!isDeepStrictEqual((await lease.guard(db)).graph, task.graph)) throw staleAction();
    const attempts = await readTaskAttempts(db, owner.id, { lock: true });
    const effect = attempts.find(row => row.stepId === consent.stepId);
    if (effect?.version !== owner.version || !effect.receipt?.result?.ok || effect.receipt.completedId ||
        !isDeepStrictEqual(effect.identity, { ...consent.identity, actionId: consent.id })) throw staleAction();
    return work(db, attempts, effect.receipt.result);
  });
  return {
    capacity(offers) {
      return run((db, attempts) => new Map(offers.map(offer => [offer, probeCapacity(task.graph, attempts, limits, offer)])));
    },
    reserve(offer, pass) {
      return run((db, attempts) => {
        if (probeCapacity(task.graph, attempts, limits, offer) < 1) return false;
        const identity = probeIdentity(consent, pass, offer.definition.name, hash(offer.taskRevision));
        return reserveTaskAttempt(db, owner, probeKey(consent.stepId, pass), identity, limits);
      });
    },
    settle(passes, observation, unavailable, checkedPass) {
      return run(async (db, attempts, result) => {
        if (unavailable && !observation) await saveWebAction(db, owner.account, owner.request, { unavailableRead: consent.id });
        for (const [pass, offer] of passes) {
          const key = probeKey(consent.stepId, pass);
          const input = attempts.find(row => row.stepId === key)?.identity.input;
          const valid = observation?.pass === pass && observation.offer === offer && states.has(observation.state);
          const state = valid ? observation.state : !observation && checkedPass === pass ? 'inconclusive' : undefined;
          const receipt = state ? { state, binding: binding(input, state, result) } : {};
          await settleTaskAttempt(db, owner, key, receipt);
        }
      });
    },
  };
}

// On a later approval the current MCP turn need not have used the earlier read.
// Revalidate that exact read, including the grant and all dispatch revisions.
export async function observationFor(db, actor, row) {
  const { probe, proposal: card } = row;
  if (!probe?.receipt?.state) return;
  const { identity, receipt, step } = probe;
  const pass = [1, 2].find(index => step === probeKey(card.stepId, index));
  const offers = await approvedOffers(db, actor);
  const source = offers.find(item => externalName(item.id) === card.tool);
  const read = offers.find(item => externalName(item.id) === identity.capability);
  if (!pass || !(states.has(receipt.state) || receipt.state === 'inconclusive') || !source?.grant_id || !read?.personal || read.risk || read.helper ||
      receipt.binding !== binding(identity.input, receipt.state, row.receipt.result) ||
      read.server_id !== source.server_id || read.grant_id !== source.grant_id ||
      !isDeepStrictEqual(identity, probeIdentity(card, pass, identity.capability, hash(offerRevision(read))))) throw staleAction();
  try { await liveOffer(db, read, actor, { dispatched: true, lock: true }); }
  catch { throw staleAction(); }
  return receipt.state;
}
