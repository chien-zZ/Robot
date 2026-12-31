import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { canonical, externalName, hash, validMcpArguments } from './mcp-catalog.mjs';
import { approvedOffers, liveOffer } from './mcp-dispatch.mjs';
import { renewGrants } from './mcp-connections.mjs';
import { externalNamePattern } from './mcp-tool-name.mjs';
import { staleAction } from './web-task-actions.mjs';
import { assertDurableWebAccess } from './web-intent-context.mjs';
import { toolSuccess } from './tool-result.mjs';
import { first } from './storage-query.mjs';

const present = value => typeof value === 'string' && Boolean(value.trim());
const completedCalls = new WeakMap();
const snapshots = new WeakMap();

// Only a lossless structured response under a personal grant can witness a
// later refresh. This tag is host metadata, outside the model/tool payload.
export function attestSnapshot(data, structured, offer) {
  if (structured && offer.personal && offer.server_id && offer.grant_id && isDeepStrictEqual(data.value, structured)) {
    snapshots.set(data, hash([offer.server_id, offer.grant_id, offer.server_revision, offer.dispatch_revision]));
  }
}

export function completedOperation(data, operationId) {
  return Boolean(operationId && data?.operationId === operationId && data.status === 'completed'
    && data.found !== false && data.ok !== false && data.success !== false && data.completed !== false
    && !data.failed && !data.error && !data.isError && !data.pending);
}

// Only the negotiated response can bind a completion to the reserved ID. Keep it
// outside the untrusted payload, including when persisting the attempt.
export function bindOperationReceipt(data, response, operationId) {
  if (!completedOperation(response, operationId)) return false;
  completedCalls.set(data, operationId);
  return true;
}

export function actionReceipt(result) {
  const completedId = completedCalls.get(result.data);
  const snapshot = snapshots.get(result.data);
  return { result, ...(completedId && { completedId }), ...(snapshot && { snapshot }) };
}

export function previewEvidence(taskRevision, args, version) {
  return hash([taskRevision, hash(canonical(args)), version]);
}

export function actionMembers(offer, offers) {
  if (!offer?.risk || !offer.personal || !offer.grant_id || !offer.definition.writable) return;
  const helpers = offer.definition.helpers;
  if (!helpers) return [offer];
  const find = name => offers.find(item => item.server_id === offer.server_id && item.remote_name === name &&
    item.personal && !item.risk && item.grant_id === offer.grant_id && !item.definition.helpers);
  const preview = find(helpers.preview), receipt = find(helpers.receipt);
  if (!preview || !receipt || receipt.definition.schema.properties?.operationId?.type !== 'string') return;
  return [offer, preview, receipt];
}

export function offerRevision(offer) {
  const revision = [offer.server_revision, offer.tool_revision, offer.dispatch_revision, offer.tool_dispatch_revision];
  if (offer.personal) revision.push(offer.server_id, offer.server_name, offer.grant_id, offer.fingerprint);
  return revision;
}

function actionSummary(write, args) {
  const entries = Object.entries(canonical(args)).map(([key, value]) => JSON.stringify(key) + ':' + JSON.stringify(value));
  const samples = entries.filter(text => Buffer.byteLength(text) <= 80).slice(0, 2);
  const description = [...(write.definition.description || '执行一次外部变更')];
  const impact = description.slice(0, 100).join('') + (description.length > 100 ? '…' : '');
  const more = entries.length > samples.length ? '（共 ' + entries.length + ' 项参数）' : '';
  const first = samples[0] ?? (entries.length ? [...entries[0]].slice(0, 40).join('') + '…' : '');
  return {
    target: [write.remote_name, first].filter(Boolean).join(' '),
    impact: [impact, samples[1]].filter(Boolean).join(' · ') + more,
  };
}

