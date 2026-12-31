import { isDeepStrictEqual as equal } from 'node:util';
import { actionReceipt, completedOperation, previewEvidence } from './mcp-actions.mjs';
import { externalName } from './mcp-catalog.mjs';
import { bindTaskArguments } from './task-bindings.mjs';
import { resultPathValue, validResultKey } from './task-result-schema.mjs';
import { toolEvidenceData, hasToolEvidence } from './tool-result.mjs';
import { staleAction } from './web-task-actions.mjs';
import { readTaskAttempts } from './web-task-attempts.mjs';
import { ambiguousSelection, observedEvidence } from './web-task-execution.mjs';
import { taskAttemptIdentity } from './web-task-receipts.mjs';
import { verifyPreviousEffects } from './web-task-status.mjs';

const object = value => value != null && Object.getPrototypeOf(value) === Object.prototype;
const scalar = value => typeof value === 'string' ? Boolean(value.trim()) : Number.isSafeInteger(value);

// Only the original read schema defines the record. Receipt metadata can
// neither fill a missing field nor provide a competing selector or record.
function flatRecord(payload, before, fresh, schema) {
  if (schema?.type !== 'object' || !object(schema.properties)) return false;
  const fields = Object.keys(schema.properties);
  if (!fields.length || [before, fresh].some(record => Object.keys(record).length !== fields.length ||
      resultPathValue(record, [], schema) === undefined)) return false;
  for (const key of fields) {
    if (!validResultKey(key) || !['string', 'boolean', 'integer', 'number'].includes(schema.properties[key].type) ||
        !Object.hasOwn(before, key) || !Object.hasOwn(fresh, key) || !Object.hasOwn(payload, key) || !equal(payload[key], fresh[key])) return false;
  }
  const names = new Set(fields.map(key => key.toLowerCase()));
  const values = new Set([...Object.values(before), ...Object.values(fresh)]);
  return Object.entries(payload).every(([key, value]) => Object.hasOwn(schema.properties, key) ||
    validResultKey(key) && !names.has(key.toLowerCase()) && (scalar(value) || typeof value === 'boolean') && !values.has(value));
}

function attests(receipt, card, before, fresh, schema) {
  const data = toolEvidenceData(receipt.result);
  if (!object(data) || receipt.completedId !== card.id || Object.hasOwn(data, 'operationId') ||
      !completedOperation({ ...data, operationId: receipt.completedId }, card.id)) return false;
  const { status, ...payload } = data;
  if (Object.keys(payload).some(key => Object.hasOwn(before, key) || Object.hasOwn(fresh, key))) {
    return flatRecord(payload, before, fresh, schema);
  }
  const records = Object.values(payload).filter(value => value && typeof value === 'object');
  return records.length === 1 && equal(records[0], fresh);
}

function occurrences(value, needle) {
  if (!value || typeof value !== 'object') return Number(value === needle);
  return Object.values(value).reduce((sum, child) => sum + occurrences(child, needle), 0);
}

function unchanged(binding, before, after, schema) {
  const value = resultPathValue(before, binding.path, schema);
  return scalar(value) && value === resultPathValue(after, binding.path, schema) &&
    occurrences(before, value) === 1 && occurrences(after, value) === 1;
}

function sameSelection(write, card, before, after, schema) {
  let stable = false;
  for (const [key, binding] of Object.entries(write.arguments)) {
    if (binding.source !== 'result') continue;
    if (binding.ref !== write.dependsOn[0]) return false;
    const value = card.arguments[key];
    if (!scalar(value) || occurrences(before, value) !== 1) return false;
    const version = previewEvidence(card.adapterRevision, card.arguments, String(value)) === card.resolved.evidence;
    if (unchanged(binding, before, after, schema)) {
      if (!version) stable = true;
      continue;
    }
    // Only the actual version sealed by the approved preview can advance.
    const next = resultPathValue(after, binding.path, schema);
    if (!version || !scalar(next) || typeof next !== typeof value || next === value) return false;
  }
  return stable;
}

function cites(card, read) {
  return card.mcpSources?.some(([id, revision]) => externalName(id) === read.definition.name && equal(revision, read.taskRevision));
}

