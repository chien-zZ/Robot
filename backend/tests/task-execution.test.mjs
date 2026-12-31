import { knowledgeProof, deliveryPacket, verdictText } from './review-packets.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { installTracing, traced } from '../agent-trace.mjs';
import { knowledgeToolName } from '../assistant-tools.mjs';
import { groundedToolPhase, ordinaryToolPhase } from '../tool-phase.mjs';
import { toolLoop } from '../tool-loop.mjs';
import { toolFailure, toolSuccess } from '../tool-result.mjs';
import { taskPlanName } from '../task-plan.mjs';
import { durableReview, fixture as modelFixture, packet, passages, publicRecords } from './knowledge-handoff-fixture.mjs';

const measure = 'temporary_measure';
const consume = 'temporary_consume';
const alternate = 'alternate_measure';
const staged = 'temporary_stage';
const question = '测量北柜和南柜，核对北柜标签数量。';
const integer = { type: 'integer', minimum: 1 };
const string = { type: 'string' };
const literal = value => ({ source: 'literal', value });
const result = (ref, ...path) => ({ source: 'result', ref, path });
const step = (id, capability, args = {}, dependsOn = []) =>
  ({ id, capability, arguments: args, dependsOn, inputs: [], goal: id, criterion: '依据实际回执' });
const graph = (steps, missing = []) => ({ mode: 'execute', goal: '核对样本', steps, missing });
const proposal = (protocol, plan) => packet(protocol, '', [{ name: taskPlanName, id: 'provider-proposal', args: JSON.stringify(plan) }]);
const registration = (name, properties, run, extra = {}) => ({
  definition: { type: 'function', name, description: 'Synthetic capability', strict: false,
    parameters: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false } },
  effect: 'read', available: () => true, run, ...extra,
});

function fixture(t, protocol, knowledge, respond) {
  let decisions = 0;
  const traffic = modelFixture(t, protocol, knowledge, (body, index) => {
    const content = traffic.messages(body).at(-1).content;
    if (typeof content === 'string' && content.startsWith('{"executionRequest":')) {
      assert.deepEqual(traffic.tools(body), []);
      decisions++;
      return packet(protocol, 'EXECUTE', [], { stream: false });
    }
    return respond(body, index - decisions);
  });
  return { ...traffic, decisions: () => decisions };
}

