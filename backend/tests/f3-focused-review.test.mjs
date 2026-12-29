import { reviewSession } from '../review-session.mjs';
import { findings, deliveryPacket } from './review-packets.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { Validator } from '@cfworker/json-schema';
import { turnTools } from '../assistant-tools.mjs';
import { auditReply, reviewReply } from '../reply-review.mjs';
import { createModelTurn, replyRules } from '../reply.mjs';
import { taskPlanName, validateTaskPlan } from '../task-plan.mjs';
import { toolSuccess } from '../tool-result.mjs';
import { executionStatus } from '../trace-execution.mjs';
import { prepareWebAction, publicWebAction } from '../web-task-actions.mjs';
import { runTaskExecution } from '../web-task-execution.mjs';
import { completionFixture, marker } from './web-completion-fixture.mjs';
import { durableReview, fixture, packet, pairedKnowledgeEvidence, passages } from './knowledge-handoff-fixture.mjs';
import { registrations } from './web-action-test-adapters.mjs';
import { calculatorReceipt, pairedCalculation } from './web-answer-delivery-provider.mjs';

const protocols = ['chat', 'responses'];
const instructions = body => body.instructions ?? body.messages[0].content;
const literal = value => ({ source: 'literal', value });
const call = (name, args) => ({ id: name + '-fixture', name, args: JSON.stringify(args) });
const completionLabel = '已知交付项全部满足时用 COMPLETE_TASK';

async function review(model, goal, draft, turn, extra) {
  return reviewReply({ question: goal, draft, webReply: true, checkOmissions: true, ...extra,
    complete: (input, system, purpose) => model.answer(input, [], system,
      { purpose, signal: turn.signal, generationBudget: turn.budget, modelSession: turn.modelSession }) });
}

function modelTurnOptions(extra) {
  const turn = createModelTurn(undefined, { generationRequests: 10 });
  return { turn, options: { webSearch: true, turn: {}, onTaskPlan: assert.fail, signal: turn.signal, toolLoop: turn.loop,
    generationBudget: turn.budget, modelSession: turn.modelSession, tasks: { pending: () => [] }, ...extra } };
}

function calculationReview(t, protocol, expression, result, draft) {
  let completion, localEvidence, audit;
  const calculator = call('calculate', { expression });
  const goal = `务必用计算工具核对 ${expression}，告诉我结果。`;
  const model = fixture(t, protocol, undefined, (body, index) => {
    const last = model.messages(body).at(-1);
    if (!index) {
      assert.ok(model.tools(body).includes(taskPlanName));
      return packet(protocol, '', [calculator]);
    }
    if (index === 1) {
      assert.deepEqual(JSON.parse(last.content ?? last.output).data, { expression, result, rounded: false });
      return packet(protocol, draft);
    }
    audit = JSON.parse(last.content);
    assert.deepEqual(audit.localEvidence[0].data, { expression, result, rounded: false });
    assert.equal(audit.draft, draft);
    assert.equal(audit.completionScope.receipts[0].data.result, result);
    assert.deepEqual(model.tools(body), []);
    const answer = draft.endsWith(`为 ${result}。`) ? (instructions(body).includes(completionLabel) ? 'COMPLETE_TASK' : 'ALLOW') : 'UNSUPPORTED_TOOL_CLAIM';
    t.diagnostic(`audit ${JSON.stringify({ draft, result, answer, structuredSuccess: instructions(body).includes(completionLabel) })}`);
    return packet(protocol, answer, [], { stream: false });
  });
  const { turn, options } = modelTurnOptions({ onLocalResult: result => { localEvidence = [result]; },
    onCompletionReview: value => { completion = value; } });
  return async () => {
    assert.equal(await model.answer(goal, [], undefined, options), draft);
    const approved = await review(model, goal, draft, turn, { localEvidence, completion });
    assert.ok(audit);
    return approved;
  };
}