export function actionAdapter(members, actor, lookup, saved) {
  const [write, preview, receipt] = members;
  const taskRevision = hash([actor.id, members.map(item => [item.id, offerRevision(item), item.risk])]);
  let snapshot;
  return {
    taskRevision,
    operation: Object.freeze({ name: write.remote_name, receipt: Boolean(receipt) }),
    async loadPreview(args, signal) {
      if (!preview) return;
      const result = await lookup(preview).execute(args, { signal });
      const value = result?.data?.value;
      if (!result?.ok || !['target', 'impact', 'version'].every(key => present(value?.[key]))) throw staleAction();
      snapshot = { target: value.target, impact: value.impact, version: value.version, input: hash(canonical(args)) };
    },
    async resolveAction(args, { db, scope }) {
      if (scope.accountId !== actor.id || !validMcpArguments(write.definition.schema, args)) return;
      try {
        for (const member of members) await liveOffer(db, member, actor, { lock: true, reuse: true });
      } catch { return; }
      if (saved && preview) return saved;
      const input = hash(canonical(args));
      if (preview && snapshot?.input !== input) return;
      const workspace = write.server_name;
      const { target, impact } = snapshot
        ? { target: snapshot.target, impact: snapshot.impact + '（版本 ' + snapshot.version + '）' }
        : actionSummary(write, args);
      return { actor: actor.id, workspace, target, impact: write.remote_name + ' · ' + impact,
        evidence: previewEvidence(taskRevision, args, snapshot?.version) };
    },
    async checkReceipt(operationId, signal) {
      if (!receipt) return;
      const result = await lookup(receipt).execute({ operationId }, { signal });
      const data = { source: 'untrusted_external_data', value: { confirmed: true } };
      if (!result?.ok || !bindOperationReceipt(data, result.data?.value, operationId)) return;
      return toolSuccess(externalName(write.id), data);
    },
  };
}

// Refresh outside the approval transaction. currentAction still checks every pinned grant and tool revision under lock.
export async function renewActionGrants(pool, key, actor, proposal) {
  if (!externalNamePattern.test(proposal.tool) || actor.id !== proposal.accountId || actor.version !== proposal.credentialVersion) return;
  const offers = await approvedOffers(pool, actor, { forRenewal: true });
  const pinned = actionOffers(offers, actor, proposal);
  if (!pinned) return;
  const pins = Object.fromEntries([...pinned.members, ...pinned.sources].filter(row => row.personal).map(row => [row.server_id, row.grant_id]));
  const toolIds = [proposal.tool.slice('mcp_'.length), ...(proposal.mcpSources ?? []).map(([id]) => id)];
  await renewGrants(pool, key, actor, { pins, toolIds });
}

function actionOffers(offers, actor, proposal) {
  const write = offers.find(item => externalName(item.id) === proposal.tool);
  const members = actionMembers(write, offers);
  if (!members) return;
  const adapter = actionAdapter(members, actor, undefined, proposal.resolved);
  if (actor.version !== proposal.credentialVersion || proposal.adapterRevision !== adapter.taskRevision) return;
  const sources = [];
  for (const [id, revision] of proposal.mcpSources ?? []) {
    const source = offers.find(item => item.id === id);
    if (!source || !isDeepStrictEqual(offerRevision(source), revision)) return;
    sources.push(source);
  }
  return { members, adapter, sources };
}

export async function currentAction(db, actor, proposal) {
  const pinned = actionOffers(await approvedOffers(db, actor), actor, proposal);
  if (!pinned) throw staleAction();
  for (const source of pinned.sources) {
    try { await liveOffer(db, source, actor, { lock: true, reuse: true }); }
    catch { throw staleAction(); }
  }
  return pinned.adapter;
}

export async function reconcileAction(runtime, actor, proposal, policy) {
  if (actor.version !== proposal.credentialVersion || actor.id !== proposal.accountId) return;
  const signal = AbortSignal.timeout(10000);
  const scope = { ...proposal, attempt: proposal.requestAttempt };
  const turn = await runtime.turn(actor, randomUUID(), signal, policy,
    db => assertDurableWebAccess(runtime.pool, scope, db, 'completed'));
  try {
    const offer = turn?.offers.find(item => item.definition.name === proposal.tool);
    if (offer?.taskRevision !== proposal.adapterRevision || !offer.checkReceipt) return;
    const result = await offer.checkReceipt(proposal.id, signal);
    if (result) return { result, assertDelivery: turn.assertDelivery };
  } finally { turn?.close(); }
}

export async function storeReconciliation(db, actor, row, proof) {
  if (!proof || row.decision?.value !== 'approve' || row.reservedAction !== row.proposal.id) return;
  const proposal = row.proposal;
  const adapter = await currentAction(db, actor, proposal);
  const receipt = actionReceipt(proof.result);
  if (!adapter.operation.receipt || receipt.completedId !== proposal.id || proof.result.tool !== proposal.tool) return;
  const resolved = await adapter.resolveAction(proposal.arguments, { db, scope: proposal });
  if (!isDeepStrictEqual(resolved, proposal.resolved)) return;
  await proof.assertDelivery(db);
  return first(db, `UPDATE web_task_attempts SET receipt=$4 WHERE task_id=$1 AND step_id=$2 AND identity->>'actionId'=$3
    AND receipt IS NULL RETURNING step_id`, [proposal.taskId, proposal.stepId, proposal.id, receipt]);
}
