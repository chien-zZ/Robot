import assert from 'node:assert/strict';
import test from 'node:test';
import { actionAdapter, actionReceipt, attestSnapshot, bindOperationReceipt, offerRevision, previewEvidence } from '../mcp-actions.mjs';
import { externalName } from '../mcp-catalog.mjs';
import { bindTaskArguments } from '../task-bindings.mjs';
import { toolLoop } from '../tool-loop.mjs';
import { toolSuccess } from '../tool-result.mjs';
import { runTaskExecution } from '../web-task-execution.mjs';
import { selectorProof } from '../web-task-lineage.mjs';
import { taskAttemptIdentity } from '../web-task-receipts.mjs';

const actor = { id: 'client', version: 6, viewer: { live: () => true } };
const owner = { id: 'task', account: actor.id, thread: 'room', request: 'last' };
const schema = { type: 'object', properties: { operationId: { type: 'string' } } };
const from = (ref, key) => ({ source: 'result', ref, path: [key] });
const member = (id, server) => ({ id, remote_name: id, server_id: server, server_name: 'Same label',
  grant_id: server + '-grant', personal: true, server_revision: 1, tool_revision: 1, config_revision: 1,
  dispatch_revision: 1, tool_dispatch_revision: 1, fingerprint: id, definition: { schema } });

function result(source, value, approved) {
  const data = { source: 'untrusted_external_data', value };
  attestSnapshot(data, value, source);
  if (approved) assert.ok(bindOperationReceipt(data, { ...value, operationId: approved }, approved));
  return toolSuccess(externalName(source.id), data);
}

function flatReceipt(mode, offer, original, after) {
  const properties = { plant: { type: 'string' }, aisle: { type: 'string' }, stamp: { type: 'integer' }, remaining: { type: 'number' } };
  if (mode !== 'flat-untyped') offer.resultSchema = { type: 'object', properties, additionalProperties: true };
  if (mode === 'flat-unknown') original.other = after.other = 'undeclared';
  if (mode === 'flat-original-gap') delete original.remaining;
  if (mode === 'flat-refresh-gap') delete after.remaining;
  if (mode === 'flat-unsupported') {
    properties.remaining = { type: 'array', items: { type: 'number' } };
    original.remaining = [9];
    after.remaining = [4];
  }
  const payload = { status: 'completed', ...after, description: 'Service note' };
  if (mode === 'flat-conflict') payload.remaining = 8;
  if (mode === 'flat-missing') delete payload.remaining;
  if (mode === 'flat-wrong-type') payload.remaining = String(after.remaining);
  if (mode === 'flat-rival') payload.alternative = { ...after };
  if (mode === 'flat-duplicate') payload.description = after.aisle;
  if (mode === 'flat-alias') payload.Plant = 'mint';
  if (mode === 'flat-drift') after.remaining++;
  return payload;
}

function fixture(mode) {
  const root = member('orchard', mode === 'foreign' ? 'elsewhere' : 'east');
  if (mode === 'grant') root.grant_id = 'different';
  const child = member('trays', 'west'), second = { ...member('seal', 'west'), risk: 'R1', definition: { schema, writable: true } };
  const first = { ...member('prune', 'east'), risk: 'R1', definition: { schema, writable: true, helpers: { preview: 'view', receipt: 'proof' } } };
  const members = [first, member('view', 'east'), member('proof', 'east')];
  const catalog = [...members, root, child, second];
  const offers = new Map(catalog.map(item => {
    const name = externalName(item.id);
    return [name, { definition: { name, parameters: schema }, external: true, personal: true, effect: 'read',
      taskRevision: offerRevision(item), authorizeReuse() {}, validate: () => true }];
  }));
  Object.assign(offers.get(externalName(first.id)), actionAdapter(members, actor), { effect: 'staged_write' });
  Object.assign(offers.get(externalName(second.id)), actionAdapter([second], actor), { effect: 'staged_write' });
  const steps = [
    { id: 'seed', capability: externalName(root.id), dependsOn: [], arguments: {} },
    { id: 'tray', capability: externalName(child.id), dependsOn: ['seed'], arguments: { lane: from('seed', 'aisle') } },
    { id: 'cut', capability: externalName(first.id), dependsOn: ['seed'], arguments: { plant: from('seed', 'plant'), rev: from('seed', 'stamp') } },
    { id: 'pack', capability: externalName(second.id), dependsOn: mode === 'direct' ? ['tray', 'seed'] : ['tray'],
      arguments: { lot: from('tray', 'batch') } },
  ];
  const original = { plant: 'citrus', aisle: 'F3', stamp: 1, remaining: 9 };
  const after = { ...original, stamp: 2, remaining: 4 };
  if (mode === 'link') after.aisle = 'F4';
  if (mode === 'target') after.plant = 'mint';
  const payload = mode.startsWith('flat') ? flatReceipt(mode, offers.get(externalName(root.id)), original, after)
    : { status: 'completed', record: structuredClone(after) };
  if (mode === 'partial') delete payload.record.remaining;
  if (mode === 'ambiguous') payload.alternative = { ...after };
  if (mode === 'drift') after.extra = 'changed';
  const saved = [result(root, original), result(child, { batch: 'LX', edition: 1 }), result(first, payload, 'approved')];
  const attempts = new Map(), outcomes = new Map();
  const sources = [root, child].map(item => [item.id, offerRevision(item)]);
  const cards = [];
  for (const [index, step] of steps.entries()) {
    const offer = offers.get(step.capability);
    const args = bindTaskArguments(step.arguments, outcomes);
    const identity = taskAttemptIdentity(step, offer, args, outcomes, actor.version);
    const id = index === 2 ? 'approved' : 'next';
    if (index >= 2) cards.push({ id, stepId: step.id, identity, tool: step.capability, arguments: args, accountId: actor.id,
      taskId: owner.id, threadId: owner.thread, credentialVersion: actor.version, adapterRevision: offer.taskRevision,
      requestId: index === 2 ? 'initial' : 'progress', mcpSources: sources,
      resolved: { actor: actor.id, workspace: 'Same label', target: 'untrusted', impact: 'private',
        evidence: previewEvidence(offer.taskRevision, args, '1') } });
    if (index === 3) break;
    const receipt = actionReceipt(saved[index]);
    attempts.set(step.id, { stepId: step.id, version: index === 2 ? 3 : 1, receipt, identity: index === 2 ? { ...identity, actionId: id } : identity });
    outcomes.set(step.id, { result: saved[index], identity });
  }
  const cut = attempts.get('cut');
  if (mode === 'unproven' || mode === 'flat-unproven') delete cut.receipt.completedId;
  if (mode === 'identity') cut.identity.input = 'altered';
  const current = mode === 'redacted' ? structuredClone(result(root, after)) : result(root, after);
  if (mode === 'redacted') attestSnapshot(current.data, { ...after, remaining: 'hidden' }, root);
  const fresh = [current, result(child, { batch: 'LX', edition: mode === 'later' ? 2 : 1 })];
  return { offers, steps, cards, attempts, fresh, catalog };
}

