import assert from 'node:assert/strict';
import test from 'node:test';
import { candidatePoster } from '../model-dispatch.mjs';
import { parseChatResponse } from '../model-adapter.mjs';
import { McpError } from '../mcp-transport.mjs';
import { createModelTurn } from '../reply.mjs';
import { toolSuccess } from '../tool-result.mjs';
import { observeEffect } from '../web-readback.mjs';
import { probeCheckpoint } from '../web-readback-store.mjs';
import { packet } from './knowledge-handoff-fixture.mjs';
import { emitCall, empty } from './web-completion-fixture.mjs';

const remote = (tool, value) => toolSuccess(tool, { source: 'untrusted_external_data', value });
const service = { id: 'private-id', name: '调色', responsibility: '核实涂层颜色', notes: 'private-note' };
const write = { service, effect: 'staged_write', definition: { name: 'adjust', description: '调整', parameters: empty } };
const read = { service, effect: 'read', definition: { name: 'inspect', description: '查看', parameters: empty }, validate: () => true,
  limits: { callsPerTurn: 5 }, taskRevision: [1] };

function durableProbes(toolBatches, prior = [], overrides = {}) {
  const task = { graph: { batches: [['prior'], ['edit'], ['next']], plan: { steps: [
    { id: 'prior', capability: 'inspect' }, { id: 'edit', capability: 'adjust' }, { id: 'next', capability: 'inspect' },
  ] } } };
  const consent = { stepId: 'edit', id: 'approved', taskId: 'task', identity: { capability: 'adjust' } };
  const attempts = [{ stepId: 'prior', identity: { capability: 'inspect' }, version: 1 }, ...prior,
    { stepId: 'edit', identity: { ...consent.identity, actionId: consent.id }, version: 3, receipt: { result: remote('adjust', true) } }];
  const db = { query(sql, values) {
    if (sql.startsWith('SELECT step_id')) return { rows: attempts };
    if (sql.startsWith('INSERT INTO web_task_attempts')) {
      const [, stepId, version, identity] = values;
      attempts.push({ stepId, version, identity });
    } else assert.match(sql, /FROM web_tasks/u);
    return { rows: [task] };
  } };
  const lease = { guard: () => task, mutate: work => work(db) };
  return probeCheckpoint({ task, owner: { id: 'task', version: 3 }, lease, consent,
    limits: { toolBatches, toolDispatches: 9, toolDispatchesPerTool: 5, ...overrides } });
}

test('batch slots include earlier approvals, interrupted probes and the entire plan at reservation time', async () => {
  const previous = [1, 2].map(pass => ({ stepId: 'first:verify:' + pass, identity: { capability: 'inspect' }, version: 2 }));
  const checkpoint = durableProbes(6, previous);
  assert.equal((await checkpoint.capacity([read])).get(read), 1);
  assert.equal(await checkpoint.reserve(read, 1), true);
  assert.equal(await checkpoint.reserve(read, 2), false);
  for (const limits of [{ toolDispatches: 3 }, { toolDispatchesPerTool: 2 }]) {
    assert.equal(await durableProbes(5, [], limits).reserve(read, 1), false);
  }
});

