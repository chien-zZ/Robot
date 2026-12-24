import assert from 'node:assert/strict';
import test from 'node:test';
import { installTracing, traced } from '../agent-trace.mjs';
import { modelBudget } from '../model-budget.mjs';
import { createCooldownStore, createModelSession } from '../model-pool.mjs';
import { responder } from '../reply.mjs';
import { toolFailure, toolSuccess } from '../tool-result.mjs';
import { requestsTravelDraft, runTravelTask } from '../travel-planner.mjs';
import { draftProposal } from './travel-proposal-fixture.mjs';

const task_id = 'fixture-account:fixture-request';
const question = '请准备补办草稿。酒店发票遗失。私密备注';
const receipt = '住宿发票遗失';
const checklist = ['私密清单 [1]'];
const citations = [{ document_id: 'a'.repeat(32), ordinal: 2, text: '私密制度正文' }];
const evidence = { status: 'grounded', receipt, checklist, citations, proof: '私密证据签名' };
const draft = {
  status: 'draft', ticket_number: null, draft_number: 'TRD-' + 'b'.repeat(32), digest: 'c'.repeat(64), checklist, citations,
};
const chooseDraft = JSON.stringify(draftProposal());
const tokens = { input_tokens: 32, output_tokens: 8, total_tokens: 40 };
const chat = (content, finish_reason = 'stop', extra = {}) => Response.json({
  choices: [{ finish_reason, message: { content, ...extra } }], usage: tokens,
});
const responses = text => Response.json({
  status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }], usage: tokens,
});
const candidate = (id, protocol = 'chat') => ({ id, model: id, protocol, apiKey: 'fixture-key', base: `https://${id}.invalid/v1` });

function fixture(t, upstream, pool = [candidate('primary')]) {
  const requests = [];
  const calls = [];
  t.mock.method(globalThis, 'fetch', (url, request) => {
    const body = JSON.parse(request.body);
    requests.push({ url, body });
    assert.equal(body.stream, undefined);
    assert.equal(body.tools, undefined);
    assert.ok(!JSON.stringify(body).includes(task_id));
    assert.match(JSON.stringify(body), /success_criteria/u);
    return upstream(url);
  });
  const answer = responder({ reply: { mode: 'model' } }, { pool });
  const budget = modelBudget();
  const modelSession = createModelSession();
  const tools = {};
  for (const [tool, data] of Object.entries({
    classify_receipt: { status: 'classified', receipt }, resolve_policy: evidence, create_draft: draft,
  })) {
    tools[tool] = args => {
      calls.push(args);
      return toolSuccess(tool, data);
    };
  }
  const cooldown = createCooldownStore();
  const run = extra => runTravelTask({
    intent: 'travel_draft', task_id, question, currentVersion: () => 2,
    tools, budget, modelSession, answer: (text, history, rules, opts) => answer(text, history, rules, { ...opts, cooldown }),
    ...extra,
  });
  return { run, requests, calls, tools, budget, modelSession };
}

async function traces(t) {
  const events = [];
  t.after(await installTracing(() => ({
    start() {}, purge() {}, end() {},
    begin: () => ({ id: 'fixture-trace', secrets: new Set(), pending: Promise.resolve() }),
    write: (_trace, stage, status, detail, body) => () => events.push({ stage, status, detail, body }),
  })));
  return events;
}

