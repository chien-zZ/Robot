import assert from 'node:assert/strict';
import test from 'node:test';
import { toolSuccess } from '../tool-result.mjs';
import { authorizeCompletionRead, requireTaskExecutionIntent } from '../web-task-decision.mjs';
import { fixture, packet } from './knowledge-handoff-fixture.mjs';

function review(protocol, text, observed) {
  const requests = [];
  const client = { async postPinned(candidate, path, body, purpose) {
    requests.push({ body, purpose });
    const finishReason = protocol === 'chat' ? 'stop' : 'completed';
    return { response: { ok: true }, parsed: { protocol, text, finishReason, toolCalls: [] } };
  } };
  const action = { effect: 'staged_write', definition: { name: 'w', parameters: { type: 'object' } }, execute: assert.fail };
  const state = { protocol, candidate: { model: 'local' }, offered: new Map([['w', action]]), observed };
  const options = { workSignal: new AbortController().signal, tasks: { actions: true }, generationBudget: { remainingGeneration: () => 3 } };
  return { client, state, options, inspect(goal) {
    assert.equal(requests.length, 1);
    const [{ body, purpose }] = requests;
    assert.equal(purpose, 'task_intent');
    assert.equal(body.tools, undefined);
    const messages = (body.messages ?? body.input).filter(message => message.role === 'user');
    assert.deepEqual(JSON.parse(messages.at(-1).content), { executionRequest: goal });
    return { instructions: body.instructions ?? body.messages[0].content, scope: JSON.parse(messages[0].content).completionScope };
  } };
}

const observed = new Map(['A-4', 'B-6'].map((k, i) => ['r' + i, {
  offer: { definition: { name: 'q' } }, args: { k }, result: toolSuccess('q', { k, n: i + 1 }),
}]));
const steps = [...observed.keys()].map((ref, i) => ({
  id: 'w' + i, capability: 'w', dependsOn: [ref],
  arguments: { k: { source: 'result', ref, path: ['k'] }, n: { source: 'result', ref, path: ['n'] } },
}));
const plan = { steps, authorization: steps.map(step => ({ stepId: step.id, confirmationRequired: true })) };

for (const protocol of ['chat', 'responses']) {
  test(protocol + ' asking for the outcome exposes no new callable action', async t => {
    const seen = [];
    const model = fixture(t, protocol, undefined, body => {
      seen.push({ tools: model.tools(body), instructions: body.instructions ?? body.messages[0].content });
      return packet(protocol, '未执行。', [], { stream: Boolean(body.stream) });
    });
    const definition = { name: 'guarded', type: 'function', parameters: { type: 'object', properties: {} } };
    const mcpTurn = { offers: [{ definition, effect: 'staged_write', resolveAction: assert.fail, execute: assert.fail }] };
    const tasks = { actions: true, pending: () => [], open: assert.fail };
    for (const goal of ['只报告 A-4 的情况。', '现在提交 A-4 并核实结果。']) {
      await model.answer(goal, [], undefined, { webSearch: true, mcpTurn, tasks, onTaskPlan: assert.fail });
    }
    assert.equal(seen.length, 2);
    assert.deepEqual(seen[0].tools, seen[1].tools);
    assert.ok(!seen[0].tools.includes(definition.name));
    assert.match(seen[1].instructions, /另要求事后核查时无需预知结果/u);
  });

  test(protocol + ' independent reporting preserves both source bindings and the strict decision boundary', async () => {
    const goal = '分别核对 A-4 和 B-6，符合条件的现在逐项提交，事后分别报告结果。';
    for (const text of ['EXECUTE', 'DENY', 'EXECUTE\nDENY', 'EXECUTE_GROUNDED', '']) {
      const { client, state, options, inspect } = review(protocol, text, observed);
      const decision = requireTaskExecutionIntent(client, state, goal, options, plan);
      if (text === 'EXECUTE') await decision;
      else await assert.rejects(decision, { status: 422 });
      const { instructions, scope } = inspect(goal);
      assert.match(instructions, /事后核查不能补足依据/u);
      assert.deepEqual(scope.operations.map(item => [item.sources, item.arguments]), [
        [['r0'], { k: 'A-4', n: 1 }], [['r1'], { k: 'B-6', n: 2 }],
      ]);
    }
  });

  test(protocol + ' protected planning retains confirmations and cannot override a denied or deferred request', async () => {
    for (const [goal, text] of [['现在分别提交两项并核实结果。', 'EXECUTE'], ['只报告之前的结果。', 'DENY'],
      ['第一项成功才提交第二项。', 'DENY'], ['以后再处理。', 'DENY']]) {
      const { client, state, options, inspect } = review(protocol, text);
      const decision = requireTaskExecutionIntent(client, state, goal, options, plan);
      if (text === 'DENY') await assert.rejects(decision, { status: 422 });
      else await decision;
      const { instructions, scope } = inspect(goal);
      assert.deepEqual(scope.confirmationRequired, ['w0', 'w1']);
      assert.match(instructions, /提议前无需预知结果/u);
    }
    const { client, state, options, inspect } = review(protocol, 'DENY');
    const goal = '只核对当前情况。';
    assert.equal(await authorizeCompletionRead(client, state, goal, options), false);
    assert.doesNotMatch(inspect(goal).instructions, /提议前无需预知结果/u);
  });

  test(protocol + ' independent reporting preserves cited inputs without hiding other evidence', async () => {
    const goal = '现在分别处理两项，各自完成后再核对结果。';
    for (const text of ['EXECUTE', 'DENY']) {
      const { client, state, options, inspect } = review(protocol, text, observed);
      const extra = { k: 'C-8', n: 3 };
      state.proposalReads = new Map(observed);
      state.proposalReads.set('r2', { offer: { definition: { name: 'q' } }, args: { k: extra.k }, result: toolSuccess('q', extra) });
      const decision = requireTaskExecutionIntent(client, state, goal, options, plan);
      if (text === 'EXECUTE') await decision;
      else await assert.rejects(decision, { status: 422 });
      const { scope, instructions } = inspect(goal);
      assert.deepEqual(scope.operations.map(item => item.sources), [['r0'], ['r1']]);
      assert.deepEqual(Object.values(scope.queries).map(query => query.retained), [true, true, false]);
      assert.deepEqual(scope.observed.r2, extra);
      assert.match(instructions, /仅供随后查询的值不属于当前必需输入/u);
      assert.match(instructions, /发起条件依赖尚未知晓的结果，必须 DENY/u);
    }
  });

  test(protocol + ' a read-only request keeps the exact input and the reporting boundary', async t => {
    const goal = '只核对 M-13 的现状。';
    const seen = [];
    const model = fixture(t, protocol, undefined, body => {
      const messages = model.messages(body);
      seen.push({ text: messages.at(-1).content, rules: body.instructions ?? messages[0].content });
      return packet(protocol, '暂无依据。', [], { stream: Boolean(body.stream) });
    });
    await model.answer(goal, [], undefined, { webSearch: true, mcpTurn: { offers: [] } });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].text, goal);
    assert.match(seen[0].rules, /按参数定义.*原样截取对应值.*不猜测缺失值/u);
    assert.match(seen[0].rules, /当前状态.*未决事项或未来风险/u);
  });
}