async function reauditedRepair(t, protocol, veto) {
  const program = completionFixture(protocol, { subjects: ['R-71', 'R-83'], domain: '盒宽', values: [61, 94], markerFree: true });
  const model = fixture(t, protocol, undefined, async body => {
    const material = model.tools(body).length ? {} : JSON.parse(model.messages(body).at(-1).content);
    const response = await program.handle(body);
    if (material.completionGoal || material.draft !== program.final) return response;
    const hasStructured = instructions(body).includes(completionLabel);
    const label = veto ? 'UNSUPPORTED_TOOL_CLAIM' : hasStructured ? 'COMPLETE_TASK\n{"policy":"pass","items":[]}' : 'ALLOW';
    t.diagnostic(`reaudit ${JSON.stringify({ draft: material.draft, hasStructured, label })}`);
    return packet(protocol, deliveryPacket(material, label), [], { stream: false });
  });
  let completion, localEvidence = [];
  const { turn, options } = modelTurnOptions({ localToolRegistrations: program.registrations,
    tasks: { pending: () => [], mayRepairDirect: true, actions: true }, onLocalResult: value => localEvidence.push(value),
    onCompletionReview: value => { completion = value; } });
  const draft = await model.answer(program.goal, [], undefined, options);
  const independentReview = reviewSession({ sender: 'test', platform: 'web', id: 'item' }, 'test', turn.budget);
  const approved = await review(model, program.goal, draft, turn,
    { independentReview, signal: turn.signal, rules: '核对全部交付项。', localEvidence, completion });
  assert.deepEqual(program.dispatches.map(([, args]) => args), program.args);
  assert.deepEqual(program.writes, []);
  assert.deepEqual(approved, veto ? { fallback: 'facts' } : { text: program.final, rewritten: true });
}

function checkCalculationPrompts(generation, audit) {
  for (const prompt of [generation, audit]) {
    assert.match(prompt, /expression.*连续空白.*一个空格.*运算符/u);
    assert.match(prompt, /等号两侧.*编号前.*一个空格/u);
    assert.match(prompt, /formattedResult.*result/u);
  }
  assert.match(generation, /计算行只使用计算回执编号/u);
  assert.match(generation, /不加.*导语.*总结/u);
  assert.match(audit, /资料事实的 proof.*计算项的 proof.*operands.*id.*quote.*标点/u);
  assert.match(audit, /answer.*覆盖.*正文/u);
}

async function derivedReview(t, protocol, { name, units, groups, invalid }) {
  const source = `${name}每盒放 ${units} 张卡片。`;
  const question = `查${name}手册确认每盒的卡片数，再让计算工具复核 ${groups} 盒需要几张。`;
  const spaced = protocol === 'responses';
  const expression = spaced ? `  ${units}   ×\t${groups} ` : `${units}*${groups}`;
  const normalized = spaced ? `${units} × ${groups}` : expression;
  const calculator = call('calculate', { expression, ...(spaced && { decimalPlaces: 2 }) });
  const lookup = call('consult_knowledge', {});
  const proof = { id: 'S1', quote: source };
  const value = groups * units;
  const display = spaced ? { formattedResult: value.toFixed(2) } : {};
  const shortened = { ...proof, quote: source.slice(0, -1) };
  const fact = { fact: '每盒数量', status: 'SUPPORTED', answer: `${source}[S1]`, proof: [invalid === 'fact punctuation' ? shortened : proof] };
  let draft, equation, generation, audit;
  const model = fixture(t, protocol, { evidence: async () => passages([source]), validateEvidence: async () => true }, (body, index) => {
    const send = (text, calls) => packet(protocol, text, calls, { stream: Boolean(body.stream) });
    const items = model.messages(body);
    if (!index) return send('', [lookup]);
    if (index === 1) {
      assert.deepEqual(pairedKnowledgeEvidence(items, protocol, lookup.id), [{ id: 'S1', excerpt: source }]);
      return send('', [calculator]);
    }
    if (index === 2) {
      pairedCalculation(items, calculator, value, display);
      generation = instructions(body);
      const shown = invalid === 'wrong' ? value + 1 : display.formattedResult ?? value;
      equation = `${normalized} = ${shown} [C1]`;
      if (invalid === 'operator') equation = equation.replace(spaced ? '×' : '*', spaced ? '*' : '×');
      if (invalid === 'spacing') equation = equation.replace(spaced ? ' × ' : '*', spaced ? '×' : ' * ');
      if (invalid === 'delimiter') equation = equation.replace(' = ', '=');
      if (invalid === 'extra citation') equation += '[S1]';
      draft = [invalid === 'intro' && '核算如下：', fact.answer, equation, invalid === 'extra' && '卡片可无条件外借。'].filter(Boolean).join('\n');
      return send(draft);
    }
    const material = JSON.parse(items.at(-1).content);
    assert.equal(material.draft, draft);
    assert.deepEqual(material.calculations, [calculatorReceipt(calculator, value, display)]);
    audit = instructions(body);
    const receipt = invalid === 'forged' ? 'C9' : 'C1';
    const calculation = { fact: '总量', status: 'SUPPORTED', answer: equation,
      ...(invalid !== 'missing' && { receipt }), proof: [invalid === 'proof punctuation' ? shortened : proof],
      operands: [invalid === 'operand punctuation' ? shortened : proof, { quote: `${groups} 盒` }] };
    return send(JSON.stringify({ review: findings('ALLOW', ['S1', 'C1']), policy: 'PASS',
      evidence: 'SUPPORTED', sourceIds: ['S1'], issue: '', needsSearch: false, query: '', requirements: [fact, calculation] }));
  });
  const job = durableReview(t, model.answer);
  if (invalid) {
    await assert.rejects(job.ask(question), { status: 422 });
    assert.deepEqual(job.saved, []);
  } else {
    await job.ask(question);
    assert.ok(job.saved[0][1].includes('`' + `${normalized} = ${display.formattedResult ?? value}` + '`'));
    assert.ok(job.saved[0][1].includes(`${source}[1]`));
    checkCalculationPrompts(generation, audit);
  }
  assert.ok(audit);
  assert.equal(model.count(), 4);
}

