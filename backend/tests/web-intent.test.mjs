import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { modelBudget } from '../model-budget.mjs';
import { responder } from '../reply.mjs';
import { provisionTravelBinding } from '../travel-bindings.mjs';
import { readWebIntentContext } from '../web-intent-context.mjs';
import { decideWebIntent, mayClassifyTravelIntent, routeTravelIntent, travelAction, validateWebIntent } from '../web-intent.mjs';
import { requireTravelRequest } from '../web-travel.mjs';
import { applicationPool } from './application-postgres.mjs';

const followUp = '好的，帮我办理一下';
const prior = { ref: 1, requestId: 'previous-user-request', question: '酒店发票遗失怎么报销？' };
const context = { grant: { id: 'private-grant', workspace: 'travel-web' }, turns: [prior], pending: [] };
const prepare = (requestText = followUp, reference = 1) => ({ intent: 'prepare_travel', stance: 'explicit_handling', requestText, reference });
const classify = (candidate, state = context, text = followUp) => validateWebIntent(JSON.stringify(candidate), state, text);

test('semantic decisions support contextual handling and keep consultation, negation, and explicit review separate', () => {
  assert.deepEqual(classify(prepare()), { intent: 'prepare_travel', reference: prior });
  assert.deepEqual(classify(prepare('可否帮我办理这次出差报销？', null), context, '可否帮我办理这次出差报销？'),
    { intent: 'prepare_travel', reference: null });
  assert.deepEqual(classify({ intent: 'ordinary', stance: 'no_action' }, context, '今天过得怎么样'), { intent: 'ordinary' });
  assert.deepEqual(classify({ intent: 'knowledge', stance: 'consultation' }, { ...context, grant: null }, '可以按什么规定报销？'),
    { intent: 'knowledge' });
  assert.deepEqual(classify({ intent: 'clarify', reason: 'explicit_review_required' }, context, '确认后请直接审批'),
    { intent: 'clarify', reason: 'explicit_review_required' });
  const refusal = '先不要办理报销，我只想查一下规定。';
  assert.equal(classify(prepare(refusal), context, refusal).intent, 'clarify');
  assert.equal(classify(prepare('好的。'), context, '好的。').reason, 'ambiguous_intent');
  assert.equal(classify({ intent: 'knowledge', stance: 'consultation' }, context, refusal).intent, 'knowledge');
  assert.equal(classify(prepare(), { ...context, turns: [] }).reason, 'ambiguous_reference');
  const changedTopic = { ...context, turns: [prior, { ref: 2, requestId: 'later', question: '帮我看看明天的天气' }] };
  assert.equal(classify(prepare(), changedTopic).reason, 'ambiguous_reference');
  assert.throws(() => classify(prepare(), { ...context, grant: null }), { status: 403 });
});

test('untrusted output cannot supply authority, alter the user message, or select unsupported business actions', () => {
  for (const candidate of [
    { ...prepare(), accountId: 'fake' }, { ...prepare(), grant: true }, { ...prepare(), question: 'new facts' },
    { ...prepare(), stance: 'consultation' }, prepare('我来替用户授权。'), { intent: 'approve_draft' },
    { ...prepare(), reference: { taskId: 'other-task' } },
  ]) assert.equal(classify(candidate).intent, 'clarify');
  for (const raw of [null, '[]', '```json\n{}\n```', '{"intent":"ordinary","intent":"ordinary","stance":"no_action"}']) {
    assert.deepEqual(validateWebIntent(raw, context, followUp), { intent: 'clarify', reason: 'invalid_decision' });
  }
  const quoted = '报销，备注 "示例": 不含隐私';
  assert.equal(classify(prepare(quoted, null), context, quoted).intent, 'prepare_travel');
});

test('a receipt reply targets only the unique current-thread waiting checkpoint', () => {
  const reply = '遗失的是住宿发票';
  const decision = { intent: 'continue_travel', stance: 'receipt_answer', reference: 1, receiptType: 'hotel_invoice', requestText: reply };
  const target = { requestId: prior.requestId, checkpointVersion: 3 };
  const state = { ...context, pending: [target] };
  assert.deepEqual(classify(decision, state, reply), { intent: 'continue_travel', ...target, receiptType: 'hotel_invoice' });
  assert.deepEqual(classify(prepare(), state), { intent: 'clarify', reason: 'receipt_type' });
  for (const pending of [[], [{ ...target, requestId: 'older' }], [target, { ...target, requestId: 'another' }]]) {
    assert.equal(classify(decision, { ...state, pending }, reply).reason, 'ambiguous_reference');
  }
  assert.equal(classify({ ...decision, receiptType: 'passport' }, state, reply).reason, 'invalid_decision');
  assert.throws(() => classify(decision, { ...state, grant: null }, reply), { status: 403 });
});