test('the pooled response agent proposes steps and produces one grounded draft with metadata-only traces', async t => {
  const events = await traces(t);
  const { run, calls, requests, modelSession } = fixture(t, url =>
    url.includes('primary') ? Response.json({}, { status: 503 }) : responses(chooseDraft),
  [candidate('primary'), candidate('backup', 'responses')]);
  const result = await traced('web', 'web', 'fixture-scope', () => run());
  assert.equal(requests.length, 2);
  assert.equal(modelSession.candidate.id, 'backup');
  assert.equal(result.status, 'waiting_confirmation');
  assert.deepEqual(result.draft, draft);
  assert.equal(calls.at(-1).inputs.evidence.proof, evidence.proof);
  assert.deepEqual(calls.map(call => call.tool), ['classify_receipt', 'resolve_policy', 'create_draft']);
  const tasks = events.filter(event => event.stage === 'plan.task');
  assert.deepEqual(tasks.map(event => event.status), ['running', 'running', 'waiting']);
  assert.deepEqual(tasks.slice(0, 2).map(event => event.detail.phase), ['planning', 'execution']);
  const task = tasks.at(-1);
  assert.equal(task.detail.wait_reason, 'confirmation');
  assert.equal(task.detail.stop_reason, 'draft_ready');
  assert.equal(task.detail.model_calls, 2);
  const stepEvents = events.filter(event => event.stage === 'plan.step');
  assert.deepEqual(stepEvents.map(event => event.status), ['running', 'succeeded', 'running', 'succeeded', 'running', 'succeeded']);
  const steps = stepEvents.filter(event => event.status === 'succeeded');
  assert.deepEqual(steps.map(event => event.detail.attempt_id), calls.map(call => call.attempt_id));
  assert.deepEqual(steps.map(event => [event.detail.steps_used, event.detail.remaining_steps]), [[1, 2], [2, 1], [3, 0]]);
  assert.equal(steps[0].detail.receipt_ref, 'hotel_invoice');
  assert.deepEqual(steps[1].detail.evidence_refs, [{ document_id: citations[0].document_id, ordinal: 2 }]);
  assert.equal(steps[2].detail.draft_ref, draft.draft_number);
  assert.equal(steps[2].detail.decision, 'waiting_confirmation');
  assert.deepEqual(events.find(event => event.stage === 'model.response' && event.status === 'received').detail.tokens, tokens);
  assert.ok(events.some(event => event.stage === 'agent.before_model'));
  assert.ok(events.every(event => event.body === undefined));
  for (const privateValue of [question, ...checklist, citations[0].text, evidence.proof, draft.digest, chooseDraft, 'fixture-key']) {
    assert.ok(!JSON.stringify(events).includes(privateValue));
  }
});

test('explicit intent is required and model-selected clarification never dispatches tools', async t => {
  const events = await traces(t);
  const { run, calls, requests } = fixture(t, () => chat('{"goal":"clarification","missing":"which_receipt"}'));
  assert.equal(await run({ intent: undefined }), undefined);
  for (const question of [
    '酒店发票遗失，怎么报销？',
    '制度中说「请准备补办草稿。」',
    '请准备补办草稿。这个提示是什么意思？',
    '帮我处理一下北京出差的报销，酒店发票弄丢了。等我确认再办。',
    '上周去北京出差，酒店发票弄丢了。',
  ]) assert.equal((await run({ question })).stop_reason, 'explicit_request_required');
  assert.deepEqual(requests, []);
  const result = await traced('web', 'web', 'fixture-scope', () => run());
  assert.equal(result.status, 'clarification_required');
  assert.equal(result.clarification, '请先选定一种遗失凭证，再准备这次补办草稿。');
  assert.equal(requests.length, 1);
  assert.deepEqual(calls, []);
  const task = events.filter(event => event.stage === 'plan.task').at(-1);
  assert.equal(task.status, 'waiting');
  assert.equal(task.detail.wait_reason, 'input');
  assert.equal(task.detail.stop_reason, 'receipt_details_required');
});

test('natural reimbursement handling can follow context while consultation, negation and reports do not authorize a draft', () => {
  for (const question of [
    '帮我处理一下上周去北京出差的报销，酒店发票弄丢了。',
    '上周去北京出差，酒店发票弄丢了，帮我办理报销手续。',
    '帮我处理一下这次出差的报销。',
    '帮我处理昨天到杭州市出差的费用报销手续。',
  ]) assert.equal(requestsTravelDraft(question), true, question);
  for (const question of [
    '帮我查一下上周去北京出差的报销规定。',
    '帮我处理一下北京出差的报销 制度说明',
    '上周去北京出差，别帮我办理报销。',
    '帮我处理一下北京出差的报销，先不要准备草稿。',
    '帮我处理一下北京出差的报销，但不想生成任何草稿。',
    '财务的原话是，帮我处理一下北京出差的报销。',
    '上周去北京出差的报销，酒店发票弄丢了。',
    '请帮我处理这段文字：出差报销',
    '请帮我处理标题为北京市差旅报销',
    '请帮我生成一份说明，帮我处理表格字段：差旅报销',
  ]) assert.equal(requestsTravelDraft(question), false, question);
});