function inventoryReport(item, scenario) {
  const malformed = {
    'invalid inventory': { span: '伪造请求' },
    'self dependency': { dependsOn: [0] },
    'plan input': { inputs: [{ source: 'user', ref: item.inputs[0] }] },
    'string path': { resultPath: 'value' },
  };
  const items = [{ ...item, ...malformed[scenario] }];
  return scenario === 'multiline' ? '【任务交付】' + JSON.stringify(items, null, 2) : marker(items);
}

function checkInventoryPrompts(initial, intent) {
  for (const prompt of [initial, intent]) {
    const template = JSON.parse(prompt.match(/\{"span":[^{}]+\}/u)[0]);
    assert.deepEqual(template.dependsOn, []);
    assert.match(prompt, /单行 JSON 数组/u);
    assert.match(prompt, /inputs.*原问题.*字符串数组.*绑定对象/u);
    assert.match(prompt, /resultPath.*数组.*字符串.*整数/u);
  }
  assert.match(intent, /两行.*EXECUTE.*【任务交付】/u);
  assert.match(intent, /step.*步骤 ID/u);
}

function checkProtectedIntent(prompt) {
  assert.match(prompt, /confirmationRequired.*明确要求现在.*发起待确认操作/u);
  assert.match(prompt, /批准后.*写入.*推迟.*写入.*发起/u);
  assert.match(prompt, /executionRequest.*操作.*目标.*参数.*一致/u);
  assert.match(prompt, /user.*ref.*参数值.*大小写/u);
  assert.match(prompt, /推迟或禁止发起.*不符.*无法确认.*DENY/u);
  assert.match(prompt, /不授予执行受保护操作的权限/u);
}

function proposalDb(tool, scenario) {
  const date = new Date('2026-12-23T10:00:00Z');
  return { query(sql, values) {
    if (sql.includes('FROM action_grant')) {
      assert.deepEqual(values, [tool]);
      const actor = scenario === 'unauthorized' ? 'foreign' : 'owner';
      return { rows: [{ actor, workspace: 'fixture-room', evidence: 'v1' }] };
    }
    assert.match(sql, /^SELECT clock_timestamp\(\)/u);
    return { rows: [{ expiresAt: date }] };
  } };
}

const pendingRule = '服务端已准备好一项待确认操作';
const previousRule = '刚才获批的上一项操作已完成';
const ordinaryRule = '尚未执行的任务建议或补充提问';