test('the demo requires a positive travel action or a current travel case', () => {
  const pending = [{ requestId: prior.requestId, checkpointVersion: 3 }];
  for (const question of ['根据手册查出差错原因', '帮我把出差翻译为英文', '出差前帮我算一下19乘以17',
    '出差住宿报销标准是什么？', '出差住宿发票丢了怎么办？', '介绍差旅政策', '帮我查询出差前准备事项',
    '帮我处理这份出差和报销的说明', '请帮我办理办公用品报销，出差前提交']) {
    assert.equal(mayClassifyTravelIntent(question, { ...context, pending }), false, question);
  }
  for (const question of ['帮我办理一下', '登机牌', '酒店发票']) assert.equal(mayClassifyTravelIntent(question), false, question);
  for (const question of ['请帮我办理出差住宿发票遗失补办', '帮我办理北京差旅报销，票据弄丢了。', '请帮我补办遗失的登机牌']) {
    assert.equal(mayClassifyTravelIntent(question), true, question);
  }
  for (const question of [prior.question, '出差住宿发票丢了怎么办？', '出差时酒店发票丢了，按什么规定补办？',
    '我在杭州出差时弄丢了住宿发票。',
    '上周出差的票据弄丢了，按什么规定报销？']) {
    const state = { ...context, turns: [{ ...prior, question }] };
    assert.equal(mayClassifyTravelIntent(question, context), false, question);
    assert.equal(mayClassifyTravelIntent(followUp, state), true, question);
    assert.equal(mayClassifyTravelIntent('好的，帮我办理一下，登机牌也弄丢了。', state), true, question);
  }
  assert.equal(mayClassifyTravelIntent(followUp, { ...context, turns: [{ ...prior, question: '帮我把出差翻译为英文' }] }), false);
  assert.equal(mayClassifyTravelIntent('登机牌', { ...context, pending }), true);
  assert.equal(mayClassifyTravelIntent('登机牌', { ...context, pending: [...pending, { requestId: 'other' }] }), false);
});

test('a draft directive must name a complete travel target', () => {
  for (const question of [
    '请帮我处理上周去北京出差的报销',
    '请帮我办理北京差旅报销',
    '帮我办理这次出差的报销',
    '帮我办理出差住宿发票遗失补办',
    '帮我处理昨天到杭州市出差的费用报销手续',
    '请帮我补办上周赴上海出差的酒店发票',
    '请生成一份差旅补办草稿',
  ]) assert.equal(mayClassifyTravelIntent(question), true, question);

  const current = { ...context, pending: [{ requestId: prior.requestId, checkpointVersion: 3 }] };
  for (const question of [
    '请帮我处理这段文字：出差报销',
    '帮我处理一下表格里的字段名称：差旅报销',
    '请帮我处理标题为差旅报销',
    '请帮我处理标题为北京市差旅报销',
    '帮我处理一篇关于出差报销的文章',
    '请帮我处理这段话：酒店发票补办',
    '帮我补办字段：登机牌',
    '请帮我生成一份说明，帮我处理表格字段：差旅报销',
    '请帮我处理这段文字：上周去北京出差，帮我办理报销。',
  ]) {
    assert.equal(mayClassifyTravelIntent(question, current), false, question);
    assert.equal(mayClassifyTravelIntent(question), false, question);
  }
});

