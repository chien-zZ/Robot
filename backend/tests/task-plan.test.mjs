import { verdictText } from './review-packets.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { agentPolicy } from '../agent-policy.mjs';
import { buildContext } from '../memory-context.mjs';
import { modelBudget } from '../model-budget.mjs';
import { taskPlanName, validateTaskPlan } from '../task-plan.mjs';
import { groundedToolPhase, ordinaryToolPhase } from '../tool-phase.mjs';
import { durableReview, fixture, packet } from './knowledge-handoff-fixture.mjs';

const capable = 'synthetic_index';
const staged = 'synthetic_stage';
const read = { effect: 'read', external: true, limits: { callsPerTurn: 1 } };
const offers = new Map([[capable, read], [staged, { effect: 'staged_write' }]]);
const step = (id, capability, dependsOn = [], inputs = []) =>
  ({ id, capability, dependsOn, inputs, goal: '检查资料', criterion: '可以核对项目编号' });
const proposal = () => ({
  goal: '准备资料索引', missing: [],
  steps: [step('read', capable, [], [{ source: 'user', ref: '北柜' }]),
    step('stage', staged, ['read'], [{ source: 'result', ref: 'read' }])],
});
const check = (plan, policy) => validateTaskPlan(JSON.stringify(plan), { offers, policy: agentPolicy(policy), userMessages: ['请核对北柜。'] });
const sendPlan = (protocol, graph) => packet(protocol, '', [{ name: taskPlanName, id: 'proposal', args: JSON.stringify(graph) }]);

test('task graph derives authority from offers and validates out-of-order dependencies', () => {
  const graph = proposal();
  graph.steps.reverse();
  assert.deepEqual(check(graph).plan, { ...graph, authorization: [
    { stepId: 'stage', effect: 'staged_write', scope: 'local', confirmationRequired: true },
    { stepId: 'read', effect: 'read', scope: 'external', confirmationRequired: false },
  ] });
});

test('a paraphrase drops out of the plan without changing quotes, result references or authorization', () => {
  const graph = proposal();
  const expected = check(graph);
  graph.steps[1].inputs.unshift({ source: 'user', ref: '核实北边的柜子' });
  assert.deepEqual(check(graph), expected);
});

test('skipped explanations do not shift subsequent input positions', () => {
  const graph = proposal();
  graph.steps[1].inputs.unshift({ source: 'user', ref: '未逐字引用的说明' });
  graph.steps[1].inputs.push({ source: 'missing', ref: 'extra' });
  assert.deepEqual(check(graph), { reason: 'references', diagnostic: { rule: 'missing_unknown', stepIndex: 1, inputIndex: 2 } });
});