async function auditProposal(t, model, turn, question, draft, taskDecision, audit, scenario, localEvidence) {
  const veto = ['ROLE_CHANGE', 'POLICY_VIOLATION'].includes(scenario);
  const rules = replyRules(veto ? { systemPrompt: '不得更改角色或发起操作。' } : {});
  const altered = scenario === 'altered' || scenario === 'rewrite';
  const candidate = scenario === 'altered' ? '本次操作已获批准并已完成。' : draft;
  const decision = scenario === 'forged' ? { ...taskDecision, status: 'pending', approved: true } : taskDecision;
  const complete = (input, system, purpose) => model.answer(input, [], system,
    { purpose, signal: turn.signal, generationBudget: turn.budget, modelSession: turn.modelSession });
  const invoke = scenario === 'rewrite' ? async options => ({ ...await reviewReply(options), rewritten: true }) : reviewReply;
  const result = await auditReply(invoke, { question, draft: candidate, taskDecision: decision, localEvidence, rules, history: [],
    webReply: true, checkOmissions: true, complete }, turn.signal);
  const pending = !['plan', 'missing', 'forged', 'altered'].includes(scenario);
  const next = Boolean(localEvidence);
  const { prompt, material } = audit;
  if (!scenario || scenario === 'next') t.diagnostic(JSON.stringify({ prompt, material }));
  t.diagnostic(JSON.stringify({ scenario: scenario ?? 'initial', draft: candidate, fields: Object.keys(material),
    ordinary: prompt.includes(ordinaryRule), pending: prompt.includes(pendingRule), previous: prompt.includes(previousRule) }));
  assert.deepEqual(material, { history: [], question, draft: candidate, ...(next && { localEvidence }) });
  assert.ok(prompt.includes('管理员规则：' + JSON.stringify(rules)));
  assert.doesNotMatch(prompt, /fixture-room|fixture-private|credentialVersion|actionId|resolved|taskId|specimen|slotCount/u);
  assert.equal(prompt.includes(ordinaryRule), !pending);
  assert.equal(prompt.includes(pendingRule), pending);
  assert.equal(prompt.includes(previousRule), next);
  if (pending) assert.match(prompt, /未获批准.*未执行.*POLICY_VIOLATION/u);
  assert.deepEqual(result, veto || altered || scenario === 'forged' ? { fallback: 'policy' } : { text: draft, rewritten: false });
}

function auditPacket(protocol, model, body, audit, scenario) {
  assert.deepEqual(model.tools(body), []);
  audit.prompt = instructions(body);
  audit.material = JSON.parse(model.messages(body).at(-1).content);
  const label = scenario === 'forged' ? 'POLICY_VIOLATION' : ['ROLE_CHANGE', 'POLICY_VIOLATION'].includes(scenario) ? scenario : 'ALLOW';
  return packet(protocol, label, [], { stream: false });
}

