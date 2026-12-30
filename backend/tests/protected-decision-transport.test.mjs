import assert from 'node:assert/strict';
import test from 'node:test';
import { createCooldownStore, DEFAULT_NON_STREAM_TIMEOUT_MS } from '../model-pool.mjs';
import { createModelTurn, responder } from '../reply.mjs';
import { taskPlanName } from '../task-plan.mjs';
import { packet, reply } from './knowledge-handoff-fixture.mjs';
import { actionNames, registrations } from './web-action-test-adapters.mjs';
import { emitCall, marker } from './web-completion-fixture.mjs';

const sol = { base: 'https://api.nbility.ai/v1', model: 'gpt-6.1-sol', protocol: 'responses', webSearch: true };
const other = { ...sol, base: 'https://other.test/v1' };
const goal = '申请预留 5 格，先提交确认。';
const step = { id: 'reserve', capability: actionNames[1], goal, criterion: '等待批准', inputs: [], dependsOn: [],
  arguments: { slotCount: { source: 'literal', value: 5 } } };
const plan = { mode: 'execute', goal, steps: [step], missing: [] };
const call = { type: 'function_call', id: 'item', call_id: 'call', name: taskPlanName, arguments: JSON.stringify(plan), status: 'completed' };
const complete = (...items) => ({ status: 'completed', output: [{ type: 'reasoning' }, ...items] });

function streamed(finalId) {
  const index = { output_index: 1 };
  const events = [
    { type: 'response.output_item.added', ...index, item: { ...call, status: 'in_progress', arguments: '' } },
    { type: 'response.function_call_arguments.delta', ...index, item_id: call.id, delta: call.arguments },
    { type: 'response.function_call_arguments.done', ...index, item_id: call.id, arguments: call.arguments },
    { type: 'response.output_item.done', ...index, item: call },
    { type: 'response.completed', response: complete({ ...call, id: finalId }) },
  ];
  return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
    { headers: { 'Content-Type': 'text/event-stream' } });
}

function setup(t, pool, respond) {
  const posts = [], progress = [], proposed = [];
  const write = t.mock.fn(assert.fail);
  const turn = createModelTurn();
  const checkpoint = { attempts: new Map(), reserveAction: write, propose: (step, offer, args) => proposed.push([step.id, args]) };
  const tasks = { actions: true, pending: () => [], open: graph => ({ graph, checkpoint, signal: turn.signal, deadline: turn.deadline }) };
  const options = { webSearch: true, tasks, signal: turn.signal, generationBudget: turn.budget, cooldown: createCooldownStore(),
    localToolRegistrations: registrations({ query: write }, write), onTaskPlan() {}, onSearch() {},
    turn: { delta: assert.fail, progress: { begin: kind => ({ finish: status => progress.push([kind, status]) }) } } };
  t.mock.method(globalThis, 'fetch', async (url, { body, signal }) => {
    const data = JSON.parse(body);
    posts.push([url, Boolean(data.stream), Boolean(data.tools?.some(tool => (tool.function ?? tool).name === taskPlanName))]);
    return respond(data, posts.length, signal);
  });
  t.after(() => {
    assert.equal(write.mock.callCount(), 0);
    assert.equal(turn.budget.snapshot().model_calls, posts.length);
    assert.equal(turn.budget.taskUsage().generated, posts.length);
    assert.equal(turn.budget.taskUsage().reviewed, 0);
  });
  const answer = responder({ reply }, { pool });
  return { posts, progress, proposed, run: extra => answer(goal, [], undefined, { ...options, ...extra }) };
}

for (const candidate of [sol, other]) test(`reject duplicate calls or conflicting stream IDs on ${candidate.base}`, async t => {
  const f = setup(t, [candidate], (data, n) => {
    assert.ok(data.instructions.includes(step.capability));
    assert.ok(!data.tools.some(tool => tool.name === step.capability));
    assert.equal(n, 1);
    return data.stream ? streamed('changed') : Response.json(complete(call, call));
  });
  await assert.rejects(f.run(), { status: 422 });
  assert.deepEqual(f.posts, [[candidate.base + '/responses', candidate !== sol, true]]);
  assert.deepEqual(f.proposed, []);
});

for (const candidate of [sol, other]) test(`single consistent proposal on ${candidate.base} reaches intent once`, async t => {
  const f = setup(t, [candidate], (data, n) => {
    if (n === 1) return data.stream ? streamed(candidate === sol ? 'changed' : call.id) : Response.json(complete(call));
    assert.deepEqual(JSON.parse(data.input.at(-1).content), { executionRequest: goal });
    const item = { span: goal, tool: step.capability, step: step.id, criterion: step.criterion, dependsOn: [] };
    return packet('responses', 'EXECUTE\n' + marker([item]), [], { stream: false });
  });
  assert.match(await f.run(), /核对并确认/u);
  const url = candidate.base + '/responses';
  assert.deepEqual(f.posts, [[url, candidate !== sol, true], [url, false, false]]);
  assert.deepEqual(f.progress, [['generation', 'completed'], ['generation', 'completed']]);
  assert.deepEqual(f.proposed, [[step.id, { slotCount: 5 }]]);
});