test('structured destinations work in both travel entry points without a city vocabulary', () => {
  for (const question of [
    ...['北京', '襄阳', '珠海', '北海', '南通', '温州', '汕头', '洛阳', '东京', '新加坡', '佛山', '霁云港新区', 'New Arcadia']
      .map(place => `请帮我处理上周去${place}出差的报销`),
    '帮我处理昨天到杭州市出差的费用报销手续。',
    '帮我处理本次前往云岑试验站出差的报销。',
    '上周赴霁云港新区出差，帮我办理报销手续。',
    '请帮我办理北京差旅报销',
    '请帮我办理云岑差旅报销',
  ]) {
    assert.equal(mayClassifyTravelIntent(question), true, question);
    assert.doesNotThrow(() => requireTravelRequest(question), question);
  }
  for (const question of [
    '请帮我处理标题为差旅报销',
    '请帮我处理标题为霁云港新区差旅报销',
    '请帮我处理上周去掉标题为差旅报销',
    '请帮我处理上周表格里的字段名称差旅报销',
    '帮我处理一份文字说明出差报销',
    '请帮我处理文字：上周去霁云港新区出差的报销',
  ]) {
    assert.equal(mayClassifyTravelIntent(question), false, question);
    assert.throws(() => requireTravelRequest(question), { status: 422 }, question);
  }
  assert.equal(mayClassifyTravelIntent('请帮我补办上周赴霁云港新区出差的酒店发票'), true);
  const state = { ...context, turns: [{ ...prior, question: '上周赴霁云港新区出差时酒店发票丢了怎么办？' }] };
  assert.equal(mayClassifyTravelIntent(state.turns[0].question), false);
  assert.equal(mayClassifyTravelIntent(followUp, state), true);
});

test('same-message travel details must identify the case for the requested handling', async () => {
  const empty = { ...context, turns: [] };
  for (const question of [
    '上周去北京出差，帮我办理报销手续。',
    '出差时酒店发票丢了，帮我办理报销。',
    '酒店发票遗失了，帮我办理一下',
    '帮我处理报销，酒店发票弄丢了。',
    '出差，帮我处理一下报销。',
  ]) {
    assert.equal(mayClassifyTravelIntent(question, empty), true, question);
    const decision = await routeTravelIntent(travelAction(question), {
      question,
      context: empty,
      answer: (_wire, _history, _rules, options) => options.runTravelModelAttempt(() => JSON.stringify(prepare(question, null))),
      runModelAttempt: dispatch => dispatch(),
    });
    assert.deepEqual(decision, { intent: 'prepare_travel', reference: null });
  }
  for (const question of [
    '请帮我处理报销，明天要出差',
    '出差，帮我处理一下。',
    '明天去北京出差，帮我办理报销手续。',
    '上周去北京出差，帮我办理办公用品报销。',
    '酒店发票遗失了，帮我办理请假。',
    '酒店发票遗失了，帮我续办上一单。',
    '酒店发票遗失了，帮我办理报销需要什么材料？',
    '酒店发票遗失了，查一下展会日期，帮我办理报销。',
  ]) {
    assert.equal(mayClassifyTravelIntent(question, empty), false, question);
    assert.deepEqual(await routeTravelIntent(travelAction(question), {
      question, context: empty, answer: assert.fail, runModelAttempt: assert.fail,
    }), { intent: 'ordinary' });
  }
});

test('demo replies cannot change the action or use a different receipt type', async () => {
  const send = (question, state, decision) => routeTravelIntent(travelAction(question), {
    question, context: state,
    answer: (_wire, _history, _rules, options) => options.runTravelModelAttempt(() => JSON.stringify(decision)),
    runModelAttempt: dispatch => dispatch(),
  });
  assert.deepEqual(await send(followUp, context, prepare(followUp, null)), { intent: 'clarify', reason: 'ambiguous_reference' });
  const explicit = '帮我办理这次出差的报销。';
  assert.deepEqual(await send(explicit, context, prepare(explicit)), { intent: 'prepare_travel', reference: prior });
  const question = '是登机牌。';
  const state = { ...context, pending: [{ requestId: prior.requestId, checkpointVersion: 3 }] };
  assert.deepEqual(await send(question, state, prepare(question, null)), { intent: 'clarify', reason: 'ambiguous_reference' });
  const receipt = { intent: 'continue_travel', stance: 'receipt_answer', requestText: question, reference: 1 };
  assert.deepEqual(await send(question, state, { ...receipt, receiptType: 'hotel_invoice' }), { intent: 'clarify', reason: 'receipt_type' });
  assert.equal((await send(question, state, { ...receipt, receiptType: 'boarding_pass' })).intent, 'continue_travel');
});