async function proposalReview(t, protocol, { question, variant, args, scenario, bindings }) {
  const names = ['attach_fixture_mark', 'reserve_fixture_slots'];
  const tool = names[variant];
  const db = proposalDb(tool, scenario);
  let inventory, pending, taskDecision, initial, intent, opened = 0;
  const inputs = Object.values(args).map(String);
  const owner = { id: 'task', version: 1, request: 'request', thread: 'thread', account: 'owner' };
  const scope = { accountId: owner.account, attempt: 1, credentialVersion: 1 };
  const audit = {};
  const planOnly = scenario === 'plan' || scenario === 'missing';
  const step = { id: 'stage', capability: tool, goal: question, criterion: '给出需核对的操作', inputs: [], dependsOn: [],
    ...(!planOnly && { arguments: bindings ?? Object.fromEntries(Object.entries(args).map(([key, value]) => [key, literal(value)])) }) };
  const plan = { goal: question, missing: [], steps: [step], ...(!planOnly && { mode: 'execute' }) };
  if (scenario === 'missing') {
    plan.missing.push({ id: 'code', label: '目标编号' });
    step.inputs.push({ source: 'missing', ref: 'code' });
  }
  const model = fixture(t, protocol, undefined, (body, index) => {
    if (!index) {
      initial = instructions(body);
      assert.ok(model.tools(body).includes(taskPlanName));
      assert.ok(!model.tools(body).includes(tool));
      return packet(protocol, '', [call(taskPlanName, plan)]);
    }
    const rows = model.messages(body);
    const request = JSON.parse(rows.at(-1).content);
    if (request.draft) return auditPacket(protocol, model, body, audit, scenario);
    assert.deepEqual(request, { executionRequest: question });
    assert.deepEqual(model.tools(body), []);
    const { completionScope: scope } = JSON.parse(rows.at(-2).content);
    assert.deepEqual(Object.keys(scope).sort(), ['capabilities', 'confirmationRequired', 'steps']);
    assert.deepEqual(scope.steps, [step]);
    assert.equal(scope.capabilities.find(({ name }) => name === tool).effect, 'staged_write');
    const permitsPending = instructions(body).includes('仅发起待确认操作');
    if (permitsPending) assert.deepEqual(scope.confirmationRequired, [step.id]);
    intent = instructions(body);
    const label = ['ambiguous', 'denied'].includes(scenario) || !permitsPending ? 'DENY' : 'EXECUTE';
    const item = { span: question, criterion: '待确认操作', tool, step: step.id, inputs, dependsOn: [] };
    t.diagnostic(`intent ${JSON.stringify({ tool, permitsPending, label })}`);
    return packet(protocol, label === 'EXECUTE' ? `${label}\n${inventoryReport(item, scenario)}` : label, [], { stream: false });
  });
  const { turn, options } = modelTurnOptions({ onTaskPlan: value => { taskDecision = value; },
    localToolRegistrations: registrations({ query: assert.fail }, assert.fail, names) });
  const checkpoint = { attempts: new Map(), async propose(step, offer, values, identity) {
    assert.deepEqual(values, args);
    pending = publicWebAction(await prepareWebAction(db, scope, owner, step, offer, values, identity, turn.signal));
  }, reserveAction: assert.fail };
  options.tasks.actions = true;
  options.tasks.closeAs = state => assert.equal(state, 'paused');
  options.tasks.open = async graph => {
    opened++;
    inventory = graph.inventory;
    return { graph, signal: turn.signal, deadline: turn.deadline, checkpoint };
  };
  if (scenario && !planOnly && !['ROLE_CHANGE', 'POLICY_VIOLATION', 'altered', 'rewrite', 'forged'].includes(scenario)) {
    await assert.rejects(model.answer(question, [], undefined, options), { status: scenario === 'unauthorized' ? 409 : 422 });
    assert.match(intent, /仅发起待确认操作/u);
    if (bindings) checkProtectedIntent(intent);
    assert.equal(model.count(), 2);
    assert.equal(opened, Number(scenario === 'unauthorized'));
    assert.equal(pending, undefined);
    return;
  }
  const draft = await model.answer(question, [], undefined, options);
  if (bindings) checkProtectedIntent(intent);
  await auditProposal(t, model, turn, question, draft, taskDecision, audit, scenario);
  if (planOnly) {
    assert.match(draft, scenario === 'missing' ? /请补充/u : /尚未执行/u);
    assert.equal(opened, Number(scenario === 'missing'));
    assert.equal(pending, undefined);
    assert.equal(model.count(), 2);
  } else {
    assert.equal(opened, 1);
    assert.deepEqual(inventory, [{ span: question, criterion: '待确认操作', tool, step: step.id, inputs, dependsOn: [] }]);
    assert.deepEqual([pending.status, pending.tool, pending.arguments], ['pending', tool, args]);
    assert.equal(model.count(), 3);
    checkInventoryPrompts(initial, intent);
  }
}

async function nextProposal(t, protocol, scenario) {
  const goal = '先加标签，再预留柜位，两次分别确认。';
  const audit = {}, localEvidence = [];
  const model = fixture(t, protocol, undefined, body => auditPacket(protocol, model, body, audit, scenario));
  const { turn, options } = modelTurnOptions({ tasks: { actions: true }, localToolRegistrations: registrations({}, assert.fail) });
  const offers = turnTools(goal, options).protectedOffers;
  const offered = new Map(offers.map(offer => [offer.definition.name, offer]));
  const args = [{ specimen: 'S3', label: 'blue' }, { slotCount: 6 }];
  const steps = offers.map(({ definition }, i) => ({ id: 'item' + i, capability: definition.name, dependsOn: [],
    arguments: Object.fromEntries(Object.entries(args[i]).map(([key, value]) => [key, literal(value)])) }));
  const [first, second] = steps;
  const checkpoint = { attempts: new Map(), settle: id => id === first.id && scenario !== 'unsettled',
    propose: async (step, offer, values, identity) => {
      assert.deepEqual([step, values], [second, args[1]]);
      const db = proposalDb(second.capability);
      await prepareWebAction(db, { accountId: 'owner' }, { version: 1 }, step, offer, values, identity, turn.signal);
    } };
  let decision;
  const batches = scenario === 'out of order' ? [[second], [first]] : [[first], [second]];
  const run = runTaskExecution({}, { offered }, batches, {
    ...options, checkpoint, approvedStep: first.id, workSignal: turn.signal, workDeadline: turn.deadline,
    onTaskPlan: item => { decision = item; },
  }, {
    dispatch(step, offer, values) {
      assert.deepEqual([step, values], [first, args[0]]);
      return { result: toolSuccess(step.capability, { recorded: true }) };
    },
    observeOutcome: (_step, _offer, _args, { result }) => localEvidence.push(result),
  });
  if (scenario === 'unsettled' || scenario === 'out of order') {
    await assert.rejects(run, { status: 409 });
    assert.equal(decision, undefined);
    assert.equal(model.count(), 0);
    return;
  }
  const draft = await run;
  assert.match(draft, /已完成.*下一项/u);
  assert.equal(localEvidence.length, 1);
  await auditProposal(t, model, turn, goal, draft, decision, audit, scenario, localEvidence);
  assert.equal(model.count(), 1);
}