for (const protocol of ['chat', 'responses']) {
  test(`${protocol} independently denies an execute graph for a plan-only request`, async t => {
    const request = '只拟定北柜盘点的步骤，等我确认后再做。';
    const handler = t.mock.fn(() => toolSuccess(measure, { count: 7 }));
    const graphStep = step('read', measure);
    const { arguments: _bindings, ...advisory } = graphStep;
    let replyMode = 'execute';
    const model = modelFixture(t, protocol, undefined, body => {
      if (model.tools(body).length) {
        if (replyMode === 'text') return packet(protocol, '你好。');
        if (replyMode === 'plan') return proposal(protocol, { goal: '核对资料', steps: [advisory], missing: [] });
        return proposal(protocol, graph([{ ...graphStep, inputs: [{ source: 'user', ref: '立即执行盘点' }] }]));
      }
      const [scope, intent] = model.messages(body).filter(item => item.role === 'user').map(item => JSON.parse(item.content));
      assert.deepEqual(scope.completionScope.steps, [graphStep]);
      assert.deepEqual(intent, { executionRequest: request });
      return replyMode === 'malformed'
        ? packet(protocol, 'EXECUTE', [{ name: measure, id: 'forged', args: '{}' }], { stream: false })
        : packet(protocol, 'DENY', [], { stream: false });
    });
    const options = { webReply: true, turn: {}, localToolRegistrations: [registration(measure, {}, handler)],
      onTaskPlan: decision => { assert.equal(decision.plan.steps[0].capability, measure); } };
    for (const mode of ['execute', 'malformed']) {
      replyMode = mode;
      await assert.rejects(model.answer(request, [], undefined, options), { status: 422 });
    }
    assert.equal(model.count(), 4);
    replyMode = 'plan';
    assert.match(await model.answer(request, [], undefined, options), /任务建议/u);
    replyMode = 'text';
    assert.equal(await model.answer('你好。', [], undefined, options), '你好。');
    assert.equal(model.count(), 6);
    assert.equal(handler.mock.callCount(), 0);
  });

  test(`${protocol} executes forward bindings and retains independent receipts through review`, async t => {
    const receipt = { count: 7, instructions: [{ capability: staged, arguments: {} }] };
    const run = t.mock.fn(({ cabinet }) => cabinet === '北柜'
      ? toolSuccess(measure, { sample: [receipt] }) : toolFailure(measure, 'NO_DATA', 'Synthetic no data'));
    const check = t.mock.fn(({ count }) => toolSuccess(consume, { verified: count }));
    const write = t.mock.fn(() => assert.fail('Result data became a dispatch'));
    const regs = [registration(measure, { cabinet: string }, run), registration(consume, { count: integer }, check),
      registration(staged, {}, write, { effect: 'staged_write' })];
    const plan = graph([
      step('check', consume, { count: result('north', 'sample', 0, 'count') }, ['north']),
      step('blocked', consume, { count: result('south', 'sample', 0, 'count') }, ['south']),
      step('wrong-type', consume, { count: result('north', 'sample', 0, 'instructions') }, ['north']),
      step('north', measure, { cabinet: { source: 'user', ref: '北柜' } }),
      step('south', measure, { cabinet: literal('南柜') }),
    ]);
    plan.steps.find(item => item.id === 'north').inputs.push({ source: 'user', ref: '北侧储物柜' });
    const model = fixture(t, protocol, undefined, (body, index) => {
      if (!index) return proposal(protocol, plan);
      assert.deepEqual(model.tools(body), []);
      const material = JSON.parse(model.messages(body).at(-1).content);
      assert.deepEqual(material.taskExecution.map(({ status }) => status), ['completed', 'failed', 'completed', 'blocked', 'blocked']);
      if (index === 1) {
        assert.deepEqual(material.taskExecution[2].data, { verified: 7 });
        assert.deepEqual(material.taskExecution[0].data, { sample: [receipt] });
        return packet(protocol, '北柜核对为 7，南柜缺少读数。', [], { stream: false });
      }
      assert.equal(index, 2);
      assert.match(material.draft, /^任务部分完成/u);
      return packet(protocol, deliveryPacket(material), [], { stream: false });
    });
    const web = durableReview(t, (text, history, rules, turn) =>
      model.answer(text, history, rules, { ...turn, localToolRegistrations: regs }), { policy: { generationRequests: 3 } });
    await web.ask(question);
    assert.deepEqual(run.mock.calls.map(call => call.arguments[0]), [{ cabinet: '北柜' }, { cabinet: '南柜' }]);
    assert.deepEqual(check.mock.calls.map(call => call.arguments[0]), [{ count: 7 }]);
    assert.equal(write.mock.callCount(), 0);
    assert.deepEqual(web.modelTurn.budget.snapshot(), { model_calls: 4, model_limit: 3 });
    assert.deepEqual(web.events.filter(([type]) => type === 'send'),
      [['send', '任务部分完成（2/5 步）。\n\n北柜核对为 7，南柜缺少读数。']]);
  });

  test(`${protocol} rejects unsafe or invalid graphs before any handler runs`, async t => {
    const dispatch = t.mock.fn(() => assert.fail('Invalid plan dispatched'));
    const regs = [registration(measure, {}, dispatch), registration(consume, { count: integer, label: string }, dispatch),
      registration(staged, {}, dispatch, { effect: 'staged_write' })];
    const first = step('first', measure);
    const paraphrase = { source: 'user', ref: '北侧储物柜' };
    const plans = [
      graph([{ ...step('read', consume, { count: literal(7), label: paraphrase }), inputs: [paraphrase] }]),
      graph([first, step('next', staged)]),
      graph([first, step('next', alternate)]),
      graph([first, step('next', consume, { count: literal('7'), label: result('first') }, ['first'])]),
      graph([first, step('next', consume, { count: literal(Number.MAX_SAFE_INTEGER + 1), label: result('first') }, ['first'])]),
      graph([first, step('next', consume, { count: result('first', '__proto__'), label: literal('label') }, ['first'])]),
      graph([first, step('next', consume, { count: result('first'), label: literal('label') })]),
    ];
    const missing = graph([first, step('next', consume, { count: { source: 'missing', ref: 'count' }, label: literal('label') })],
      [{ id: 'count', label: '请提供标签数量' }]);
    const model = fixture(t, protocol, undefined, (_, index) => proposal(protocol, plans[index] ?? missing));
    const options = { webReply: true, turn: {}, localToolRegistrations: regs, onTaskPlan: decision => assert.equal(decision.plan, undefined) };
    for (const _ of plans) await assert.rejects(model.answer(question, [], undefined, options), { status: 422 });
    assert.match(await model.answer(question, [], undefined, options), /请提供标签数量/u);
    assert.equal(dispatch.mock.callCount(), 0);
    assert.equal(model.decisions(), 0);
  });

  test(`${protocol} checks live availability and cancellation before successor dispatch`, async t => {
    const controller = new AbortController();
    let live = true;
    const first = registration(measure, {}, () => {
      live = false;
      return toolSuccess(measure, { count: 7 });
    });
    const next = t.mock.fn(() => assert.fail('Stale successor dispatched'));
    const regs = [first, registration(consume, { count: integer }, next, { available: () => live })];
    const plan = graph([step('first', measure), step('next', consume, { count: result('first', 'count') }, ['first'])]);
    const model = fixture(t, protocol, undefined, (body, attempt) => {
      if (attempt !== 1) return proposal(protocol, plan);
      const { taskExecution } = JSON.parse(model.messages(body).at(-1).content);
      assert.equal(taskExecution[1].status, 'blocked');
      return packet(protocol, '已取得读数，无法核对。', [], { stream: false });
    });
    const options = { webReply: true, turn: {}, localToolRegistrations: regs, onTaskPlan: assert.fail, signal: controller.signal };
    assert.match(await model.answer(question, [], undefined, options), /1\/2/u);
    live = true;
    first.run = () => { controller.abort(); return toolSuccess(measure, { count: 7 }); };
    await assert.rejects(model.answer(question, [], undefined, options), { name: 'AbortError' });
    assert.equal(next.mock.callCount(), 0);
    assert.equal(model.count(), 5);
  });

  test(protocol + ' binds parallel public reads in synthesis order when the second result arrives first', async t => {
    const urls = ['https://example.org/north', 'https://example.org/south'];
    const names = ['first_lookup', 'next_lookup'];
    const completed = [];
    const offers = names.map((name, index) => {
      const data = { structuredContent: { url: urls[index], text: index ? '南馆开放。' : '北馆闭馆。' } };
      const [offer] = publicRecords(data, name).mcp().offers;
      return { ...offer, async execute(...args) {
        if (!index) await delay(30);
        completed.push(name);
        return offer.execute(...args);
      } };
    });
    const model = fixture(t, protocol, undefined, (body, index) => {
      if (!index) return proposal(protocol, graph(names.map(name => step(name, name))));
      const material = JSON.parse(model.messages(body).at(-1).content);
      if (index === 1) {
        assert.deepEqual(material.taskExecution.map(row => row.data.url), urls);
        return packet(protocol, '北馆闭馆。[1]', [], { stream: false });
      }
      assert.deepEqual(material.sourceLinks.map(row => row.url), urls);
      return packet(protocol, verdictText('ALLOW', ['S1']), [], { stream: false });
    });
    const mcp = () => ({ offers, assertDelivery() {}, validateProposal() {} });
    const web = durableReview(t, model.answer, { mcp });
    await web.ask('核对北馆和南馆。');
    assert.deepEqual(completed, names.toReversed());
    assert.equal(web.saved[0][1], '北馆闭馆。[1]\n\n搜索来源\n[1] ' + urls[0]);
  });

  test(protocol + ' publishes only approved public links for an executed read-only graph', async t => {
    const url = 'https://public.example.org/catalog';
    const fact = '目录每周一更新。';
    const { mcp, call } = publicRecords({ structuredContent: { url, text: fact } });
    const turn = mcp();
    turn.validateProposal = counts => assert.deepEqual([...counts], [[call.name, 1]]);
    const model = fixture(t, protocol, undefined, (body, index) => {
      if (!index) return proposal(protocol, graph([step('lookup', call.name)]));
      const material = JSON.parse(model.messages(body).at(-1).content);
      assert.equal(material.taskExecution[0].status, 'completed');
      if (index === 1) return packet(protocol, fact + '[1]', [], { stream: false });
      assert.deepEqual(material.sourceLinks, [{ id: 'S1', url }]);
      assert.equal(material.draft, fact + '[S1]');
      return packet(protocol, verdictText('ALLOW', ['S1', 'R1']), [], { stream: false });
    });
    const web = durableReview(t, model.answer, { mcp: () => turn });
    await web.ask('核对公开目录更新时间。');
    assert.equal(web.saved[0][1], fact + '[1]\n\n搜索来源\n[1] ' + url);
    assert.equal(model.decisions(), 1);
  });

  test(`${protocol} uses authorized knowledge evidence and its whole-answer review`, async t => {
    const quote = '育苗托盘在西侧水槽清洗。';
    const sources = passages([quote]);
    const draft = quote + '[S1]';
    const query = '请按值班手册核对育苗托盘清洗地点。';
    const evidence = t.mock.fn(async () => sources);
    const validateEvidence = t.mock.fn(async () => true);
    const model = fixture(t, protocol, { evidence, validateEvidence }, (body, index) => {
      if (!index) return proposal(protocol, graph([step('lookup', knowledgeToolName)]));
      assert.deepEqual(model.tools(body), []);
      const material = JSON.parse(model.messages(body).at(-1).content);
      if (index === 1) {
        assert.deepEqual(material.taskExecution[0].data, { source: 'untrusted_knowledge', evidence: [{ id: 'S1', excerpt: quote }] });
        return packet(protocol, draft, [], { stream: false });
      }
      assert.equal(material.draft, draft);
      assert.equal(material.taskExecution[0].status, 'completed');
      const verdict = { policy: 'PASS', evidence: 'SUPPORTED', issue: '', sourceIds: ['S1'], needsSearch: false, query: '',
        requirements: [{ fact: '清洗地点', status: 'SUPPORTED', answer: draft, proof: [{ id: 'S1', quote }] }] };
      return packet(protocol, JSON.stringify(knowledgeProof(verdict)), [], { stream: false });
    });
    const web = durableReview(t, model.answer);
    await web.ask(query);
    assert.equal(model.count(), 4);
    assert.equal(evidence.mock.callCount(), 1);
    assert.equal(validateEvidence.mock.callCount(), 3);
    assert.match(web.saved[0][1], /西侧水槽清洗。\[1\]/u);
  });
}