test('the structured Agent transport accounts for every failover attempt and exposes only local references', async t => {
  const upstream = [];
  t.mock.method(globalThis, 'fetch', (url, request) => {
    assert.match(url, /^https:\/\/(primary|backup)\.invalid\//u);
    upstream.push(url);
    const wire = JSON.parse(request.body);
    assert.equal(wire.tools, undefined);
    assert.equal(wire.stream, undefined);
    assert.doesNotMatch(request.body, /private-grant|previous-user-request|checkpointVersion/u);
    const messages = wire.messages ?? wire.input;
    assert.deepEqual(JSON.parse(messages.at(-1).content), { prior: [{ ref: 1, question: prior.question }], pending: [], current: followUp });
    if (url.includes('primary')) return Response.json({}, { status: 503 });
    if (url.endsWith('/responses')) return Response.json({}, { status: 404 });
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(prepare()) } }] });
  });
  const answer = responder({ reply: { mode: 'model' } }, { pool: ['primary', 'backup'].map((id, index) => ({
    id, model: id, apiKey: 'fixture', base: `https://${id}.invalid/v1`, protocol: index ? 'responses' : 'chat',
  })) });
  const budget = modelBudget();
  assert.deepEqual(await decideWebIntent({ context, question: followUp, answer,
    runModelAttempt(send, signal) {
      budget.generation('web_intent');
      return send(signal);
    },
  }), { intent: 'prepare_travel', reference: prior });
  assert.equal(upstream.length, 3);
  assert.deepEqual(budget.snapshot(), { model_calls: 3, model_limit: 6 });
  await assert.rejects(decideWebIntent({ context, question: followUp, answer }), { status: 503 });
  await assert.rejects(decideWebIntent({ context, question: followUp, answer: async () => JSON.stringify(prepare()),
    runModelAttempt: assert.fail,
  }), { status: 503 });
});

test('intent context reads prior same-account, same-thread durable turns and current grants only', async t => {
  const pool = await applicationPool(t);
  const [employee, approver, other, threadId, separateThread, foreignThread, requestId] = Array.from({ length: 7 }, () => randomUUID());
  await pool.query(`INSERT INTO console_accounts(id,email,password_hash)
    VALUES ($1,'employee@example.test','unused'),($2,'approver@example.test','unused'),($3,'other@example.test','unused')`,
  [employee, approver, other]);
  await pool.query(`INSERT INTO web_threads(account_id,id) VALUES ($1,$2),($3,$2),($1,$4),($3,$5)`,
    [employee, threadId, other, separateThread, foreignThread]);
  await provisionTravelBinding(pool, 'grant', employee, approver);
  const input = { accountId: employee, credentialVersion: 0, threadId, requestId };
  const add = async (account, thread, question, { id = randomUUID(), mode = 'travel_draft', state = 'completed' } = {}) => {
    await pool.query(`INSERT INTO web_requests(account_id,id,thread_id,question,mode,status,created_at,updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,'now','now')`, [account, id, thread, question, mode, state]);
    return id;
  };
  await add(other, threadId, 'other account, same thread UUID');
  await add(employee, separateThread, 'other owned thread');
  const waiting = await add(employee, threadId, '帮我办理这次报销，票据找不到了。');
  await add(employee, threadId, 'cancelled input', { state: 'cancelled' });
  await add(employee, threadId, followUp, { id: requestId, state: 'running' });
  await add(employee, threadId, 'a newer durable turn');
  await pool.query(`INSERT INTO travel_tasks(id,account_id,request_id,workspace,grant_id,plan_version,checkpoint_version,
      status,proposal_attempt_id,budget,budget_model_limit,budget_tool_limit,budget_active_limit_ms)
    SELECT $1,employee_id,$2,workspace,grant_id,1,3,'waiting_input',gen_random_uuid(),'{}',6,3,150000
    FROM console_travel_bindings WHERE employee_id=$3`, [`${employee}:${waiting}`, waiting, employee]);
  const loaded = await readWebIntentContext(pool, input);
  assert.deepEqual(loaded.turns, [{ ref: 1, requestId: waiting, question: '帮我办理这次报销，票据找不到了。', mode: 'travel_draft' }]);
  assert.deepEqual(loaded.pending, [{ requestId: waiting, checkpointVersion: 3 }]);
  await assert.rejects(readWebIntentContext(pool, { ...input, threadId: foreignThread }), { status: 404 });
  await assert.rejects(readWebIntentContext(pool, { ...input, credentialVersion: 1 }), { status: 401 });
  assert.deepEqual((await readWebIntentContext(pool, { ...input, threadId: null })).turns, []);
  await provisionTravelBinding(pool, 'revoke', employee);
  await provisionTravelBinding(pool, 'grant', employee, approver);
  const rebound = await readWebIntentContext(pool, input);
  assert.notEqual(rebound.grant.id, loaded.grant.id);
  assert.deepEqual(rebound.pending, []);
  assert.deepEqual(rebound.turns, loaded.turns);
});