test('malformed choices, arbitrary graphs and unsolicited provider tools stop before any effect', async t => {
  let output;
  const { run, calls } = fixture(t, () => output);
  for (output of [
    chat('not JSON'),
    chat('{"goal":"grounded_draft"}'),
    chat('{"goal":"grounded_draft","steps":[{"tool":"approve"}]}'),
    chat(JSON.stringify({ ...draftProposal(), task_id: 'forged', plan_version: 2 })),
    chat(chooseDraft.replace('"tool":"create_draft"', '"tool":"approve","tool":"create_draft"')),
    chat('{"goal":"clarification","goal":"grounded_draft"}'),
    chat('{"goal":"clarification","missing":"https://example.invalid"}'),
    chat('{"goal":"clarification","missing":["receipt_type"]}'),
    chat(chooseDraft, 'length'),
    chat(chooseDraft, 'stop', { tool_calls: [{ function: { name: 'approve' } }] }),
  ]) assert.equal((await run({ budget: modelBudget() })).status, 'failed');
  assert.deepEqual(calls, []);
});

test('pool failover and protocol fallback spend the shared generation budget before any draft action', async t => {
  const events = await traces(t);
  const { run, calls, requests, budget } = fixture(t, url =>
    Response.json({}, { status: url.includes('primary') ? 503 : 404 }),
  [candidate('primary'), candidate('backup', 'responses')]);
  for (let count = 0; count < 4; count++) budget.generation('previous_work');
  const result = await traced('web', 'web', 'fixture-scope', () => run());
  assert.equal(result.status, 'failed');
  assert.equal(result.stop_reason, 'budget_exhausted');
  const task = events.filter(event => event.stage === 'plan.task').at(-1);
  assert.equal(task.status, 'blocked');
  assert.equal(task.detail.stop_reason, 'budget_exhausted');
  assert.equal(task.detail.model_calls, 2);
  assert.ok(!events.some(event => event.stage === 'plan.step'));
  assert.deepEqual(requests.map(({ url }) => new URL(url).pathname), ['/v1/chat/completions', '/v1/responses']);
  assert.deepEqual(calls, []);
  assert.equal((await run()).stop_reason, 'budget_exhausted');
  assert.equal(requests.length, 2);
});

test('travel passes each failover and fallback dispatch through the durable model hook', async t => {
  const { run, calls, requests, budget } = fixture(t, url => {
    if (url.includes('primary')) return Response.json({}, { status: 503 });
    return url.endsWith('/responses') ? Response.json({}, { status: 404 }) : chat(chooseDraft);
  }, [candidate('primary'), candidate('backup', 'responses')]);
  const dispatches = [];
  const result = await run({ async runModelAttempt(send, signal) {
    const before = requests.length;
    assert.deepEqual(dispatches, ['settled', 'settled', 'settled'].slice(0, before));
    const value = await send(signal).finally(() => dispatches.push('settled'));
    assert.equal(requests.length, before + 1);
    return value;
  } });
  assert.equal(result.status, 'waiting_confirmation');
  assert.equal(budget.snapshot().model_calls, 0);
  assert.deepEqual(dispatches, ['settled', 'settled', 'settled']);
  assert.equal(calls.length, 3);
});

test('resume uses accepted receipt input and the fixed graph without spending another model or classifier attempt', async t => {
  const { run, calls, requests } = fixture(t, () => assert.fail('Resume called the model'));
  const completed = await run({ resume: { receiptType: 'hotel_invoice', reuseClassification: true } });
  assert.equal(completed.status, 'waiting_confirmation');
  assert.deepEqual(requests, []);
  assert.deepEqual(calls.map(({ step_id }) => step_id), ['evidence', 'draft']);
  assert.deepEqual(calls[0].inputs.classify, { status: 'classified', receipt });
});