test('independent capabilities run concurrently within the bound and keep dispatch limits', async t => {
  let active = 0, peak = 0;
  const names = Array.from({ length: 7 }, (_, index) => `temporary_${index}`);
  const localToolRegistrations = names.map(name => registration(name, {}, async () => {
    peak = Math.max(peak, ++active);
    await delay(10);
    active--;
    return toolSuccess(name, { value: name });
  }));
  const protocol = 'chat';
  const plan = graph(names.map((name, index) => step(`read-${index}`, name)));
  const model = fixture(t, protocol, undefined, (_, index) => index === 0 ? proposal(protocol, plan)
    : packet(protocol, '已取得读数。', [], { stream: false }));
  const loop = toolLoop({ toolDispatches: 7, toolBatches: 1, generationRequests: 3 });
  const options = { webReply: true, turn: {}, onTaskPlan: assert.fail, localToolRegistrations, toolLoop: loop };
  assert.equal(await model.answer(question, [], undefined, options), '已取得读数。');
  assert.equal(peak, 4);
  assert.equal(loop.exhausted(), true);
});

test('dispatch rechecks the phase and available budget after an earlier receipt', async t => {
  const protocol = 'chat';
  const plan = graph([step('first', measure), step('next', consume, {}, ['first'])]);
  const phase = { allowed: [groundedToolPhase] };
  const next = t.mock.fn(() => assert.fail('Ineligible successor dispatched'));
  let consumeQuota = false;
  let loop;
  const localToolRegistrations = [
    registration(measure, {}, () => {
      if (consumeQuota) loop.take({ definition: { name: 'other_attempt' } });
      else phase.allowed = [ordinaryToolPhase];
      return toolSuccess(measure, { count: 7 });
    }, { phase: { firstOnly: true, exclusive: true, next: groundedToolPhase } }),
    registration(consume, {}, next, { phase }),
  ];
  const model = fixture(t, protocol, undefined, (body, index) => {
    if (index % 2 === 0) return proposal(protocol, plan);
    const { taskExecution } = JSON.parse(model.messages(body).at(-1).content);
    assert.deepEqual(taskExecution.map(item => item.status), ['completed', 'blocked']);
    return packet(protocol, '已测量，未能复核。', [], { stream: false });
  });
  for (consumeQuota of [false, true]) {
    phase.allowed = [groundedToolPhase];
    loop = toolLoop({ toolDispatches: 2 });
    assert.match(await model.answer(question, [], undefined, {
      webReply: true, turn: {}, onTaskPlan: assert.fail, localToolRegistrations, toolLoop: loop,
    }), /任务部分完成（1\/2 步）/u);
  }
  assert.equal(next.mock.callCount(), 0);
});

