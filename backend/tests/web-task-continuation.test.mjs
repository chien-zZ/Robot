import assert from 'node:assert/strict';
import test from 'node:test';
import { continueTask, parseTaskContinuation } from '../web-task-continuation.mjs';
import { turnTools } from '../assistant-tools.mjs';
import { buildChatRequest, buildResponsesRequest, parseChatResponse, parseResponsesResponse } from '../model-adapter.mjs';
import { exclusiveProposal } from '../web-task-decision.mjs';
import { taskContinuationName } from '../task-plan.mjs';
import { toolLoop } from '../tool-loop.mjs';
import { taskCapability, taskResultContractVersion } from '../web-task-receipts.mjs';
import { packet } from './knowledge-handoff-fixture.mjs';

const task = { id: 'offered-id', goal: '测量样本', version: 4, inputs: {}, graph: { plan: { missing: [{ id: 'count' }] } } };
const message = '样本数是 17，请继续。';
const supplement = { slot: 'count', source: '17', value: 17 };

function call(overrides = {}) {
  return { name: taskContinuationName, arguments: JSON.stringify({
    id: task.id, action: 'resume', reference: '样本', values: [supplement], ...overrides,
  }) };
}

test('ordinary continuation checks the saved result declaration before claiming or executing', async t => {
  const tools = turnTools('请核对样本日期', {});
  const offer = tools.offer('add_days');
  const step = { id: 'check', capability: 'add_days', goal: '核对日期', criterion: '回执含日期', inputs: [], dependsOn: [],
    arguments: { date: { source: 'literal', value: '2026-12-23' }, days: { source: 'missing', ref: 'count' } } };
  const graph = { plan: { mode: 'execute', goal: task.goal, steps: [step], missing: [{ id: 'count', label: '天数' }] },
    userMessages: [], batches: [['check']], revisions: { check: taskCapability(offer) }, resultContractVersion: taskResultContractVersion };
  const pending = [{ ...task, intent: 'execute', graph }];
  const claim = t.mock.fn(() => 'claimed');
  const options = { tasks: { claim }, toolLoop: toolLoop(), onTaskPlan: assert.fail };
  const resume = (current, execute) => continueTask(call(), options, pending, message, () => ({ offer: () => current }), execute);
  await assert.rejects(resume({ ...offer, resultSchema: undefined }, assert.fail), {
    status: 422, message: '本轮无法确认要继续的任务，请明确说明。',
  });
  assert.equal(claim.mock.callCount(), 0);
  assert.equal(await resume(offer, (batches, active) => {
    assert.deepEqual(batches, [[step]]);
    return active;
  }), 'claimed');
  assert.equal(claim.mock.callCount(), 1);
});

test('continuation decisions are scoped to offered tasks and immutable, cited missing inputs', () => {
  const parsed = parseTaskContinuation(call(), [task], message);
  assert.deepEqual(parsed.decision, { id: task.id, version: 4, action: 'resume', values: { count: 17 }, sources: { count: '17' } });
  assert.equal(parseTaskContinuation(call({ id: 'unoffered' }), [task], message), undefined);
  assert.equal(parseTaskContinuation(call({ values: [{ ...supplement, value: 71 }] }), [task], message), undefined);
  assert.equal(parseTaskContinuation(call({ values: [supplement, supplement] }), [task], message), undefined);
  assert.equal(parseTaskContinuation(call(), [{ ...task, inputs: { count: { value: 20 } } }], message), undefined);
  assert.deepEqual(parseTaskContinuation(call({ id: '', action: 'clarify', reference: '', values: [] }), [task], message), {
    action: 'clarify',
  });
  const other = { ...task, id: 'other', goal: '核对订单' };
  assert.equal(parseTaskContinuation(call({ reference: '订单' }), [task, other], '订单数是 17，请继续。'), undefined);
  assert.equal(parseTaskContinuation(call(), [task, other], message).task.id, task.id);
  assert.equal(parseTaskContinuation(call({ reference: '17' }), [task, other], message), undefined);
  assert.equal(parseTaskContinuation(call({ reference: '样本', values: [] }), [task], '不要继续测量样本。'), undefined);
  assert.equal(parseTaskContinuation(call({ reference: '样本', values: [] }), [task], '这是样本。'), undefined);
  assert.equal(parseTaskContinuation(call({ action: 'cancel', values: [] }), [task], '请取消测量样本。').decision.action, 'cancel');
});

for (const protocol of ['chat', 'responses']) {
  test(`${protocol} continuation resolves overlapping proposal goals using the original requests`, async () => {
    const measurement = { ...task, graph: { plan: { ...task.graph.plan, goal: '测量样本并核对结果' } } };
    const advisory = { ...measurement, id: 'advisory-id', goal: '请先规划核对方案。' };
    const question = '继续测量任务，样本数是 17。';
    const parse = protocol === 'chat' ? parseChatResponse : parseResponsesResponse;
    const selected = call({ reference: '测量' });
    const payload = await packet(protocol, '', [{ name: selected.name, id: 'selection', args: selected.arguments }], { stream: false }).json();
    const parsed = parse(payload);
    const state = { decisionOffers: new Set([taskContinuationName]), round: 0, protocol };
    assert.equal(exclusiveProposal(state, parsed, taskContinuationName), true);
    const [proposal] = parsed.toolCalls;
    assert.equal(parseTaskContinuation(proposal, [measurement, advisory], question)?.task.id, measurement.id);

    const anotherMeasurement = { ...advisory, goal: '请测量另一组样本。', graph: task.graph };
    assert.equal(parseTaskContinuation(proposal, [measurement, anotherMeasurement], question), undefined);
    const generatedOnly = { ...measurement, goal: '整理报告' };
    assert.equal(parseTaskContinuation(proposal, [generatedOnly, advisory], question), undefined);
  });

  test(`${protocol} continuation rejects premature prose and mixed function decisions`, async () => {
    const parse = protocol === 'chat' ? parseChatResponse : parseResponsesResponse;
    const build = protocol === 'chat' ? buildChatRequest : buildResponsesRequest;
    const { body } = build('scripted', '', [{ role: 'user', content: message }]);
    assert.ok(body);
    const state = { decisionOffers: new Set([taskContinuationName]), round: 0, protocol };
    const first = { ...call(), id: 'choice', args: call().arguments };
    const competing = { ...first, name: 'calculate', id: 'competing', args: '{}' };
    const parsed = await packet(protocol, '', [first], { stream: false }).json();
    assert.equal(exclusiveProposal(state, parse(parsed), taskContinuationName), true);
    const mixed = await packet(protocol, '', [first, competing], { stream: false }).json();
    assert.equal(exclusiveProposal(state, parse(mixed), taskContinuationName), false);
    const premature = await packet(protocol, '我已继续。', [first], { stream: false }).json();
    assert.equal(exclusiveProposal(state, parse(premature), taskContinuationName), false);
    assert.equal(exclusiveProposal({ ...state, round: 1 }, parse(parsed), taskContinuationName), false);
  });
}
