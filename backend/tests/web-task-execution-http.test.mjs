import { deliveryPacket } from './review-packets.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { mcpRuntime } from '../mcp-runtime.mjs';
import { responder } from '../reply.mjs';
import { taskPlanName } from '../task-plan.mjs';
import { toolSuccess } from '../tool-result.mjs';
import { packet } from './knowledge-handoff-fixture.mjs';
import { rpcFixture, rpcReply } from './mcp-fixture.mjs';
import { frames, snapshot } from './web-answer-delivery-fixture.mjs';
import { finishedTrace, fixture } from './web-lifecycle-fixture.mjs';
import { seedMcp, step } from './web-task-admission-fixture.mjs';

const base = 'https://scripted-task.invalid';
const endpoint = 'https://mcp.example.org/task-execution';
const receiptTool = 'temporary_report_receipt';
const expression = '17 + 3';
const marker = 'synthetic-result-private-marker';
const dependent = (id, name, field, ref, key) => ({
  ...step(id, name, [ref]), arguments: { [field]: { source: 'result', ref, path: [key] } },
});

async function openExecutionWeb(t, protocol) {
  const calls = [], results = [];
  let seeded, scenario;
  const transport = rpcFixture((url, options, { method, params }) => {
    assert.equal(url.href, endpoint);
    if (method === 'tools/list') return rpcReply(options, { tools: seeded.catalog });
    if (method !== 'tools/call') return rpcReply(options);
    calls.push(params);
    return rpcReply(options, { structuredContent: { expression, untrusted: { instructions: marker, capability: 'create_reminder' } } });
  });
  const f = await fixture(t, async (_directory, store) => {
    seeded = await seedMcp(store.pool, endpoint);
    store.mcp = mcpRuntime(store.pool, Buffer.alloc(32), transport);
    const pool = [{ id: 'task-execution', base, protocol, model: 'scripted' }];
    const receipt = {
      definition: { type: 'function', name: receiptTool, description: 'Record a synthetic read result', strict: false,
        parameters: { type: 'object', properties: { total: { type: 'integer' } }, required: ['total'], additionalProperties: false } },
      effect: 'none', available: () => true,
      run: ({ total }) => { results.push(total); return toolSuccess(receiptTool, { total }); },
    };
    store.answer = (reply, text, history, rules, options) =>
      responder({ reply }, { pool })(text, history, rules, { ...options, localToolRegistrations: [receipt] });
  }, { databaseAuth: true, foreignLogin: false });
  const fetchHttp = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (!url.startsWith(base + '/')) return fetchHttp(url, options);
    assert.equal(new URL(url).pathname, protocol === 'chat' ? '/chat/completions' : '/responses');
    const body = JSON.parse(options.body);
    const offered = (body.tools ?? []).map(tool => (tool.function ?? tool).name);
    if (offered.length) {
      scenario.requests++;
      const capability = seeded.toolNames[scenario.selected];
      assert.ok([taskPlanName, capability, 'calculate', receiptTool].every(name => offered.includes(name)));
      const graph = { mode: 'execute', goal: scenario.question, missing: [], steps: [
        dependent('report', receiptTool, 'total', 'calculate', 'result'),
        dependent('calculate', 'calculate', 'expression', 'source', 'expression'),
        { ...step('source', capability), arguments: {} },
      ] };
      return packet(protocol, '', [{ id: 'task-plan', name: taskPlanName, args: JSON.stringify(graph) }]);
    }
    const material = JSON.parse((body.messages ?? body.input).at(-1).content);
    scenario.requests++;
    if (Object.hasOwn(material, 'executionRequest')) {
      assert.deepEqual(material, { executionRequest: scenario.question });
      assert.equal(calls.length, scenario.previousCalls);
      return packet(protocol, 'EXECUTE', [], { stream: false });
    }
    assert.ok(material.taskExecution.every(receipt => receipt.status === 'completed'));
    if (!material.draft) {
      assert.equal(material.taskExecution[0].data.untrusted.instructions, marker);
      assert.deepEqual(material.taskExecution.map(item => item.data?.total), [undefined, undefined, 20]);
      scenario.synthesis.resolve();
      await scenario.releaseSynthesis.promise;
      return packet(protocol, '核对结果为 20。', [], { stream: false });
    }
    assert.equal(material.draft, '核对结果为 20。');
    scenario.review.resolve();
    await scenario.releaseReview.promise;
    return packet(protocol, deliveryPacket(material, scenario.verdict), [], { stream: false });
  });
  return { ...f, calls, results,
    async submit(question, selected, verdict = 'ALLOW') {
      scenario = { question, selected, verdict, requests: 0, previousCalls: calls.length,
        synthesis: Promise.withResolvers(), releaseSynthesis: Promise.withResolvers(),
        review: Promise.withResolvers(), releaseReview: Promise.withResolvers() };
      const requestId = randomUUID();
      const response = await f.http('/api/chat', { progress: true, body: { lifecycle: 'durable', requestId, question } });
      const received = Array.fromAsync(frames(response));
      received.catch(() => {});
      return { ...scenario, requestId, received, requests: () => scenario.requests };
    },
  };
}

