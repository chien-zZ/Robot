import assert from 'node:assert/strict';
import test from 'node:test';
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
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, `${base}/responses`);
    return scriptedCompletion(JSON.parse(options.body), mixed.script, state);
  });
  const complete = (text, instructions, purpose) => run(text, [], instructions, { purpose });
  const ground = () => reviewSearchReply({ question: mixed.question, excerpts: [{ identity: 'doc', excerpt: quote }], complete,
    generate: evidence => complete(JSON.stringify({ question: mixed.question, evidence }), '撰写草稿', 'knowledge_answer'),
    grounding: { identity: item => item.identity, render: draft => draft },
  });
  assert.deepEqual(await ground(), { fallback: 'evidence' });
  const calculated = await run(mixed.question, [], undefined, { webSearch: true, turn: { delta() {} } });
  assert.match(calculated, /计算结果：323/u);
  assert.ok(!calculated.includes(quote));
  assert.equal((await ground()).text, `${quote}[S1]\n计算结果：323`);
});