const modes = ['pending', 'tools', 'refusal', 'budget', 'revoked', 'zero', 'one', 'lossyWrite', 'lossySource', 'lossyFresh', 'noQuery', 'quota'];
for (const protocol of ['chat', 'responses']) for (const mode of modes) {
  test(protocol + ' verification protects summary and audit on ' + mode, async t => {
    const { signal, budget, loop, modelSession } = createModelTurn(undefined, { generationRequests: mode === 'budget' ? 2 : mode === 'one' ? 5 : 3 });
    const candidate = { model: 'synthetic', base: 'https://synthetic.invalid', protocol };
    let observation, probes = 0, unavailable;
    const postCandidate = candidatePoster({ session: modelSession, secrets: [], takeModelCall: budget.take,
      assertMcpEvidence() { if (mode === 'revoked' && probes) throw Object.assign(Error('revoked'), { status: 409 }); } });
    const client = { postCandidate, select: run => run(candidate, { signal, clearTtft() {}, pin() {} }) };
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      const { messages, input, tools, instructions } = JSON.parse(options.body);
      const system = instructions ?? messages[0].content;
      assert.match(system, /identity-policy/u);
      assert.doesNotMatch(system, /chat-format/u);
      assert.equal(tools, undefined);
      const data = JSON.parse((messages ?? input).at(-1).content);
      assert.deepEqual(data.services, [{ label: 'M1', name: '调色', responsibility: '核实涂层颜色' }]);
      assert.equal(options.body.split('核实涂层颜色').length, 2);
      assert.doesNotMatch(options.body, /private-id|private-note|revoked_read/u);
      assert.equal(data.write.description, '调整 [M1]');
      assert.equal((data.read ?? data.reads[0]).description, '查看 [M1]');
      const reply = data.phase === 'select' ? { read: 0, args: {}, subject: 'U-71', test: ['tone'], expect: 'amber' }
        : { state: 'pending', identity: ['unit'], path: ['tone'], value: 'queued', again: true };
      return packet(protocol, JSON.stringify(reply), mode === 'tools' ? [emitCall('adjust', {})] : [], { stream: false, refused: mode === 'refusal' });
    });
    const verified = new WeakSet();
    const result = (tool, data, lossy) => {
      const item = remote(tool, data);
      if (mode !== lossy) verified.add(item);
      return item;
    };
    const mcpTurn = {
      verificationReads: () => mode === 'noQuery' ? [] : [read, { ...read, definition: { ...read.definition, name: 'revoked_read' } }],
      modelOffers: async () => new Set([write, read]),
      losslessVerification: item => verified.has(item),
      validateProposal() { if (mode === 'quota') throw new McpError('quota'); },
      verifyRead() {
        probes++;
        return result('inspect', { unit: 'U-71', tone: 'queued' }, 'lossyFresh');
      },
    };
    const checkpoint = { probes: durableProbes(mode === 'zero' ? 3 : 4) };
    checkpoint.probes.settle = (passes, value, failed) => {
      observation = value;
      unavailable = failed;
    };
    const turn = { actionDecision: true, authority: {}, completeSaved() {} };
    const options = { checkpoint, turn, client, mcpTurn, actionDecision: true, approvedStep: 'edit', taskGoal: '调整到 amber', signal,
      verificationPolicy: 'identity-policy', rules: 'chat-format',
      workSignal: signal, generationBudget: budget, toolLoop: loop, webReply: true, approvalInputs: ['prior'], offers: new Map([['inspect', read]]) };
    const outcomes = new Map([['prior', { status: 'completed', identity: { capability: 'inspect' }, args: {},
      result: result('inspect', { unit: 'U-71', tone: 'clear' }, 'lossySource') }]]);
    const run = observeEffect(options, { id: 'edit', capability: 'adjust' }, write, { unit: 'U-71', tone: 'amber' },
      result('adjust', { accepted: true }, 'lossyWrite'), outcomes);
    if (mode === 'refusal' || mode === 'revoked') await assert.rejects(run, { status: mode === 'revoked' ? 409 : 422 });
    else await run;
    if (['noQuery', 'zero', 'budget', 'quota'].includes(mode)) assert.equal(unavailable, true);
    if (['noQuery', 'zero', 'budget', 'quota', 'lossySource', 'lossyWrite'].includes(mode)) assert.equal(budget.taskUsage().generated, 0);
    if (mode === 'lossyFresh') assert.equal(budget.taskUsage().generated, 1);
    assert.equal(probes, ['pending', 'revoked', 'one', 'lossyFresh'].includes(mode) ? 1 : 0);
    assert.equal(observation?.state, ['pending', 'one'].includes(mode) ? 'pending' : undefined);
    assert.ok(budget.canReview(5));
    budget.take('tool_summary');
  });
}

