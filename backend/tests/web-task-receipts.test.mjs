import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canRefreshTaskRead, reusableTaskReceipt, taskAttemptIdentity, taskCapability, taskGraphOffers, taskResultContractVersion,
} from '../web-task-receipts.mjs';
import { turnTools } from '../assistant-tools.mjs';
import { canonical, hash } from '../mcp-catalog.mjs';
import { copyResultSchema } from '../task-result-schema.mjs';
import { runTaskExecution } from '../web-task-execution.mjs';
import { resumeWebAction } from '../web-task-graph.mjs';
import { toolLoop } from '../tool-loop.mjs';
import { toolSuccess } from '../tool-result.mjs';

test('result contract changes fence existing attempts and graphs at the same tool revision', async () => {
  const step = { id: 'read', capability: 'read', dependsOn: [] };
  const plain = { effect: 'none', definition: { parameters: {} }, taskRevision: 1, recovery: { deterministic: true } };
  const contract = properties => copyResultSchema({ type: 'object', properties, additionalProperties: false });
  const count = { type: 'integer' }, label = { type: 'string' };
  const typed = { ...plain, resultSchema: contract({ count, label }) };
  const reordered = { ...plain, resultSchema: contract({ label, count }) };
  const legacy = hash(canonical({ parameters: {}, phase: null, effect: 'none', external: false, revision: 1, recovery: plain.recovery }));
  assert.equal(taskCapability(plain), legacy);
  assert.equal(taskCapability(reordered), taskCapability(typed));
  const graph = { plan: { steps: [step] }, revisions: { read: taskCapability(typed) }, resultContractVersion: taskResultContractVersion };
  const identity = offer => taskAttemptIdentity(step, offer, {}, new Map());
  const receipt = { result: toolSuccess('read', { count: 779, label: '北柜' }) };
  const attempt = { identity: identity(typed), receipt };
  const signal = AbortSignal.timeout(1000);
  assert.equal(taskGraphOffers(graph, () => reordered).get('read'), reordered);
  assert.equal(await reusableTaskReceipt(attempt, identity(reordered), reordered, signal), receipt);
  for (const changed of [plain, { ...typed, resultSchema: contract({ count: label, label }) }, { ...typed, taskRevision: 2 }]) {
    assert.equal(taskGraphOffers(graph, () => changed), undefined);
    assert.equal(await reusableTaskReceipt(attempt, identity(changed), changed, signal), undefined);
    await assert.rejects(resumeWebAction({}, { signal, deadline: performance.now() + 1000, toolLoop: toolLoop(),
      tasks: { adopt: async () => ({ graph, signal, inputs: {}, deadline: performance.now() + 1000 }) } }, [], '',
    () => ({ offer: () => changed })), { status: 409 });
  }
  const { resultContractVersion, ...withoutVersion } = graph;
  assert.equal(taskGraphOffers(withoutVersion, () => typed), undefined);
  assert.equal(taskGraphOffers(withoutVersion, () => plain), undefined);
  const prior = { ...withoutVersion, revisions: { read: legacy } };
  assert.equal(taskGraphOffers(prior, () => plain).get('read'), plain);
  assert.equal(taskGraphOffers(prior, () => ({ ...plain, taskRevision: 2 })), undefined);
  assert.equal(taskGraphOffers(prior, () => typed), undefined);
  const priorAttempt = { identity: { ...identity(plain), revision: legacy }, receipt };
  assert.equal(await reusableTaskReceipt(priorAttempt, identity(plain), plain, signal), receipt);
  assert.equal(taskGraphOffers({ ...prior, resultContractVersion }, () => plain).get('read'), plain);
});

test('unversioned graphs continue with unchanged untyped offers across tool scopes', () => {
  const tools = turnTools('请读取 https://example.test/report', {});
  const url = tools.offer('read_url');
  const mcp = { definition: { parameters: {} }, effect: 'read', external: true };
  const calc = tools.offer('calculate');
  const graph = (capability, offer) => ({ plan: { steps: [{ id: 'read', capability }] }, revisions: { read: taskCapability(offer) } });
  assert.equal(taskGraphOffers(graph('read_url', url), tools.offer).get('read_url'), url);
  assert.equal(taskGraphOffers(graph('remote', mcp), () => mcp).get('remote'), mcp);
  assert.equal(taskGraphOffers(graph('calculate', { ...calc, resultSchema: undefined }), tools.offer), undefined);
  assert.equal(taskGraphOffers({ ...graph('read_url', url), resultContractVersion: 99 }, tools.offer), undefined);
});