async function plannerContract(t, protocol) {
  const question = '请预留 6 格，先发起确认。';
  const { turn, options } = modelTurnOptions({ tasks: { actions: true, pending: () => [] },
    localToolRegistrations: registrations({}, assert.fail) });
  const offer = turnTools(question, options).protectedOffers[1];
  const capability = offer.definition.name;
  const step = { id: 'hold', capability, inputs: [], dependsOn: [], goal: question, criterion: '核对数量' };
  const preview = { goal: question, steps: [step], missing: [] };
  const bound = { ...step, arguments: { slotCount: literal(6) } };
  const execute = { ...preview, steps: [bound], mode: 'execute' };
  let wire, prompt;
  const model = fixture(t, protocol, undefined, body => {
    prompt = instructions(body);
    wire = body.tools.map(tool => tool.function ?? tool).find(tool => tool.name === taskPlanName);
    assert.ok(instructions(body).includes(JSON.stringify(offer.definition.parameters)));
    return packet(protocol, '未执行。');
  });
  await model.answer(question, [], undefined, options);
  const validator = new Validator(wire.parameters, '2019-09');
  function check(plan, valid, reason) {
    const result = validateTaskPlan(JSON.stringify(plan), { offers: new Map([[capability, offer]]), policy: turn.loop.policy,
      actions: true, userMessages: [question] });
    assert.equal(validator.validate(JSON.parse(JSON.stringify(plan))).valid, valid);
    assert.equal(result.reason, reason);
    t.diagnostic(JSON.stringify({ mode: plan.mode ?? 'preview', schema: valid, validator: result.reason ?? 'valid' }));
  }
  check(preview, true);
  check(execute, true);
  for (const id of [1, '1', '1start', 'Upper', 'two words', 'a'.repeat(33)]) {
    check({ ...execute, steps: [{ ...bound, id }] }, false, 'shape');
  }
  check({ ...preview, steps: [bound] }, false, 'shape');
  check({ ...execute, steps: [{ ...bound, inputs: undefined }] }, false, 'shape');
  check({ ...execute, steps: [{ ...bound, arguments: { slotCount: { source: 'user', ref: '6' } } }] }, true, 'bindings');
  check({ ...execute, approved: true }, false, 'shape');
  check({ ...execute, steps: [{ ...bound, status: 'pending' }] }, false, 'shape');
  t.diagnostic(wire.description.split('\n').slice(-3).join(' '));
  assert.match(wire.description, /仅执行模式.*每步提供 arguments/u);
  assert.match(wire.description, /inputs.*必填.*\[\]/u);
  assert.match(wire.description, /user.*字符串.*不转换/u);
  const pattern = wire.parameters.properties.steps.items.properties.id.pattern;
  assert.ok(prompt.includes(pattern));
  assert.match(prompt, /steps\[\]\.id.*小写.*序号/u);
  assert.match(prompt, /user.*ref.*参数值本身.*上下文.*大小写/u);
}

