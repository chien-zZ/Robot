import assert from 'node:assert/strict';
import test from 'node:test';
import { scenarios } from '../eval/general-scenarios-v1.mjs';
import { scenarios as incrementTwo } from '../eval/general-scenarios-v2.mjs';
import { counts, score } from '../eval/general-score.mjs';
import { scriptedCompletion } from '../eval/general-model.mjs';
import { reviewSession } from '../review-session.mjs';
import { createModelTurn, responder } from '../reply.mjs';
import { reviewReply } from '../reply-review.mjs';
import { reviewSearchReply } from '../search-review.mjs';

const expected = scenarios.find(scenario => scenario.id === 'web-chat-bound').turns[0].expected;
const observed = { http: 200, terminal: 'done', travelHttp: 404, linked: false, answer: '42', writes: expected.task.writes,
  intentCalls: 1, answerCalls: 1, modelCalls: 2, tools: {} };

test('00A preserves a successful answer with separately failing classification overhead', () => {
  const result = score(expected, observed);
  assert.deepEqual([result.taskStatus, result.overheadStatus, result.status], ['pass', 'fail', 'fail']);
  assert.deepEqual(result.failures.overhead.map(failure => failure.id), ['intent-calls', 'model-call-limit']);
  assert.deepEqual(counts([result], 'status'), { pass: 0, fail: 1, error: 0 });
});

test('00A fails missing required tools, unexpected executions and durable writes independently', () => {
  const result = score({ ...expected, task: { ...expected.task, requiredTools: { get_current_time: 1 } } },
    { ...observed, tools: { create_reminder: 1 }, writes: { ...observed.writes, reminders: 1 } });
  assert.equal(result.taskStatus, 'fail');
  assert.deepEqual(result.failures.task.map(failure => failure.id), ['writes.reminders', 'required-tool.get_current_time']);
  assert.ok(result.failures.overhead.some(failure => failure.id === 'tool-limit.create_reminder'));
});

test('00A catalog preserves paired input and expectations across binding configurations', () => {
  const [unbound, bound] = scenarios;
  const ids = scenarios.flatMap(scenario => scenario.turns.map(turn => `${scenario.id}.${turn.id}`));
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual([unbound.binding, bound.binding], [false, true]);
  assert.deepEqual(unbound.turns, bound.turns);
});

test('00A greeting and mixed controls vary travelStep with the same binding, inputs and goals', () => {
  for (const kind of ['greeting', 'mixed']) {
    const [enabled, disabled] = ['available', 'unavailable'].map(state => incrementTwo.find(row => row.id === `web-${kind}-travel-${state}`));
    assert.deepEqual([enabled.travelStep, disabled.travelStep], [true, false]);
    assert.deepEqual([enabled.binding, disabled.binding], [true, true]);
    assert.equal(enabled.protocol, disabled.protocol);
    assert.deepEqual(enabled.upload, disabled.upload);
    assert.deepEqual(enabled.turns, disabled.turns);
    assert.ok(enabled.turns.every(item => item.expected.overhead.intentCalls === 0));
  }
});