const polling = ['delay', 'timeout', 'abort', 'parent', 'revoked', 'history', 'mismatch', 'veto', 'later', 'lateTimeout', 'lossy'];
for (const mode of polling) test('second pass preserves only live, uncontradicted evidence on ' + mode, async () => {
  const parent = new AbortController(), work = new AbortController();
  const { signal, budget, loop } = createModelTurn(parent.signal);
  const workSignal = AbortSignal.any([signal, work.signal]);
  const timeout = () => work.abort(new DOMException('work', 'TimeoutError'));
  const denied = () => { throw Object.assign(Error('revoked'), { status: 409 }); };
  const prior = remote('inspect', { unit: 'U-71', tone: 'clear' });
  const returned = remote('adjust', { accepted: true });
  const verified = new WeakSet([prior, returned]);
  const probes = durableProbes(5);
  let observation, assessments = 0, reads = 0;
  probes.settle = (passes, value) => { observation = value; };
  const mcpTurn = {
    losslessVerification: result => verified.has(result), verificationReads: () => [read],
    validateProposal() {},
    assertModelEvidence() { if (mode === 'revoked') denied(); },
    verifyRead(writeOffer, offer, input, { pass }) {
      assert.equal(pass, ++reads);
      if (pass === 2 && mode === 'timeout') {
        timeout();
        workSignal.throwIfAborted();
      }
      const fresh = remote('inspect', { unit: pass === 2 && mode === 'mismatch' ? 'U-80' : 'U-71', tone: pass === 1 ? 'queued' : 'amber' });
      if (pass === 1 || mode !== 'lossy') verified.add(fresh);
      return fresh;
    },
  };
  const client = {
    session: { assertHistory() { if (mode === 'history') denied(); } },
    select: run => run({ protocol: 'chat', model: 'configured' }, { signal: workSignal }),
    async postCandidate(candidate, path, body, purpose) {
      budget.take(purpose);
      const data = JSON.parse(body.messages.at(-1).content);
      let reply = { read: 0, args: {}, subject: 'U-71', test: ['tone'], expect: 'amber' };
      if (data.phase === 'assess') {
        assert.equal(data.before, undefined);
        assert.equal(data.returned, undefined);
        assessments++;
        reply = assessments === 1 ? { state: 'pending', witness: 'tone', again: true } : { state: 'satisfied', witness: 'tone' };
        if (assessments === 1 && ['delay', 'abort', 'parent', 'history', 'revoked'].includes(mode)) {
          setImmediate(() => mode === 'parent' ? parent.abort() : mode === 'abort' ? work.abort() : timeout());
        }
        if (assessments === 2 && mode === 'lateTimeout') timeout();
      }
      const response = packet('chat', JSON.stringify(reply), [], { stream: false, refused: assessments === 2 && mode === 'veto' });
      return { response, parsed: parseChatResponse(await response.json()) };
    },
  };
  const turn = { actionDecision: true, authority: { assertAccess() { signal.throwIfAborted(); } }, completeSaved() {} };
  const options = { turn, client, checkpoint: { probes }, mcpTurn, actionDecision: true, approvedStep: 'edit', taskGoal: '调整到 amber',
    signal, workSignal, generationBudget: budget, toolLoop: loop, webReply: true, approvalInputs: ['prior'], offers: new Map([['inspect', read]]) };
  const outcomes = new Map([['prior', { status: 'completed', identity: { capability: 'inspect' }, args: {}, result: prior }]]);
  const run = observeEffect(options, { id: 'edit', capability: 'adjust' }, write, { unit: 'U-71', tone: 'amber' }, returned, outcomes);
  if (['abort', 'parent'].includes(mode)) await assert.rejects(run, { name: 'AbortError' });
  else if (['revoked', 'history', 'veto'].includes(mode)) await assert.rejects(run, { status: mode === 'veto' ? 422 : 409 });
  else await run;
  assert.equal(reads, ['delay', 'abort', 'parent', 'history', 'revoked'].includes(mode) ? 1 : 2);
  if (['delay', 'timeout'].includes(mode)) assert.deepEqual(observation, { state: 'pending', offer: read, pass: 1 });
  else if (mode === 'later') assert.deepEqual(observation, { state: 'satisfied', offer: read, pass: 2 });
  else assert.equal(observation, undefined);
});