async function resume(protocol, mode, writes) {
  const { offers, steps, cards, attempts, fresh, catalog } = fixture(mode);
  const [proposal, consent] = cards;
  const signal = new AbortController().signal;
  const graph = { observed: ['seed', 'tray'], plan: { steps } };
  const stored = structuredClone([...attempts.values()]);
  const db = { async query(sql) {
    if (sql.includes('SELECT step_id AS')) return { rows: stored };
    if (sql.includes('SELECT e.payload')) return { rows: [{ proposal: consent, owner: owner.request, live: true,
      decision: { value: 'approve', eventId: owner.request } }] };
    if (sql.includes('SELECT a.step_id')) return { rows: [{ ...stored[2], step: 'cut', eventId: 'progress', proposal }] };
    if (sql.includes('t.remote_name')) return { rows: catalog };
    return { rows: [{ execution_revision: 1, dispatch_revision: 1, revision: 1, enabled: true, state: 'approved' }] };
  } };
  let check;
  const checkpoint = { attempts, credentialVersion: actor.version,
    async checkSelector(step, current, active) {
      check = selectorProof({ graph, ordered: ['cut', 'pack'], attempts, consent, owner, actor, signal }, step, current, active);
      await check(db);
    },
    async reserveAction(step, offer, args, identity) {
      assert.deepEqual([step.id, args, identity], [consent.stepId, consent.arguments, consent.identity]);
      if (mode === 'revoked') catalog[0].grant_id = 'new';
      if (mode === 'reservation') stored[2].identity.actionId = 'other';
      await check(db);
      return { id: consent.id };
    },
    settle: () => true,
  };
  const client = { select: run => run({ protocol, model: 'offline' }), postCandidate(candidate, path, body) {
    const messages = protocol === 'chat' ? body.messages : body.input;
    assert.equal(JSON.parse(messages.at(-1).content).taskExecution[0].data.stamp, 1);
    return { response: { ok: true }, parsed: { protocol, text: '收到响应', toolCalls: [], finishReason: protocol === 'chat' ? 'stop' : 'completed' } };
  } };
  return runTaskExecution(client, { offered: offers }, steps.map(step => [step]), {
    checkpoint, signal, workSignal: signal, workDeadline: Infinity, input: [], taskGoal: '修剪后装箱', toolLoop: toolLoop(),
    approvedStep: 'pack', actionDecision: true, observed: graph.observed,
  }, {
    async dispatch(step, offer, args, guard, reserve) {
      if (!reserve) return { result: fresh[steps.indexOf(step)] };
      await reserve();
      writes.push(step.id);
      return { result: toolSuccess(step.capability, { received: true }) };
    },
    grounding() {}, render: parsed => parsed.text,
  });
}

for (const protocol of ['chat', 'responses']) {
  test(protocol + ' all declared fields in a flat receipt with separate scalar metadata preserve the original lookup', async () => {
    const writes = [];
    assert.equal(await resume(protocol, 'flat', writes), '收到响应');
    assert.deepEqual(writes, ['pack']);
  });
  test(protocol + ' exact previous receipt preserves the approved typed lookup and original evidence', async () => {
    const writes = [];
    assert.equal(await resume(protocol, 'exact', writes), '收到响应');
    assert.deepEqual(writes, ['pack']);
  });
  for (const mode of ['drift', 'foreign', 'grant', 'redacted', 'ambiguous', 'unproven', 'partial', 'link', 'target', 'direct',
    'identity', 'later', 'reservation', 'revoked', 'flat-conflict', 'flat-missing', 'flat-wrong-type', 'flat-untyped',
    'flat-unknown', 'flat-original-gap', 'flat-refresh-gap', 'flat-unsupported', 'flat-rival', 'flat-duplicate',
    'flat-alias', 'flat-drift', 'flat-unproven']) {
    test(protocol + ' linked approval stays stale on ' + mode, async () => {
      const writes = [];
      await assert.rejects(resume(protocol, mode, writes), { status: 409, details: { code: 'WEB_ACTION_STALE' } });
      assert.deepEqual(writes, []);
    });
  }
}