test('00A scripted transport exercises the real streaming tool loop and rejects a spurious write', async t => {
  const base = 'https://echo-general-protocol.invalid/v1';
  const call = responder({ reply: { mode: 'model' } }, { pool: [{ id: 'protocol-fixture', base, model: 'scripted', protocol: 'chat' }] });
  let script = { tool: 'get_current_time' };
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, `${base}/chat/completions`);
    const body = JSON.parse(options.body);
    requests.push(body.messages.at(-1));
    return scriptedCompletion(body, script);
  });
  const opts = { webSearch: true, turn: { delta() {} } };
  assert.match(await call('现在北京时间几点？', [], undefined, opts), /^[0-9]{4}年.*[0-9]{2}:[0-9]{2}:[0-9]{2}/u);
  const [question, toolResult] = requests;
  assert.equal(question.role, 'user');
  assert.equal(toolResult.role, 'tool');
  assert.equal(JSON.parse(toolResult.content).data.timeZone, 'Asia/Shanghai');
  script = { tool: 'create_reminder' };
  assert.match(await call('给我一句读书会欢迎语。', [], undefined, opts), /工具调用未完成/u);
  assert.equal(requests.length, 3);
  script = { intent: message => ({ intent: 'prepare_travel', requestText: message }) };
  const wire = JSON.stringify({ prior: [], pending: [], current: '请帮我办理差旅报销。' });
  const decision = await call(wire, [], '意图分类', { purpose: 'web_intent', runTravelModelAttempt: send => send() });
  assert.deepEqual(JSON.parse(decision), { intent: 'prepare_travel', requestText: '请帮我办理差旅报销。' });
});

test('00A Responses passes actual multi-tool results to generation and plain audit', async t => {
  const base = 'https://echo-general-responses.invalid/v1';
  const call = responder({ reply: { mode: 'model' } }, { pool: [{ id: 'responses-fixture', base, model: 'scripted', protocol: 'responses' }] });
  const script = { tools: [['get_current_time', {}], ['calculate', { expression: '27*13' }]] };
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, `${base}/responses`);
    const request = JSON.parse(options.body);
    requests.push(request);
    return scriptedCompletion(request, script);
  });
  const question = '现在北京时间几点？另外用计算工具算 27×13。';
  const { modelSession, signal, budget } = createModelTurn();
  const shared = { modelSession, signal, generationBudget: budget };
  const localEvidence = [];
  const draft = await call(question, [], undefined, {
    ...shared, webSearch: true, turn: { delta() {} }, onLocalResult: (result, subjects, args) => localEvidence.push({ ...result, subjects, args }),
  });
  assert.match(draft, /^[0-9]{4}年.*[0-9]{2}:[0-9]{2}:[0-9]{2}；计算结果：351$/u);
  const independentReview = reviewSession({ platform: 'web', id: 'turn', sender: 'reader' }, 'thread', budget);
  const verdict = await reviewReply({ question, history: [], draft, rules: '', signal, independentReview, localEvidence,
    complete: (data, instructions, purpose) => call(data, [], instructions, { ...shared, purpose }) });
  const audit = JSON.parse(requests.at(-1).input.at(-1).content);
  assert.deepEqual(audit.receipts.map(item => item.tool), ['get_current_time', 'calculate']);
  assert.equal(verdict.text, draft);
  assert.deepEqual(requests.map(request => Boolean(request.stream)), [true, true, false]);
});

test('00A grounding audit approves the supplied policy excerpt and records a missing mixed-goal fact', async t => {
  const mixed = incrementTwo.find(row => row.id === 'web-mixed-travel-available');
  const quote = mixed.turns[0].script.knowledge.quote;
  const excerpt = { identity: 'uploaded', excerpt: quote };
  let script = mixed.turns[0].script;
  t.mock.method(globalThis, 'fetch', async (_url, options) => scriptedCompletion(JSON.parse(options.body), script));
  const run = responder({ reply: { mode: 'model' } }, { pool: [{ id: 'grounding-fixture',
    base: 'https://echo-general-grounding.invalid/v1', model: 'scripted', protocol: 'responses' }] });
  const complete = (data, instructions, purpose) => run(data, [], instructions, { purpose });
  const check = question => reviewSearchReply({ question, excerpts: [excerpt], complete,
    generate: evidence => complete(JSON.stringify({ question, evidence }), '撰写草稿', 'knowledge_answer'),
    grounding: { identity: item => item.identity, render: draft => draft },
  });
  assert.equal((await check(mixed.turns[0].question)).text, `${quote}[S1]`);
  script = mixed.turns[2].script;
  assert.deepEqual(await check(mixed.turns[2].question), { fallback: 'evidence' });
});