test('receipts require matching resolved inputs, dependencies and current evidence', async () => {
  const offer = { definition: { parameters: {} }, effect: 'none', taskRevision: 1, recovery: { deterministic: true } };
  const step = { capability: 'measure', dependsOn: [] };
  const identity = taskAttemptIdentity(step, offer, { query: 'one' }, new Map());
  const receipt = { result: { ok: true, data: 'valid' } };
  const attempt = { identity, receipt };
  const signal = new AbortController().signal;
  assert.equal(await reusableTaskReceipt(attempt, identity, offer, signal), receipt);
  assert.equal(await reusableTaskReceipt({ identity }, identity, offer, signal), undefined);
  assert.equal(await reusableTaskReceipt(attempt, { ...identity, input: 'changed' }, offer, signal), undefined);
  assert.equal(await reusableTaskReceipt(attempt, identity, { ...offer, recovery: undefined }, signal, () => true), undefined);
  const revalidation = { ...offer, effect: 'read', recovery: { revalidate: true } };
  assert.equal(await reusableTaskReceipt(attempt, identity, revalidation, signal, () => false), undefined);
  assert.equal(await reusableTaskReceipt(attempt, identity, revalidation, signal, () => true), receipt);
});

test('checkpoint identity uses the same equivalent URL inputs as ordinary tool admission', () => {
  const first = 'https://EXAMPLE.test:443/report#top';
  const second = 'https://example.test/report#summary';
  const offer = turnTools(`请读取 ${first} 和 ${second}`, {}).offer('read_url');
  const step = { capability: 'read_url', dependsOn: [] };
  const identity = url => taskAttemptIdentity(step, offer, { url }, new Map());
  assert.deepEqual(identity(first), identity(second));
  assert.notEqual(identity(first).input, identity('https://example.test/different').input);
});

test('fresh read, receipt revalidation and original-operation lookup require separate declarations', async () => {
  const definition = { parameters: {} };
  const step = { capability: 'observation', dependsOn: [] };
  const plain = { definition, taskRevision: 1, effect: 'read' };
  const fresh = { ...plain, recovery: { freshRead: true } };
  const lookup = { ...plain, lookupOperation() {} };
  const identify = offer => taskAttemptIdentity(step, offer, {}, new Map(), 0);
  const attempt = { identity: identify(fresh), receipt: null };
  assert.equal(canRefreshTaskRead(attempt, identify(fresh), fresh), true);
  assert.equal(canRefreshTaskRead(attempt, identify(plain), plain), false);
  assert.equal(canRefreshTaskRead(attempt, identify(lookup), lookup), false);
  assert.equal(canRefreshTaskRead({ ...attempt, receipt: {} }, identify(fresh), fresh), false);
  const settled = { ...attempt, receipt: { result: { ok: true } } };
  assert.equal(await reusableTaskReceipt(settled, identify(fresh), fresh, AbortSignal.timeout(1000)), undefined);
  const protectedWrite = { ...fresh, effect: 'staged_write' };
  assert.equal(canRefreshTaskRead(attempt, identify(protectedWrite), protectedWrite), false);
});

test('a result that cannot be committed does not become task evidence', async () => {
  const capability = 'get_current_time';
  const step = { id: 'one', goal: '取得时间', capability, dependsOn: [], arguments: {} };
  const offer = turnTools('取时', {}).offer(capability);
  const checkpoint = { attempts: new Map(), reserve: async () => true, settle: async () => false };
  const statuses = [];
  const answer = await runTaskExecution({}, { offered: new Map([[capability, offer]]) }, [[step]], {
    toolLoop: toolLoop(), checkpoint, workSignal: AbortSignal.timeout(1000), workDeadline: performance.now() + 1000,
    onToolCloseout: receipts => statuses.push(...receipts.map(item => item.status)),
  }, {
    dispatch: () => ({ result: toolSuccess(capability, { dateTime: '2031-01-01' }) }),
    observeOutcome: assert.fail, grounding: assert.fail,
  });
  assert.deepEqual(statuses, ['blocked']);
  assert.match(answer, /未能完成/u);
});