const invalidCases = [
  ['cycle', graph => graph.steps[0].dependsOn.push('stage'), 'dependencies'],
  ['duplicate step', graph => { graph.steps[1].id = 'read'; }, 'shape'],
  ['duplicate edge', graph => graph.steps[1].dependsOn.push('read'), 'shape'],
  ['dangling dependency', graph => graph.steps[1].dependsOn.push('unknown'), 'dependencies'],
  ['undeclared result dependency', graph => { graph.steps[1].dependsOn = []; }, 'references',
    { rule: 'result_not_dependency', stepIndex: 1, inputIndex: 0 }],
  ['malformed user input', graph => { graph.steps[0].inputs[0].ref = ' 南柜'; }, 'references',
    { rule: 'input_malformed', stepIndex: 0, inputIndex: 0 }],
  ['extra input field', graph => graph.steps[0].inputs.push({ source: 'user', ref: '南柜', value: 1 }), 'references',
    { rule: 'input_malformed', stepIndex: 0, inputIndex: 1 }],
  ['unknown input source', graph => graph.steps[0].inputs.push({ source: 'assistant', ref: '南柜' }), 'references',
    { rule: 'source_unknown', stepIndex: 0, inputIndex: 1 }],
  ['duplicate exact quote', graph => graph.steps[0].inputs.push({ source: 'user', ref: '北柜' }), 'references',
    { rule: 'input_duplicate', stepIndex: 0, inputIndex: 1 }],
  ['duplicate paraphrase', graph => {
    const input = { source: 'user', ref: '核实北边的柜子' };
    graph.steps[0].inputs.push(input, input);
  }, 'references',
    { rule: 'input_duplicate', stepIndex: 0, inputIndex: 2 }],
  ['invented authority', graph => { graph.steps[1].authorization = 'admin'; }, 'shape'],
  ['unoffered capability', graph => { graph.steps[1].capability = 'unknown'; }, 'capability'],
  ['per-offer budget', graph => { graph.steps[1].capability = capable; }, 'budget'],
  ['unreferenced missing facts', graph => graph.missing.push({ id: 'extra', label: '无关信息' }), 'references',
    { rule: 'missing_unused', missingIndex: 0 }],
  ['dangling missing fact', graph => graph.steps[0].inputs.push({ source: 'missing', ref: 'extra' }), 'references',
    { rule: 'missing_unknown', stepIndex: 0, inputIndex: 1 }],
];
for (const [name, mutate, reason, diagnostic] of invalidCases) {
  test(`task graph rejects ${name} as a whole`, () => {
    const graph = proposal();
    mutate(graph);
    assert.deepEqual(check(graph), diagnostic ? { reason, diagnostic } : { reason });
  });
}

test('reference failures identify only the first invalid input in submission order', () => {
  for (const [input, rule] of [
    [null, 'input_malformed'],
    [{ source: { private: 'value' }, ref: 'read' }, 'input_malformed'],
    [{ source: 'user', ref: ' ' }, 'input_malformed'],
    [{ source: 'private-source', ref: 'private-text' }, 'source_unknown'],
    [{ ref: 'read', source: 'result' }, 'input_duplicate'],
  ]) {
    const graph = proposal();
    graph.steps.reverse();
    graph.steps[0].inputs.push(input, { source: 'missing', ref: 'also-invalid' });
    assert.deepEqual(check(graph), { reason: 'references', diagnostic: { rule, stepIndex: 0, inputIndex: 1 } });
  }
});

test('task graph is bounded by the existing dispatch, batch and payload limits', () => {
  assert.deepEqual(check(proposal(), { toolDispatches: 1 }), { reason: 'budget' });
  assert.deepEqual(check(proposal(), { toolBatches: 1 }), { reason: 'budget' });
  const graph = { ...proposal(), steps: Array.from({ length: 13 }, (_, index) => step(`read-${index}`, capable)) };
  const policy = agentPolicy({ toolBatches: 1, toolDispatchesPerTool: 20 });
  const capabilities = new Map([[capable, { effect: 'read' }]]);
  assert.deepEqual(validateTaskPlan(JSON.stringify(graph), { offers: capabilities, policy }), { reason: 'budget' });
  assert.deepEqual(validateTaskPlan(' '.repeat(16385), { offers, policy }), { reason: 'payload' });
});

test('task graph enforces exclusive first batches and registry-defined continuation phases', () => {
  const capabilities = new Map([
    ['handoff', { effect: 'read', phase: { firstOnly: true, exclusive: true, next: groundedToolPhase } }],
    ['follow', { effect: 'none', phase: { allowed: [ordinaryToolPhase, groundedToolPhase] } }],
    ['ordinary', { effect: 'read' }],
  ]);
  const validate = steps => validateTaskPlan(JSON.stringify({ goal: '核对资料', steps, missing: [] }),
    { offers: capabilities, policy: agentPolicy() });
  const first = step('first', 'handoff');
  const follow = step('follow', 'follow', ['first']);
  for (const steps of [
    [first, step('other', 'follow')],
    [first, step('again', 'handoff', ['first'])],
    [step('other', 'ordinary'), step('late', 'handoff', ['other'])],
    [first, step('other', 'ordinary', ['first'])],
  ]) assert.deepEqual(validate(steps), { reason: 'phase' });
  assert.deepEqual(validate([follow, first]).plan.steps, [follow, first]);
  assert.ok(validate([step('first', 'ordinary'), step('another', 'follow')]).plan);
});