// Restrict the changed source to one prior effect and a single typed lookup
// edge. Direct citations (including conditions) always retain exact refresh.
function edge(graph, source, target, offers, before, after) {
  const steps = graph.plan.steps;
  const uses = steps.filter(step => step.dependsOn.includes(source.id));
  const reads = uses.filter(step => graph.observed.includes(step.id));
  const writes = uses.filter(step => !graph.observed.includes(step.id));
  const [query] = reads, [write] = writes;
  if (source.dependsOn.length || reads.length !== 1 || writes.length !== 1 || query.dependsOn.length !== 1 ||
      write.dependsOn.length !== 1 || write === target || !target.dependsOn.includes(query.id) ||
      target.dependsOn.includes(write.id) || Object.values(target.arguments).some(binding =>
        binding.source === 'result' && [source.id, write.id].includes(binding.ref))) throw staleAction();
  const lookup = offers.get(query.capability);
  const inputs = Object.entries(query.arguments);
  const [key, link] = inputs[0] ?? [];
  const schema = offers.get(source.capability).resultSchema;
  if (!lookup?.external || !lookup.personal || lookup.effect !== 'read' || inputs.length !== 1 || link.source !== 'result' || link.ref !== source.id ||
      !unchanged(link, before, after, schema) || !lookup.validate({ [key]: resultPathValue(after, link.path, schema) })) throw staleAction();
  return { query, write, lookup, schema };
}

function originalSteps(graph, attempts, offers, ordered, consent) {
  const outcomes = new Map();
  const effects = [];
  const end = ordered.indexOf(consent.stepId);
  if (end < 1) throw staleAction();
  for (const id of [...graph.observed, ...ordered.slice(0, end)]) {
    const step = graph.plan.steps.find(item => item.id === id);
    const offer = offers.get(step?.capability);
    const saved = attempts.get(id);
    if (!offer || !saved || step.dependsOn.some(ref => !outcomes.has(ref))) throw staleAction();
    const result = saved?.receipt?.result;
    const args = bindTaskArguments(step.arguments, outcomes);
    if (!args || !offer.validate(args) || !hasToolEvidence(result) || result.error || result.tool !== step.capability) throw staleAction();
    const identity = taskAttemptIdentity(step, offer, args, outcomes, consent.credentialVersion);
    const expected = offer.resolveAction ? { ...identity, actionId: saved.identity.actionId } : identity;
    if (!equal(expected, saved.identity)) throw staleAction();
    outcomes.set(id, { result, identity, resultSchema: offer.resultSchema, evidence: observedEvidence(graph, id, offer) });
    if (offer.resolveAction) effects.push({ step: id, offer, args, identity, result });
  }
  return effects;
}

export function selectorProof({ graph, ordered, attempts, consent, owner, actor, signal }, source, current, offers) {
  const target = graph.plan.steps.find(item => item.id === consent.stepId);
  const read = offers.get(source.capability);
  const prior = attempts.get(source.id)?.receipt;
  const before = toolEvidenceData(prior?.result), after = toolEvidenceData(current);
  if (!graph.observed?.includes(source.id) || !read?.external || !read.personal || !offers.get(target?.capability)?.external ||
      !object(before) || !object(after) || !prior.snapshot || actionReceipt(current).snapshot !== prior.snapshot ||
      !equal(current, { ...prior.result, data: { ...prior.result.data, value: after } })) throw staleAction();
  const { query, write, lookup, schema } = edge(graph, source, target, offers, before, after);
  const refreshed = new Map([[source.id, { result: current, resultSchema: schema }]]);
  for (const step of [query, write]) {
    if (ambiguousSelection(step, refreshed, offers.get(step.capability)?.definition.parameters)) throw staleAction();
  }
  const effects = originalSteps(graph, attempts, offers, ordered, consent);
  const index = effects.findIndex(effect => effect.step === write.id);
  if (index < 0 || !effects[index].offer.external || !cites(consent, read) || !cites(consent, lookup) ||
      !attempts.get(query.id).receipt.snapshot) throw staleAction();
  return async (db, reserved) => {
    const stored = await readTaskAttempts(db, owner.id, { lock: true });
    const expected = reserved ? new Map(attempts).set(consent.stepId, reserved) : attempts;
    if (stored.length !== expected.size || stored.some(row => !equal(row, expected.get(row.stepId)))) throw staleAction();
    const approvals = await verifyPreviousEffects(db, owner, actor, effects, signal, consent, reserved);
    const { proposal, receipt } = approvals[index];
    if (receipt.snapshot !== prior.snapshot || !cites(proposal, read) || !attests(receipt, proposal, before, after, schema) ||
        !sameSelection(write, proposal, before, after, schema)) throw staleAction();
  };
}