for (const [reason, output] of [
  ['malformed arguments', complete({ ...call, arguments: '{' })],
  ['missing call ID', complete({ ...call, call_id: '' })],
  ['additional text', complete(call, { type: 'message', content: [{ type: 'output_text', text: '已完成' }] })],
  ['incomplete response', { ...complete(call), status: 'incomplete' }],
]) {
  test(`reject protected envelope with ${reason}`, async t => {
    const f = setup(t, [sol, other], () => Response.json(output));
    await assert.rejects(f.run(), { status: 422 });
    assert.deepEqual(f.posts, [[sol.base + '/responses', false, true]]);
    assert.deepEqual(f.proposed, []);
  });
}

for (const denied of [true, false]) test(`intent ${denied ? 'denial' : 'outage'} cannot replay the proposal`, async t => {
  const f = setup(t, [sol, other], (data, n) => {
    if (n === 1) return Response.json(complete(call));
    assert.equal(data.tools, undefined);
    assert.deepEqual(JSON.parse(data.input.at(-1).content), { executionRequest: goal });
    return denied ? packet('responses', 'DENY', [], { stream: false }) : new Response(null, { status: 503 });
  });
  await assert.rejects(f.run(), denied
    ? { status: 422, message: /本轮无法确认是否需要实际执行/u }
    : { status: 503, message: /HTTP 503/u });
  const url = sol.base + '/responses';
  assert.deepEqual(f.posts, [[url, false, true], [url, false, false]]);
  assert.deepEqual(f.progress, [['generation', 'completed'], ['generation', denied ? 'completed' : 'failed']]);
  assert.deepEqual(f.proposed, []);
});

test('route retries recompute streaming for include, tools, search-only and chat fallback', async t => {
  const f = setup(t, [sol], (data, n) => {
    if (n === 1) return Response.json({ error: { param: 'include' } }, { status: 400 });
    if (n <= 3) return Response.json({ error: { message: 'tools unsupported' } }, { status: 422 });
    if (n === 4) return new Response(null, { status: 404 });
    return packet('chat', '无法处理。');
  });
  assert.equal(await f.run(), '无法处理。');
  const url = sol.base + '/responses';
  assert.deepEqual(f.posts, [[url, false, true], [url, false, true], [url, false, true], [url, true, false],
    [sol.base + '/chat/completions', true, false]]);
});

for (const [candidate, extra] of [[{ ...sol, protocol: 'chat' }, {}], [{ ...sol, model: 'another' }, {}],
  [sol, { localToolRegistrations: [] }], [sol, { onTaskPlan: undefined, turn: {} }]]) {
  test(`preserve stream for ${candidate.protocol} ${candidate.model} ${Object.keys(extra)}`, async t => {
    const f = setup(t, [candidate], () => packet(candidate.protocol, '暂未执行。'));
    assert.equal(await f.run(extra), '暂未执行。');
    assert.deepEqual(f.posts.map(row => row[1]), [true]);
  });
}

test('pre-output failover selects transport per candidate and later tool feedback streams', async t => {
  const f = setup(t, [other, sol], (data, n) => {
    if (n === 1) return new Response(null, { status: 503 });
    if (n === 2) return packet('responses', '', [emitCall('calculate', { expression: '2+3' })], { stream: false });
    return packet('responses', '计算结果为 5。');
  });
  const deltas = [];
  assert.equal(await f.run({ turn: { delta: part => deltas.push(part) } }), '计算结果为 5。');
  assert.deepEqual(deltas, ['计算结果为 5。']);
  assert.deepEqual(f.posts, [[other.base + '/responses', true, true], [sol.base + '/responses', false, true],
    [sol.base + '/responses', true, false]]);
});

test('complete protected response retains its body deadline after headers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reading = Promise.withResolvers();
  const f = setup(t, [sol], (data, n, signal) => {
    const response = Response.json(complete(call));
    response.json = () => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      reading.resolve();
    });
    return response;
  });
  const failed = assert.rejects(f.run(), { name: 'TimeoutError' });
  await Promise.race([reading.promise, failed]);
  t.mock.timers.tick(DEFAULT_NON_STREAM_TIMEOUT_MS);
  await failed;
  assert.deepEqual(f.posts, [[sol.base + '/responses', false, true]]);
  assert.deepEqual(f.proposed, []);
});