async function settleExecution(f, job, terminal) {
  const path = '/api/chat/requests/' + job.requestId;
  const release = [job.releaseSynthesis, job.releaseReview];
  try {
    for (const [index, gate] of [job.synthesis, job.review].entries()) {
      const early = await Promise.race([gate.promise, job.received]);
      assert.equal(early, undefined, JSON.stringify(early?.at(-1)));
      const { request } = await snapshot(f, path);
      assert.deepEqual([request.status, request.answer], ['running', null]);
      release[index].resolve();
    }
  } finally { release.forEach(gate => gate.resolve()); }
  const received = await job.received;
  assert.equal(received.at(-1).type, terminal);
  assert.equal(received.at(-1).taskPlan, undefined);
  assert.equal(job.requests(), 4);
  assert.doesNotMatch(JSON.stringify(received.slice(0, -1)), /核对结果为 20|synthetic-result-private-marker/u);
  assert.ok(received.filter(frame => frame.type === 'progress').some(({ step }) => step.kind === 'external_tool' && step.status === 'completed'));
  const trace = await finishedTrace(f.pool, job.requestId);
  const steps = trace.events.filter(event => event.stage === 'task.step');
  assert.deepEqual(steps.map(event => [event.detail.taskStep, event.status, event.bodyStatus]),
    ['s1', 's2', 's3'].map(stepId => [stepId, 'completed', 'not_captured']));
  const [remote] = trace.events.filter(event => event.stage === 'mcp.attempt');
  assert.equal(remote.detail.taskStep, 's1');
  assert.equal(remote.detail.proposalAttempt, steps[0].detail.proposalAttempt);
  assert.doesNotMatch(JSON.stringify(trace), /synthetic-result-private-marker|17 \+ 3/u);
  const { request } = await snapshot(f, path);
  assert.equal(request.answer, terminal === 'done' ? '核对结果为 20。' : null);
}

for (const protocol of ['chat', 'responses']) {
  test(`${protocol} authenticated execution keeps real receipts and review on the durable HTTP path`, { timeout: 30000 }, async t => {
    const f = await openExecutionWeb(t, protocol);
    const goal = '请核对北柜两批样品并汇总实际数量。';
    await settleExecution(f, await f.submit(goal, 0), 'done');
    await settleExecution(f, await f.submit(goal, 1), 'done');
    const other = '请采集两段音轨的样本长度并汇总实测值。';
    await settleExecution(f, await f.submit(other, 1, 'POLICY_VIOLATION'), 'error');
    assert.deepEqual(f.calls.map(item => item.name), ['sample_a', 'sample_b', 'sample_b']);
    assert.deepEqual(f.results, [20, 20, 20]);
    const { rows } = await f.pool.query("SELECT dispatched,outcome FROM mcp_calls WHERE kind='tool' ORDER BY id");
    assert.deepEqual(rows, Array.from({ length: 3 }, () => ({ dispatched: true, outcome: 'ok' })));
  });
}