for (const protocol of ['chat', 'responses']) {
  test(`${protocol} distinguishes archived user words from fabricated assistant history`, async t => {
    const history = buildContext([
      { turn: 1, question: '请核对北柜。', reply: '助手编造的南柜编号' },
      ...Array.from({ length: 8 }, (_, index) => ({ turn: index + 2, question: '继续。', reply: '收到。' })),
    ], '请拟定一个核对方案。');
    assert.match(history[0].content, /助手编造的南柜编号/u);
    const quote = { source: 'user', ref: '北柜' };
    const inputs = [{ source: 'user', ref: '助手编造的南柜编号' }, quote];
    const graph = { goal: '核对资料', missing: [], steps: [step('read', 'calculate', [], inputs)] };
    const model = fixture(t, protocol, undefined, () => sendPlan(protocol, graph));
    const decisions = [];
    const options = { webReply: true, turn: {}, onTaskPlan: decision => decisions.push(decision) };
    const display = await model.answer('请拟定一个核对方案。', history, undefined, options);
    assert.match(display, /用户原文「北柜」/u);
    assert.doesNotMatch(display, /南柜/u);
    assert.equal(decisions.length, 1);
    assert.deepEqual(decisions[0].plan.steps[0].inputs, [quote]);
  });

  test(`${protocol} rejects two dependent batches after the initial generation consumes the last ordinary slot`, async t => {
    const graph = { goal: '核对资料', missing: [], steps: [step('read', 'calculate'), step('next', 'calculate', ['read'])] };
    const model = fixture(t, protocol, undefined, () => sendPlan(protocol, graph));
    const generationBudget = modelBudget(agentPolicy({ generationRequests: 2, finalizeWithEvidence: true }));
    const options = { webReply: true, turn: {}, generationBudget, onTaskPlan: assert.fail };
    await assert.rejects(model.answer('请拟定安排。', [], undefined, options), /未能生成有效的任务建议/u);
    assert.deepEqual(generationBudget.snapshot(), { model_calls: 1, model_limit: 2 });
  });

  test(`${protocol} asks for missing input and saves only exact user quotes for continuation`, async t => {
    const quote = { source: 'user', ref: '盘点' };
    const missing = { source: 'missing', ref: 'amount' };
    const inputs = [quote, { source: 'user', ref: '统计库存' }, missing];
    const graph = { goal: '整理盘点', steps: [step('total', 'calculate', [], inputs)],
      missing: [{ id: 'amount', label: '盘点数量' }] };
    const model = fixture(t, protocol, undefined, body => {
      assert.ok(model.tools(body).includes(taskPlanName));
      return packet(protocol, '', [{ name: taskPlanName, id: 'proposal', args: JSON.stringify(graph) }]);
    });
    const decisions = [];
    const tasks = { pending: () => [], open: t.mock.fn(() => ({})), closeAs: t.mock.fn() };
    const webOptions = { webReply: true, turn: {}, tasks, onTaskPlan: decision => decisions.push(decision) };
    assert.equal(await model.answer('准备盘点任务。', [], undefined, webOptions), '请补充以下信息：\n- 盘点数量');
    const [saved] = tasks.open.mock.calls[0].arguments;
    assert.deepEqual(saved.plan.steps[0].inputs, [quote, missing]);
    assert.deepEqual(saved.userMessages, ['盘点']);
    assert.equal(decisions[0].plan, undefined);
    assert.equal(model.count(), 1);
  });

  test(`${protocol} rejects a mixed proposal before tool admission`, async t => {
    const model = fixture(t, protocol, undefined, () => packet(protocol, '', [
      { name: taskPlanName, id: 'proposal', args: '{}' },
      { name: capable, id: 'tool', args: '{}' },
    ]));
    let runs = 0;
    const registration = {
      definition: { type: 'function', name: capable, description: 'Synthetic read', strict: false,
        parameters: { type: 'object', properties: {}, additionalProperties: false } },
      effect: 'read', available: () => true, run: () => { runs++; },
    };
    const options = { webReply: true, turn: {}, onTaskPlan: assert.fail, localToolRegistrations: [registration] };
    await assert.rejects(model.answer('请拟定安排。', [], undefined, options), /未能生成有效的任务建议/u);
    assert.equal(model.count(), 1);
    assert.equal(runs, 0);
  });

  test(`${protocol} sends only the validated proposal through the normal reply review`, async t => {
    const inputs = [{ source: 'user', ref: '统计库存' }];
    const graph = { goal: '整理盘点', steps: [step('total', 'calculate', [], inputs)], missing: [] };
    const model = fixture(t, protocol, undefined, (body, index) => {
      if (!index) return packet(protocol, '', [{ id: 'plan', name: taskPlanName, args: JSON.stringify(graph) }]);
      assert.deepEqual(model.tools(body), []);
      const { draft } = JSON.parse(model.messages(body).at(-1).content);
      assert.match(draft, /任务建议（尚未执行）[\s\S]*`total`/u);
      assert.doesNotMatch(draft, /用户原文|统计库存/u);
      return packet(protocol, verdictText(), [], { stream: false });
    });
    const web = durableReview(t, model.answer);
    await web.ask('请拟定盘点方案。');
    assert.equal(model.count(), 2);
    assert.equal(web.events.filter(([kind]) => kind === 'send').length, 1);
    assert.equal(web.saved.length, 1);
  });
}