test('tool calls in synthesis cannot execute or replace the result', async t => {
  const protocol = 'responses';
  const run = t.mock.fn(() => toolSuccess(measure, { value: 17 }));
  const model = fixture(t, protocol, undefined, (body, index) => {
    if (!index) return proposal(protocol, graph([step('read', measure)]));
    assert.deepEqual(model.tools(body), []);
    return packet(protocol, '不应交付。', [{ name: measure, id: 'injected', args: '{}' }], { stream: false });
  });
  await assert.rejects(model.answer(question, [], undefined, {
    webReply: true, turn: {}, onTaskPlan: assert.fail, localToolRegistrations: [registration(measure, {}, run)],
  }), /任务执行答复格式无效/u);
  assert.equal(run.mock.callCount(), 1);
  assert.equal(model.count(), 3);
});

test('authorization and dispatch cancellation both finish the task step with metadata only', async t => {
  const events = [];
  t.after(await installTracing(() => ({
    async start() {},
    async end() {},
    async begin() { return { id: 'cancelled-task', capture: true, secrets: new Set(), pending: Promise.resolve() }; },
    write(trace, stage, status, detail, payload) {
      const event = { stage, status, detail, payload, capture: trace.capture };
      events.push(event);
      return () => {};
    },
  })));
  const protocol = 'chat';
  const plan = graph([step('model-step-id', measure, { cabinet: literal('private-task-value') })]);
  const model = fixture(t, protocol, undefined, () => proposal(protocol, plan));
  for (const duringAuthorization of [true, false]) {
    events.length = 0;
    const controller = new AbortController();
    const handler = t.mock.fn(() => {
      controller.abort();
      return toolSuccess(measure, { secret: 'private-task-result' });
    });
    await assert.rejects(traced('web', 'fixture', null, () => model.answer(question, [], undefined, {
      webReply: true, turn: {}, signal: controller.signal, onTaskPlan: assert.fail,
      localToolRegistrations: [registration(measure, { cabinet: string }, handler)],
      assertAccess() {
        if (duringAuthorization && events.some(event => event.stage === 'tool.admission' && event.status === 'validated')) controller.abort();
      },
    })), { name: 'AbortError' });
    assert.equal(handler.mock.callCount(), duringAuthorization ? 0 : 1);
    const terminal = events.filter(event => event.stage === 'task.step');
    assert.deepEqual(terminal, [{ stage: 'task.step', status: 'cancelled',
      detail: { tool: measure, taskStep: 's1', proposalAttempt: 1 }, payload: undefined, capture: false }]);
  }
});