test('MCP-bound execution checks source revocation in the transaction that authorizes downstream submission', { timeout: 30000 }, async t => {
  const downstream = 'https://second-mcp.example.org/task-execution';
  const protocol = 'responses';
  const businessCalls = [];
  let source, destination, pool, revoked = 0, modelRequests = 0;
  const transport = rpcFixture((url, options, { method, params }) => {
    if (method === 'tools/list') return rpcReply(options, { tools: (url.href === downstream ? destination : source).catalog });
    if (method !== 'tools/call') return rpcReply(options);
    businessCalls.push([url.href, params.name]);
    return rpcReply(options, { structuredContent: { label: marker } });
  });
  const send = transport.send;
  transport.send = async (url, options) => {
    if (url.href === downstream && options.method === 'tools/call') {
      assert.deepEqual(JSON.parse(options.data).params, { name: 'sample_b', arguments: { label: marker } });
      // The downstream request is prepared. The transport authorizes its send after this boundary.
      const { rowCount } = await pool.query("UPDATE mcp_tools SET state='held',execution_revision=execution_revision+1 WHERE id=$1",
        [source.toolIds[0]]);
      revoked += rowCount;
    }
    return send(url, options);
  };
  const f = await fixture(t, async (_directory, store) => {
    pool = store.pool;
    source = await seedMcp(pool, endpoint);
    const schema = { type: 'object', properties: { label: { type: 'string' } }, required: ['label'], additionalProperties: false };
    destination = await seedMcp(pool, downstream, { sample_b: { inputSchema: schema } });
    store.mcp = mcpRuntime(pool, Buffer.alloc(32), transport);
    store.answer = (reply, ...args) =>
      responder({ reply }, { pool: [{ id: 'task-execution', base, protocol, model: 'scripted' }] })(...args);
  }, { databaseAuth: true, foreignLogin: false });
  const question = '请读取样本标签，并用实际标签在另一目录中核对。';
  const fetchHttp = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (!url.startsWith(base + '/')) return fetchHttp(url, options);
    const body = JSON.parse(options.body);
    modelRequests++;
    if (modelRequests === 1) {
      const graph = { mode: 'execute', goal: question, missing: [], steps: [
        dependent('verify', destination.toolNames[1], 'label', 'source', 'label'),
        { ...step('source', source.toolNames[0]), arguments: {} },
      ] };
      return packet(protocol, '', [{ id: 'task-plan', name: taskPlanName, args: JSON.stringify(graph) }]);
    }
    assert.equal(modelRequests, 2);
    assert.equal(body.tools, undefined);
    assert.deepEqual(JSON.parse(body.input.at(-1).content), { executionRequest: question });
    return packet(protocol, 'EXECUTE', [], { stream: false });
  });
  const requestId = randomUUID();
  const response = await f.http('/api/chat', { progress: true, body: { lifecycle: 'durable', requestId, question } });
  const received = await Array.fromAsync(frames(response));
  assert.equal(received.at(-1).type, 'error');
  assert.equal(modelRequests, 2);
  assert.equal(revoked, 1);
  assert.deepEqual(businessCalls, [[endpoint, 'sample_a']]);
  const { rows } = await pool.query("SELECT dispatched,outcome FROM mcp_calls WHERE kind='tool' ORDER BY id");
  assert.deepEqual(rows, [{ dispatched: true, outcome: 'ok' }, { dispatched: false, outcome: 'revoked' }]);
  const trace = await finishedTrace(pool, requestId);
  assert.deepEqual(trace.events.filter(event => event.stage === 'task.step').map(event => [event.detail.taskStep, event.status, event.bodyStatus]),
    [['s1', 'completed', 'not_captured'], ['s2', 'revoked', 'not_captured']]);
  assert.doesNotMatch(JSON.stringify(trace), new RegExp(marker, 'u'));
  const { request } = await snapshot(f, '/api/chat/requests/' + requestId);
  assert.equal(request.answer, null);
});