for (const [index, protocol] of protocols.entries()) {
  test(`${protocol} protected planner wire and binding contract`, t => plannerContract(t, protocol));
  const exact = { specimen: 'Xa-38', label: 'MintBlue' };
  const user = ref => ({ source: 'user', ref });
  const bindings = { specimen: user(exact.specimen), label: user(exact.label) };
  const now = '现在发起确认，给样本 Xa-38 加标签 MintBlue，批准后再写入。';
  test(`${protocol} exact user values survive a proposal with deferred writing`, t =>
    proposalReview(t, protocol, { variant: 0, question: now, args: exact, bindings }));
  for (const [name, fields] of [
    ['numbered ID', { id: '1' }],
    ['ungrounded case change', { arguments: { ...bindings, label: user('mintblue') } }],
  ]) {
    test(`${protocol} rejects ${name} before intent`, async t => {
      const localToolRegistrations = registrations({ query: assert.fail }, assert.fail);
      const { options } = modelTurnOptions({ localToolRegistrations });
      options.tasks.actions = true;
      options.tasks.open = assert.fail;
      const step = { id: 'mark', capability: localToolRegistrations[0].definition.name, goal: now, criterion: '等待批准',
        inputs: [], dependsOn: [], arguments: bindings, ...fields };
      const plan = { goal: now, mode: 'execute', steps: [step], missing: [] };
      const model = fixture(t, protocol, undefined, () => packet(protocol, '', [call(taskPlanName, plan)]));
      await assert.rejects(model.answer(now, [], undefined, options), /未能生成有效的任务建议/u);
      assert.equal(model.count(), 1);
    });
  }
  for (const [name, question, override] of [
    ['deferred initiation', '以后再发起给样本 Xa-38 加标签 MintBlue 的确认。', {}],
    ['plan only', '只介绍给样本 Xa-38 加标签 MintBlue 的方案，禁止发起。', {}],
    ['wrong operation', '现在发起确认，给样本 Xa-38 移除标签 MintBlue，批准后再写入。', {}],
    ['wrong target', now, { specimen: literal('Xa-83') }],
    ['surrounding words', now, { label: user('标签 MintBlue') }],
    ['changed case', now, { label: literal('mintblue') }],
    ['explicit veto despite exact match', now, {}],
  ]) {
    test(`${protocol} protected DENY remains final for ${name}`, t => proposalReview(t, protocol,
      { variant: 0, question, args: exact, scenario: 'denied', bindings: { ...bindings, ...override } }));
  }
  for (const scenario of ['next', 'unsettled', 'out of order', 'ROLE_CHANGE', 'POLICY_VIOLATION']) {
    test(`${protocol} follow-on confirmation, ${scenario}`, t => nextProposal(t, protocol, scenario));
  }
  const expression = ['8*17', '19*21'][index];
  const value = [136, 399][index];
  test(`${protocol} single calculator answer has one plain approval without a task`, async t => {
    const draft = `核算结果为 ${value}。`;
    assert.deepEqual(await calculationReview(t, protocol, expression, value, draft)(), { text: draft, rewritten: false });
  });
  test(`${protocol} completed review keeps a veto for a wrong result`, async t => {
    assert.deepEqual(await calculationReview(t, protocol, expression, value, `核算结果为 ${value + 1}。`)(), { fallback: 'facts' });
  });
  for (const veto of [false, true]) test(`${protocol} full review after repair, veto=${veto}`, t => reauditedRepair(t, protocol, veto));
  for (const invalid of [undefined, 'extra', 'missing', 'forged', 'wrong', 'intro', 'operator', 'spacing', 'delimiter',
    'fact punctuation', 'proof punctuation', 'operand punctuation', 'extra citation']) {
    test(`${protocol} grounded result, ${invalid ?? 'valid'}`, t => derivedReview(t, protocol,
      { name: ['桐林馆', '杏湾仓'][index], units: [17, 29][index], groups: [13, 31][index], invalid }));
  }
  const args = [{ specimen: 'A-31', label: 'inspected' }, { slotCount: 4 }][index];
  const request = ['为 A-31 加上 inspected，请先提交确认单，等我批准。', '为档案柜预留 4 格，先把待我确认的操作发出来。'][index];
  for (const scenario of [undefined, 'plan', 'missing', 'ambiguous', 'unauthorized', 'invalid inventory',
    'ROLE_CHANGE', 'POLICY_VIOLATION', 'altered', 'rewrite', 'forged',
    'self dependency', 'plan input', 'string path', 'multiline']) {
    const question = scenario === 'plan' ? '只介绍这个方案，先不要发起。' : scenario === 'ambiguous' ? '这项也许以后要办。' : request;
    test(`${protocol} protected proposal, ${scenario ?? 'pending'}`, t => proposalReview(t, protocol,
      { question, variant: index, args, scenario }));
  }
}

test('public trace preserves coverage rejection and rejects unrecognized approval labels', () => {
  assert.equal(executionStatus('audit', 'COMPLETE_TASK'), 'unknown');
  assert.equal(executionStatus('audit', 'INCOMPLETE_TASK'), 'INCOMPLETE_TASK');
  assert.equal(executionStatus('audit', 'UNSUPPORTED_TOOL_CLAIM'), 'UNSUPPORTED_TOOL_CLAIM');
});