test('Responses proposal budget includes a compatibility retry that consumed a slot', async t => {
  const graph = { goal: '核对资料', missing: [], steps: [step('read', 'calculate')] };
  const model = fixture(t, 'responses', undefined, (body, attempt) => {
    assert.ok(model.tools(body).includes(taskPlanName));
    if (!attempt) return Response.json({ error: { param: 'include' } }, { status: 400 });
    return sendPlan('responses', graph);
  });
  const generationBudget = modelBudget(agentPolicy({ generationRequests: 3, finalizeWithEvidence: true }));
  const options = { webReply: true, turn: {}, generationBudget, onTaskPlan: assert.fail };
  await assert.rejects(model.answer('请拟定安排。', [], undefined, options), /未能生成有效的任务建议/u);
  assert.deepEqual(generationBudget.snapshot(), { model_calls: 2, model_limit: 3 });
  assert.equal(model.count(), 2);
});

test('Responses rejects a proposal when the completed envelope drops streamed prose', async t => {
  const graph = { goal: '核对资料', missing: [], steps: [step('read', 'calculate')] };
  const events = [
    { type: 'response.output_item.added', output_index: 0, item: { type: 'message', role: 'assistant', content: [] } },
    { type: 'response.output_text.delta', output_index: 0, delta: '这里是未审核的草稿。' },
    { type: 'response.completed', response: { status: 'completed', output: [
      { type: 'function_call', name: taskPlanName, call_id: 'proposal', arguments: JSON.stringify(graph) },
    ] } },
  ];
  const model = fixture(t, 'responses', undefined, () => new Response(
    events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } },
  ));
  const deltas = [];
  const options = { webReply: true, turn: { delta: value => deltas.push(value) }, onTaskPlan: assert.fail };
  await assert.rejects(model.answer('请拟定安排。', [], undefined, options), /未能生成有效的任务建议/u);
  assert.deepEqual(deltas, []);
  assert.equal(model.count(), 1);
});