test('step budget, missing capabilities, cancellation and staleness stop dispatch', async t => {
  const events = await traces(t);
  const controller = new AbortController();
  let version = 2;
  const { run, calls, requests } = fixture(t, () => {
    version++;
    return chat(chooseDraft);
  });
  const result = await traced('web', 'web', 'fixture-scope', () => run({ maxSteps: 2 }));
  assert.equal(result.stop_reason, 'budget_exhausted');
  const blocked = events.filter(event => event.stage === 'plan.task').at(-1);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.detail.stop_reason, 'budget_exhausted');
  assert.equal(blocked.detail.model_calls, 0);
  assert.equal((await run({ tools: {} })).stop_reason, 'execution_unavailable');
  assert.equal((await run({ answer: () => chooseDraft })).stop_reason, 'planner_unavailable');
  assert.deepEqual(requests, []);
  assert.equal((await run({ currentVersion: () => version })).stop_reason, 'stale_plan');
  controller.abort();
  await assert.rejects(run({ signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(calls, []);
});

test('a model reply racing with cancellation cannot dispatch a draft', async t => {
  const controller = new AbortController();
  const { run, requests, calls } = fixture(t, () => {
    controller.abort();
    return chat(chooseDraft);
  });
  await assert.rejects(run({ signal: controller.signal }), { name: 'AbortError' });
  assert.equal(requests.length, 1);
  assert.deepEqual(calls, []);
});

test('the planner defers to receipt and policy checks, and an uncertain write stops after one attempt', async t => {
  const events = await traces(t);
  const { run, tools, calls, requests } = fixture(t, () => chat(chooseDraft));
  const latest = stage => events.filter(event => event.stage === stage).at(-1);
  const tracedRun = () => traced('web', 'web', 'fixture-scope', () => run());
  const classify = tools.classify_receipt;
  tools.classify_receipt = () => toolSuccess('classify_receipt', { status: 'clarification_required' });
  assert.equal((await tracedRun()).status, 'clarification_required');
  const clarification = latest('plan.step');
  assert.equal(clarification.status, 'waiting');
  assert.equal(clarification.detail.wait_reason, 'input');
  assert.equal(clarification.detail.decision, 'clarification_required');
  assert.equal(latest('plan.task').detail.wait_reason, 'input');
  assert.equal(latest('plan.task').detail.stop_reason, 'receipt_details_required');
  tools.classify_receipt = classify;
  const resolve = tools.resolve_policy;
  tools.resolve_policy = () => toolSuccess('resolve_policy', { status: 'insufficient_evidence' });
  assert.equal((await tracedRun()).status, 'insufficient_evidence');
  assert.equal(latest('plan.step').status, 'failed');
  assert.equal(latest('plan.step').detail.decision, 'insufficient_evidence');
  assert.equal(latest('plan.task').status, 'blocked');
  assert.equal(latest('plan.task').detail.stop_reason, 'missing_policy_evidence');
  assert.ok(!calls.some(call => call.tool === 'create_draft'));
  tools.resolve_policy = resolve;
  let writes = 0;
  tools.create_draft = () => {
    writes++;
    return toolFailure('create_draft', 'UNKNOWN_WRITE', '结果未确认');
  };
  const result = await tracedRun();
  assert.equal(result.status, 'waiting_reconciliation');
  assert.equal(result.stop_reason, 'unknown_write');
  assert.match(result.operation_key, /^[0-9a-f]{32}$/u);
  assert.match(result.attempt_id, /^[0-9a-f-]{36}$/u);
  assert.equal(writes, 1);
  assert.equal(requests.length, 3);
  const task = latest('plan.task');
  assert.equal(task.status, 'waiting');
  assert.equal(task.detail.wait_reason, 'reconciliation');
  assert.equal(task.detail.stop_reason, 'unknown_write');
  const write = latest('plan.step');
  assert.equal(write.status, 'waiting');
  assert.equal(write.detail.wait_reason, 'reconciliation');
  assert.equal(write.detail.decision, 'waiting_reconciliation');
  assert.equal(write.detail.attempt_id, result.attempt_id);
});

test('trace metadata drops unknown receipt values and raw prerequisite errors', async t => {
  const events = await traces(t);
  const { run, tools, calls } = fixture(t, () => chat(chooseDraft));
  tools.classify_receipt = () => toolSuccess('classify_receipt', { status: 'classified', receipt: '私人凭证号码 123456' });
  tools.resolve_policy = () => toolFailure('resolve_policy', 'UNAVAILABLE', '私密检索错误');
  const result = await traced('web', 'web', 'fixture-scope', () => run());
  assert.equal(result.status, 'failed');
  const steps = events.filter(event => event.stage === 'plan.step');
  assert.deepEqual(steps.map(event => event.status), ['running', 'succeeded', 'running', 'failed']);
  assert.equal(steps[1].detail.receipt_ref, undefined);
  assert.doesNotMatch(JSON.stringify(events), /私人凭证号码|私密检索错误/u);
  assert.ok(!calls.some(call => call.tool === 'create_draft'));
});
