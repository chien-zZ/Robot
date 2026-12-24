import { isDeepStrictEqual } from 'node:util';
import { canonical, hash } from './mcp-catalog.mjs';

// A colon cannot appear in a model-proposed step ID.
export const freshTaskStep = step => step + ':fresh';
export const lookupTaskStep = step => step + ':lookup';
export const taskResultContractVersion = 1;

export function canRefreshTaskRead(attempt, identity, offer) {
  return !offer.external && offer.effect === 'read' && offer.recovery?.freshRead === true &&
    isDeepStrictEqual(attempt.identity, identity) &&
    (attempt.receipt === null || (attempt.receipt?.result?.ok === true && !offer.recovery.revalidate));
}

export function taskCapability(offer) {
  return hash(canonical({
    parameters: offer.definition.parameters, phase: offer.phase ?? null,
    effect: offer.effect, external: Boolean(offer.external), revision: offer.taskRevision ?? null,
    ...(offer.resolveAction && { authorization: true }),
    ...(offer.recovery && { recovery: offer.recovery }),
    ...(offer.lookupOperation && { lookupOperation: true }),
    ...(offer.groundedReceipt && { groundedReceipt: true }),
    // The local registry projects result schemas in a stable order before hashing them.
    ...(offer.resultSchema && { resultSchema: hash(offer.resultSchema) }),
  }));
}

export function taskGraphOffers(graph, lookup) {
  const version = graph.resultContractVersion;
  if (version !== undefined && version !== taskResultContractVersion) return;
  const offers = new Map();
  for (const { id, capability } of graph.plan.steps) {
    const offer = lookup(capability);
    if (!offer || graph.revisions[id] !== taskCapability(offer)) return;
    // Pre-F3B graphs had no result declarations. Never apply one retroactively on resume.
    if (version === undefined && offer.resultSchema) return;
    offers.set(capability, offer);
  }
  return offers;
}

export function taskAttemptIdentity(step, offer, args, outcomes, credentialVersion) {
  const dependencies = step.dependsOn.map(id => {
    const { identity, result, evidence } = outcomes.get(id);
    return [id, hash(canonical(offer.resolveAction ? [identity, result, evidence ?? null] : [identity, result]))];
  });
  const normalize = offer.resolveAction ? undefined : offer.canonicalArguments;
  const normalized = normalize?.(args) ?? args;
  return { capability: step.capability, revision: taskCapability(offer), input: hash(canonical(normalized)), dependencies,
    ...(normalize && { normalized: true }),
    ...(offer.lookupOperation && { lookupCredentialVersion: credentialVersion }) };
}

export async function reusableTaskReceipt(attempt, identity, offer, activeSignal, restoreEvidence) {
  const receipt = attempt.receipt;
  if (!receipt?.result?.ok || offer.external || !isDeepStrictEqual(attempt.identity, identity)) return;
  activeSignal.throwIfAborted();
  if (await offer.authorizeReuse?.(activeSignal)) return;
  if (offer.recovery?.revalidate) {
    if (!await restoreEvidence?.(receipt.result, activeSignal, receipt.evidence)) return;
  } else if (!offer.recovery?.deterministic) return;
  activeSignal.throwIfAborted();
  return receipt;
}
