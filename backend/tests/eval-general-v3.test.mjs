import assert from 'node:assert/strict';
import test from 'node:test';
import { turnTools } from '../assistant-tools.mjs';
import { calculateToolName, runCalculation } from '../calculator.mjs';
import { scriptedCompletion } from '../eval/general-model.mjs';
import { scenarios as v2 } from '../eval/general-scenarios-v2.mjs';
import { scenarios } from '../eval/general-scenarios-v3.mjs';
import { responder } from '../reply.mjs';
import { reviewSearchReply } from '../search-review.mjs';

const [available, unavailable] = scenarios.slice(v2.length);
const mixed = available.turns.find(turn => turn.id === 'knowledge-and-calculation');
const message = content => ({ role: 'user', content });

test('00A v3 preserves v2 turns and pairs the natural-language goals by travelStep availability', () => {
  assert.deepEqual(scenarios.slice(0, v2.length).map(item => [item.id, item.turns]), v2.map(item => [item.id, item.turns]));
  assert.deepEqual([available.travelStep, unavailable.travelStep], [true, false]);
  assert.deepEqual(available.turns, unavailable.turns);
  assert.ok(available.turns.every(turn => !Object.hasOwn(turn, 'mode') && !/^\s*(?:\/kb|查知识库)/u.test(turn.question)));
});

test('00A v3 reference depends on the latest prior user message rather than the fixture turn or assistant history', async () => {
  const [, , , setup, reference, switchTopic, afterSwitch] = available.turns;
  assert.equal(reference.question, afterSwitch.question);
  const ask = async prior => {
    const response = await scriptedCompletion({ input: [...prior, message(reference.question)] }, reference.script).json();
    return response.output[0].content[0].text;
  };
  assert.equal(await ask([]), '请说明是哪次活动的签到。');
  assert.equal(await ask([{ role: 'assistant', content: setup.question }]), '请说明是哪次活动的签到。');
  assert.equal(await ask([message(setup.question)]), '周敏负责签到。');
  assert.equal(await ask([message(setup.question), message(reference.question), message(switchTopic.question)]), '顾宁负责签到。');
});

test('00A v3 requests offered calculation and can assemble both goals from real tool output and supplied evidence', async t => {
  const base = 'https://echo-general-natural.invalid/v1';
  const run = responder({ reply: { mode: 'model' } }, { pool: [{ id: 'natural-fixture', base, model: 'scripted', protocol: 'responses' }] });
  const quote = mixed.script.knowledge.quote;
  const state = {};
  const calculations = [];
  const args = { expression: mixed.script.calculation };
  const onLocalResult = result => {
    assert.equal(result.tool, calculateToolName);
    assert.deepEqual(result, runCalculation(calculateToolName, args));
    assert.ok(turnTools(mixed.question, {}).offer(result.tool).groundedReceipt(args, result));
    calculations.push({ id: `C${calculations.length + 1}`, args, result: result.data });
  };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, `${base}/responses`);
    const body = JSON.parse(options.body);
    const [call, output] = body.input.slice(-2);
    if (output?.type === 'function_call_output') {
      assert.equal(call.name, calculateToolName);
      assert.equal(output.call_id, call.call_id);
      assert.deepEqual(JSON.parse(call.arguments), args);
      assert.deepEqual(JSON.parse(output.output).data, calculations.at(-1).result);
    }
    return scriptedCompletion(body, mixed.script, state);
  });
  const complete = (text, instructions, purpose) => run(text, [], instructions, { purpose });
  const ground = (receipts = calculations) => reviewSearchReply({
    question: mixed.question, excerpts: [{ identity: 'doc', excerpt: quote }], complete,
    generate: evidence => complete(JSON.stringify({ question: mixed.question, evidence, calculations: receipts }), '撰写草稿', 'knowledge_answer'),
    grounding: {
      identity: item => item.identity, calculations: receipts,
      render: draft => draft.replace(/^.+ = (\S+) \[C\d+\]$/gmu, '计算结果：$1'),
    },
  });
  assert.deepEqual(await ground(), { fallback: 'evidence' });
  const calculated = await run(mixed.question, [], undefined, { webSearch: true, turn: { delta() {} }, onLocalResult });
  assert.match(calculated, /计算结果：323/u);
  assert.ok(!calculated.includes(quote));
  assert.equal(calculations.length, 1);
  assert.equal(calculations[0].result.result, 323);
  t.diagnostic(JSON.stringify({ calculations }));
  assert.deepEqual(await ground([]), { fallback: 'evidence' });
  assert.equal((await ground()).text, `${quote}[S1]\n计算结果：323`);
});
