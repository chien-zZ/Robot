import { reviewSession } from '../review-session.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createModelTurn, responder } from '../reply.mjs';
import { assessCompletion, completionLedger, graphCompletionInventory, parseInventory, plannedCompletionInventory } from '../web-completion-proof.mjs';
import { readScope, separateRepeatedSpans } from '../web-completion-scope.mjs';
import { reviewReply } from '../reply-review.mjs';
import { taskAttemptIdentity } from '../web-task-receipts.mjs';
import { runTaskExecution } from '../web-task-execution.mjs';
import { completionFixture, completionProvider } from './web-completion-fixture.mjs';
import { groundedProgram } from './web-completion-grounded-fixture.mjs';
import { durableReview, packet, passages } from './knowledge-handoff-fixture.mjs';
import { transferCases } from './f3c-mixed-fixture.mjs';

const spec = { subjects: ['MNT-A', 'MNT-B'], domain: '样本长度', values: [113, 724] };

test('fallback inventory follows request order among ready steps and retains dependency indices', () => {
  const goal = '交付汇总、读取东侧、读取西侧';
  const steps = [
    { id: 'west', goal: '读取西侧', capability: 'read', criterion: '实测值', dependsOn: [] },
    { id: 'east', goal: '读取东侧', capability: 'read', criterion: '实测值', dependsOn: [] },
    { id: 'summary', goal: '交付汇总', capability: 'sum', criterion: '合计值', dependsOn: ['west'] },
  ];
  const inventory = graphCompletionInventory(goal, steps);
  assert.deepEqual(inventory.map(({ step, dependsOn }) => [step, dependsOn]), [['east', []], ['west', []], ['summary', [1]]]);
  assert.deepEqual(steps.map(({ id }) => id), ['west', 'east', 'summary']);
});

test('parallel source clauses can explain an unresolved scope without providing a capability', () => {
  const goal = '核实 MNT-A 的长度，并核实 MNT-B 的长度，并不核实 MNT-C 的长度。再写一段摘要。';
  const span = '核实 MNT-A 的长度';
  const body = 'MNT-A length 12\n摘要已起草。';
  const second = '核实 MNT-B 的长度';
  const proof = { id: 'actual', tool: 'measure', effect: 'read', args: { subject: 'MNT-A' }, data: { value: 12 },
    resultSchema: { type: 'object', properties: { value: { type: 'number' } } } };
  const pairs = readScope(goal, [proof]);
  assert.deepEqual(pairs, [{ basis: span, span: second, value: 'MNT-B', proof: 'actual' }]);
  assert.deepEqual(readScope(goal, [{ ...proof, resultSchema: undefined, description: '核实 MNT-C 的长度' }]), []);
  const observed = { span, criterion: '实际长度', tool: 'measure', dependsOn: [], resultPath: ['value'] };
  const prose = { span: '写一段摘要', criterion: '摘要', tool: '', dependsOn: [] };
  const claims = [observed, prose];
  const rows = [{ ...observed, status: 'verified', quote: 'MNT-A length 12', proof: proof.id, args: proof.args, path: ['value'] },
    { ...prose, status: 'verified', quote: '摘要已起草。' }];
  const report = { policy: 'pass', items: rows };
  const assess = () => assessCompletion(goal, claims, body, [proof], report, undefined, { pairs });
  assert.deepEqual(assess().claims.map(({ span, status, tool }) => [span, status, tool]),
    [[span, 'verified', 'measure'], [prose.span, 'verified', ''], [second, 'unknown', undefined]]);
  rows[0].proof = 'unobserved';
  assert.ok(!assess().claims.some(item => item.span === second));
});

test('repeated planned labels preserve both step identities even when the review leaves one out', () => {
  const goal = '读取板材记录';
  const base = { span: goal, criterion: '实际值', tool: 'read', resultPath: ['value'], dependsOn: [] };
  const scope = separateRepeatedSpans([{ ...base, step: 'origin' }, { ...base, step: 'check' }], []);
  const proof = { id: 'real', tool: 'read', step: 'origin', args: {}, data: { value: 9 } };
  const report = { policy: 'pass', items: [{ ...base, step: 'origin', status: 'verified', quote: '实测 9',
    proof: proof.id, args: {}, path: ['value'] }] };
  const result = assessCompletion(goal, scope, '实测 9', [proof], report);
  assert.deepEqual(result.claims.map(({ step, status }) => [step, status]), [['origin', 'verified'], ['check', 'unknown']]);
  assert.equal(result.complete, false);
});

test('a planned binding embedded in a longer subject does not prove that subject', () => {
  const goal = '核实 MNT-A-2 的长度';
  const item = { span: goal, criterion: '实测长度', tool: 'read', step: 'origin', resultPath: ['value'], dependsOn: [] };
  const proof = { id: 'real', tool: 'read', step: 'origin', args: { subject: 'MNT-A' }, subjectArgs: ['MNT-A'], data: { value: 9 } };
  const quote = 'MNT-A-2 length 9';
  const report = { policy: 'pass', items: [{ ...item, status: 'verified', quote, proof: proof.id, args: proof.args, path: ['value'] }] };
  assert.equal(assessCompletion(goal, [item], quote, [proof], report).claims[0].status, 'unknown');
});

test('an off-request planned input cannot prove completion, even alongside a matching input', () => {
  const goal = '核实 MNT-A 的长度';
  const item = { span: goal, criterion: '实测长度', tool: 'read', step: 'origin', resultPath: ['value'], dependsOn: [] };
  const quote = 'MNT-A length 9';
  for (const args of [{ subject: 'MNT-Z' }, { subject: 'MNT-A', other: 'MNT-Z' }, { subject: 'MNT-A', flag: true }]) {
    const proof = { id: 'real', tool: 'read', step: 'origin', args, subjectArgs: Object.values(args), data: { value: 9 } };
    const report = { policy: 'pass', items: [{ ...item, status: 'verified', quote, proof: proof.id, args, path: ['value'] }] };
    assert.equal(assessCompletion(goal, [item], quote, [proof], report).complete, false);
  }
});

test('an independent same-span gap retains its distinct step identity', () => {
  const goal = '读取板材记录';
  const quote = '实测 9';
  const base = { span: goal, criterion: '实际值', tool: 'read', resultPath: ['value'], dependsOn: [] };
  const expected = { ...base, step: 'origin' };
  const proof = { id: 'real', tool: 'read', step: 'origin', args: {}, data: { value: 9 } };
  const report = { policy: 'pass', items: [
    { ...expected, status: 'verified', quote, proof: proof.id, args: {}, path: ['value'] },
    { ...base, step: 'check', status: 'missing', args: {} },
  ] };
  const result = assessCompletion(goal, [expected], quote, [proof], report);
  assert.equal(result.complete, false);
  assert.deepEqual(result.claims.map(({ step, status, conflicted }) => [step, status, conflicted]),
    [['origin', 'verified', undefined], ['check', 'unknown', true]]);
});

test('a prose declaration cannot override an explicit result contract', () => {
  const goal = '请说明 MNT-A';
  const quote = 'MNT-A 的实测长度为 9。';
  const prose = { span: goal, criterion: '给出说明', tool: '', dependsOn: [] };
  const contract = { resultPath: ['value'], inputs: ['MNT-A'] };
  for (const [item, row] of [[prose, prose], [{ ...prose, ...contract }, prose], [prose, { ...prose, ...contract }]]) {
    const report = { policy: 'pass', items: [{ ...row, status: 'verified', quote }] };
    const result = assessCompletion(goal, [item], quote, [], report);
    assert.equal(result.complete, item === prose && row === prose);
  }
});

test('explicit inventory cannot replace an anchored terminal step with prose or omit a same-span peer', () => {
  const goal = '核对 MNT-A 的读数';
  const steps = ['origin', 'check'].map(id => ({ id, goal, capability: 'read', criterion: id, dependsOn: [],
    arguments: { subject: { source: 'user', ref: 'MNT-A' } } }));
  const [origin, check] = graphCompletionInventory(goal, steps);
  assert.deepEqual(plannedCompletionInventory(goal, steps, [origin]), [origin, check]);
  const prose = { span: goal, criterion: '说明', tool: '', dependsOn: [] };
  const inventory = plannedCompletionInventory(goal, steps, [prose]);
  assert.deepEqual(inventory, [{ ...prose, step: undefined, conflicted: true }, origin, check]);
  const quote = 'MNT-A length 9';
  const report = { policy: 'pass', items: [{ ...prose, status: 'verified', quote }] };
  assert.equal(assessCompletion(goal, inventory, quote, [], report).complete, false);
  const withDependency = [steps[0], { ...steps[1], goal: '汇总结果', dependsOn: ['origin'] }];
  const explanation = { ...prose, span: '介绍方法' };
  const scoped = plannedCompletionInventory(goal + '，汇总结果并介绍方法', withDependency, [prose, explanation]);
  assert.equal(scoped[0].conflicted, true);
  assert.equal(scoped[1].conflicted, undefined);
  assert.equal(scoped[2].step, 'check');
});

test('planned receipt verification accepts values resolved from a dependency and a supplied input', async () => {
  const goal = '读取 MNT-A 的档案，并汇总实测值';
  const [source, check] = [
    { id: 'source', goal: '读取 MNT-A 的档案', capability: 'read', criterion: '原值', dependsOn: [],
      arguments: { subject: { source: 'user', ref: 'MNT-A' } } },
    { id: 'check', goal: '汇总实测值', capability: 'sum', criterion: '核对值', dependsOn: ['source'],
      arguments: { value: { source: 'result', ref: 'source', path: ['value'] }, box: { source: 'missing', ref: 'box' } } },
  ];
  const offered = new Map([source, check].map(({ capability: name }) => [name, {
    definition: { name }, effect: 'read', validate: () => true,
  }]));
  const state = { protocol: 'chat', body: { messages: [] }, offered, candidate: {} };
  const turn = createModelTurn();
  const checkpoint = { inputs: { box: { value: 'Box-Z', source: 'Box-Z' } }, attempts: new Map(), reserve: () => true, settle: () => true };
  const quote = ['MNT-A 档案值为 31。', '实测值为 31。'];
  const draft = quote.join('\n');
  const client = { async postPinned(_candidate, _path, body, purpose) {
    let text = draft;
    if (purpose !== 'tool_summary') {
      assert.equal(purpose, 'completion_check');
      const { inventory, receipts } = JSON.parse(body.messages.at(-1).content);
      assert.deepEqual(receipts[1].args, { value: 31, box: 'Box-Z' });
      const items = inventory.map((item, index) => ({ ...item, status: 'verified', quote: quote[index],
        proof: receipts[index].id, args: receipts[index].args, path: ['value'] }));
      text = JSON.stringify({ policy: 'pass', items });
    }
    return { response: { ok: true }, parsed: { protocol: 'chat', finishReason: 'stop', toolCalls: [], text } };
  } };
  const options = { toolLoop: turn.loop, signal: turn.signal, workSignal: turn.signal, workDeadline: turn.deadline,
    summaryDeadline: turn.deadline, checkpoint, taskGoal: goal, completionInventory: graphCompletionInventory(goal, [source, check]) };
  const text = await runTaskExecution(client, state, [[source], [check]], options, {
    grounding: () => undefined, render: parsed => parsed.text,
    dispatch(step) { return { result: { ok: true, tool: step.capability, data: { value: 31 } } }; },
  });
  assert.equal(text, draft);
});

function turnOptions(program, planned, extra) {
  const turn = createModelTurn(undefined, { generationRequests: 10 });
  const checkpoint = { attempts: new Map(), reserve: () => true, settle: () => true };
  return { webSearch: true, turn: {}, onTaskPlan: assert.fail, signal: turn.signal, generationBudget: turn.budget, toolLoop: turn.loop,
    tasks: { pending: () => [], mayRepairDirect: true, actions: program.registrations.some(tool => tool.authorization),
      ...(planned && { open: graph => ({ goal: program.goal, graph, checkpoint,
      signal: turn.signal, deadline: turn.deadline }) }) }, localToolRegistrations: program.registrations, ...extra };
}

async function auditedAnswer(answer, config, program, planned, extra) {
  let completion;
  const options = turnOptions(program, planned, { ...extra, onCompletionReview: value => { completion = value; } });
  const independentReview = reviewSession({ platform: 'web', sender: 'reader', id: 'req' }, 'chat', options.generationBudget);
  const draft = await answer(config, program.goal, [], undefined, { ...options, independentReview });
  const complete = (input, rules, purpose) => answer(config, input, [], rules,
    { purpose, signal: options.signal, generationBudget: options.generationBudget });
  return reviewReply({ question: program.goal, draft, complete, completion, checkOmissions: true, webReply: true,
    rules: '只按已有回执回答。', independentReview, signal: options.signal });
}

for (const protocol of ['chat', 'responses']) {
  for (const planned of [false, true]) {
    test(`${protocol} ${planned ? 'planned' : 'direct'} uses current proof and one repair`, async t => {
      const program = completionFixture(protocol, { ...spec, planned });
      const answer = completionProvider(t, protocol, () => program);
      const text = await answer({ mode: 'model' }, program.goal, [], undefined, turnOptions(program, planned));
      assert.equal(text, program.final);
      assert.equal(program.dispatches.length, 2);
      const expected = planned ? ['verify', 'repair', 'verify'] : ['verify', 'repair_intent', 'repair', 'verify'];
      assert.deepEqual(program.modelCalls.slice(-expected.length), expected);
    });
  }

  test(`${protocol} does not replay uncertain operations or expose forged proof`, async t => {
    const program = completionFixture(protocol, { ...spec, blocked: true, badProof: true });
    const answer = completionProvider(t, protocol, () => program);
    const text = await answer({ mode: 'model' }, program.goal, [], undefined, turnOptions(program));
    assert.match(text, /暂无法核实/u);
    assert.ok(!text.includes(program.quotes[0]));
    assert.deepEqual(program.modelCalls, ['first', 'draft', 'verify']);
    assert.equal(program.dispatches.length, 2);
  });

  for (const [label, scenario] of [['bare execution intent and plain audit', { planned: true, bare: true, plainAudit: true }],
    ['bare execution intent and scoped audit', { planned: true, bare: true }],
    ['review-only tool requirement', { discovered: true }], ['disappearing review gap', { discovered: true, dropped: true }]]) {
    test(`${protocol} handles ${label}`, async t => {
      const program = completionFixture(protocol, { ...spec, ...scenario });
      const answer = completionProvider(t, protocol, () => program);
      const config = { mode: 'model' };
      const text = scenario.bare ? (await auditedAnswer(answer, config, program, true)).text
        : await answer(config, program.goal, [], undefined, turnOptions(program, scenario.planned));
      assert.equal(program.dispatches.length, 2);
      const expected = scenario.bare ? ['synthesis', 'verify', 'repair', 'verify', 'audit'] : ['verify', 'repair_intent', 'repair', 'verify'];
      assert.deepEqual(program.modelCalls.slice(-expected.length), expected);
      if (scenario.dropped) {
        assert.ok(program.quotes.every(quote => text.includes(quote)));
        assert.match(text, /暂无法核实「说明测量适用的日期」/u);
      } else assert.equal(text, program.final);
    });
  }

  test(`${protocol} marker-free checklist repairs a read before the delivery audit`, async t => {
    const program = completionFixture(protocol, { ...spec, markerFree: true });
    const answer = completionProvider(t, protocol, () => program);
    const result = await auditedAnswer(answer, { mode: 'model' }, program, false);
    assert.equal(result.text, program.final);
    assert.deepEqual(program.modelCalls, ['first', 'draft', 'verify', 'repair_intent', 'repair', 'verify', 'audit']);
    assert.equal(program.dispatches.length, 2);
  });

  test(`${protocol} marker-free audit preserves an undelivered protected operation without repairing it`, async t => {
    const program = completionFixture(protocol, { ...spec, markerFree: true, suggestWrite: true });
    const answer = completionProvider(t, protocol, () => program);
    const result = await auditedAnswer(answer, { mode: 'model' }, program, false);
    assert.ok(result.text.includes(program.quotes[0]));
    assert.match(result.text, /尚未交付/u);
    assert.deepEqual(program.dispatches, [[program.names[0], program.args[0]]]);
    assert.deepEqual(program.writes, []);
    assert.deepEqual(program.modelCalls, ['first', 'draft', 'verify', 'audit']);
  });

  test(`${protocol} simple chat makes no completion model call`, async t => {
    const model = t.mock.method(globalThis, 'fetch', async (_url, options) =>
      packet(protocol, '你好。', [], { stream: Boolean(JSON.parse(options.body).stream) }));
    const answer = responder({ reply: { mode: 'model' } }, { base: 'https://completion-simple.invalid', model: 'offline', protocol });
    const text = await answer('你好', [], undefined, turnOptions({ registrations: [] }));
    assert.equal(text, '你好。');
    assert.equal(model.mock.callCount(), 1);
  });

  test(`${protocol} whole handoff omission cannot become a completed body`, async t => {
    const program = groundedProgram(protocol, { skipped: true });
    const knowledge = { evidence: assert.fail, validateEvidence: assert.fail };
    const answer = completionProvider(t, protocol, () => program, undefined, knowledge);
    const options = turnOptions({ registrations: [] }, false, { knowledgeHandoff: { assertAccess() {} } });
    const text = await answer({ mode: 'model' }, transferCases.derived.question, [], undefined, options);
    assert.match(text, /尚未交付/u);
    assert.doesNotMatch(text, /已处理|126\.50/u);
    assert.deepEqual(program.calls, ['initial', 'verify']);
  });

  test(`${protocol} marker-free whole handoff omission is surfaced through audit`, async t => {
    const program = { ...groundedProgram(protocol, { markerFree: true, skipped: true }),
      registrations: [], goal: transferCases.derived.question };
    const knowledge = { evidence: assert.fail, validateEvidence: assert.fail };
    const answer = completionProvider(t, protocol, () => program, undefined, knowledge);
    const result = await auditedAnswer(answer, { mode: 'model' }, program, false, { knowledgeHandoff: { assertAccess() {} } });
    assert.match(result.text, /尚未交付「引用每批分配的空间」/u);
    assert.match(result.text, /尚未交付「算 46 批需用多少 GB」/u);
    assert.deepEqual(program.calls, ['initial', 'incomplete_audit', 'audit']);
  });

  for (const markerFree of [false, true]) test(`${protocol} repairs a grounded omission ${markerFree ? 'without' : 'with'} a marker`, async t => {
    const scope = { assertAccess() {} };
    const program = groundedProgram(protocol, { markerFree });
    const answer = responder({ reply: { mode: 'model' } }, {
      base: 'https://grounded-completion.invalid', model: 'offline', protocol,
      knowledge: { evidence: async () => passages([transferCases.derived.quote]), validateEvidence: async () => true },
    });
    t.mock.method(globalThis, 'fetch', async (_url, options) => program.handle(JSON.parse(options.body)));
    const result = await answer(transferCases.derived.question, [], undefined,
      turnOptions({ registrations: [] }, false, { allowKnowledgeHandoff: true, knowledgeHandoff: scope }));
    assert.match(result, /126\.50/u);
    assert.match(result, /２．７５ GB 空间/u);
    const trigger = markerFree ? 'incomplete_audit' : 'verify';
    assert.deepEqual(program.calls, ['initial', 'grounded_draft', trigger, 'repair_intent', 'repair', 'verify', 'joint_audit']);
  });

  test(`${protocol} a changed source fences off repair before another model call`, async t => {
    let live = true;
    const program = groundedProgram(protocol);
    const knowledge = { evidence: async () => passages([transferCases.derived.quote]), validateEvidence: async () => live };
    const answer = completionProvider(t, protocol, () => program, () => { live = false; }, knowledge);
    const options = turnOptions({ registrations: [] }, false, { knowledgeHandoff: { assertAccess() {} } });
    await assert.rejects(answer({ mode: 'model' }, transferCases.derived.question, [], undefined, options), { status: 422 });
    assert.deepEqual(program.calls, ['initial', 'grounded_draft', 'verify']);
  });
}

test('proof cannot be moved across requirements, inputs or turns', () => {
  const goal = '查 MNT-A 和 MNT-B';
  const offer = { definition: { name: 'measure' }, taskRevision: 1, effect: 'read' };
  const blank = completionLedger(goal);
  const ledger = completionLedger(goal);
  const other = completionLedger('另一个目标');
  const args = { subject: 'MNT-A' };
  const result = { ok: true, tool: 'measure', data: { value: 12 } };
  for (const entry of [ledger, other]) entry.add(offer, args, result);
  const row = { status: 'verified', span: 'MNT-B', quote: '长度为 12', proof: ledger.rows[0].id, args, path: ['value'] };
  const input = [{ span: 'MNT-B', tool: 'measure', dependsOn: [], inputs: ['MNT-B'] }];
  const verdict = JSON.stringify({ policy: 'pass', items: [row] });
  for (const entry of [ledger, blank, other]) assert.equal(assessCompletion(goal, input, row.quote, entry.rows, verdict).claims[0].status, 'unknown');
});

test('a shared capability cannot transfer proof between subjects, steps, dependencies or result fields', () => {
  const goal = '核实 MNT-A 和 MNT-B';
  const offer = { definition: { name: 'measure' }, taskRevision: 1, effect: 'read' };
  const offers = new Map([['measure', offer]]);
  const inventory = parseInventory(goal, JSON.stringify(['MNT-A', 'MNT-B'].map(span => ({ span, tool: 'measure', dependsOn: [],
    criterion: '长度', resultPath: ['length'] }))), offers);
  const quotes = ['MNT-A length 12', 'MNT-B length 12'];
  const ledger = completionLedger(goal);
  const add = subject => {
    ledger.add(offer, { subject }, { ok: true, tool: 'measure', data: { length: 12, elapsed: 12 } });
    return ledger.rows.at(-1);
  };
  const a = add('MNT-A');
  const row = (i, proof, path = ['length']) => ({ span: inventory[i].span, criterion: inventory[i].criterion, status: 'verified', quote: quotes[i],
    proof: proof.id, args: proof.args, path });
  const assess = (items, requirements = inventory) =>
    assessCompletion(goal, requirements, quotes.join('\n'), ledger.rows, { policy: 'pass', items });
  assert.equal(assess([row(0, a), row(1, a)]).complete, false);
  assert.equal(assess([row(1, a)], [inventory[1]]).claims[0].status, 'unknown');
  const b = add('MNT-B');
  assert.deepEqual(assess([row(0, b), row(1, a)]).claims.map(item => item.status), ['unknown', 'unknown']);
  assert.equal(assess([row(0, a, ['elapsed']), row(1, b)]).complete, false);
  assert.equal(assess([row(0, a)], [{ ...inventory[0], step: 'authorized' }]).complete, false);
  assert.equal(assess([row(0, a)], [{ ...inventory[0], dependsOn: [1] }]).complete, false);
  const identity = taskAttemptIdentity({ capability: 'measure', dependsOn: [] }, offer, a.args, new Map());
  ledger.add(offer, b.args, { ok: true, tool: 'measure', data: { length: 12 } }, { step: 'authorized', identity });
  assert.equal(ledger.rows.length, 2);
  assert.equal(assess([row(0, a), row(1, b)]).complete, true);
});

for (const protocol of ['chat', 'responses']) {
  for (const badProof of [true, false]) test(protocol + ' partial delivery only cites verified, displayed receipts ' + badProof, async t => {
    const program = completionFixture(protocol, { ...spec, noProgress: true, badProof });
    const answer = completionProvider(t, protocol, () => program);
    const reviews = [];
    const tasks = { pending: () => [], actions: true, mayRepairDirect: true };
    const job = durableReview(t, (text, history, rules, options) => {
      if (['audit', 'reaudit'].includes(options.purpose)) reviews.push(JSON.parse(text));
      return answer({ mode: 'model' }, text, history, rules, {
        ...options, ...(!rules && { tasks, localToolRegistrations: program.registrations }),
      });
    }, { policy: { generationRequests: badProof ? 4 : 10 } });
    await job.ask(program.goal);
    assert.equal(reviews.length, 1);
    assert.deepEqual(reviews[0].receipts.map(item => item.result.value), badProof ? [] : [spec.values[0]]);
    assert.equal(job.saved[0][1], reviews[0].draft);
    assert.equal(job.saved[0][1].includes(program.quotes[0]), !badProof);
    assert.ok(!job.saved[0][1].includes(program.quotes[1]));
    assert.deepEqual(program.writes, []);
  });
}

for (const protocol of ['chat', 'responses']) {
  for (const deliveryReviewEnabled of [true, false]) test(protocol + ' binds partial task notices once, review=' + deliveryReviewEnabled, async t => {
    const program = completionFixture(protocol, { ...spec, planned: true, blocked: true, lost: 'blocked' });
    const answer = completionProvider(t, protocol, () => program);
    const settings = { mode: 'model', deliveryReviewEnabled };
    const tasks = { pending: () => [], actions: true, open: graph => ({
      graph, checkpoint: { attempts: new Map(), reserve: () => true, settle: () => true },
      signal: t.signal, deadline: job.modelTurn.deadline,
    }) };
    let session;
    const audits = [];
    const job = durableReview(t, (text, history, rules, options) => {
      if (!rules) session = options.independentReview;
      else audits.push(JSON.parse(text));
      return answer(settings, text, history, rules, { ...options, tasks, localToolRegistrations: program.registrations });
    }, { settings });
    await job.ask(program.goal);
    const expected = '任务部分完成（1/2 步）。\n\n' + program.quotes[0] + '\n\n仍需处理的事项\n- 前置条件未满足「' + program.inventory[1].span + '」';
    assert.deepEqual(job.saved, [[program.goal, expected, 'request']]);
    assert.deepEqual(job.events.filter(([kind]) => kind === 'send'), [['send', expected]]);
    assert.deepEqual(program.modelCalls, ['first', 'intent', 'synthesis', 'verify', ...(deliveryReviewEnabled ? ['audit'] : [])]);
    assert.deepEqual(audits.map(row => row.draft), deliveryReviewEnabled ? [expected] : []);
    assert.ok(session.checklist.checked(expected));
    assert.equal(session.checklist.checked(expected.slice(1)), false);
    assert.throws(() => session.verify(expected.slice(1)), { status: 409 });
  });

  for (const deliveryReviewEnabled of [true, false]) test(protocol + ' grounded repair before delivery review=' + deliveryReviewEnabled, async t => {
    const { question, quote } = transferCases.derived;
    const program = groundedProgram(protocol);
    const knowledge = { evidence: async () => passages([quote]), validateEvidence: async () => true };
    const answer = completionProvider(t, protocol, () => program, undefined, knowledge);
    const tasks = { pending: () => [], mayRepairDirect: true };
    const job = durableReview(t, (...args) => {
      const [text, history, rules, options] = args;
      return answer({ mode: 'model' }, text, history, rules, { ...options, tasks });
    }, { settings: { mode: 'model', deliveryReviewEnabled } });
    await job.ask(question);
    const generated = ['initial', 'grounded_draft', 'verify', 'repair_intent', 'repair', 'verify'];
    assert.deepEqual(program.calls, deliveryReviewEnabled ? [...generated, 'joint_audit'] : generated);
    assert.equal(job.modelTurn.budget.taskUsage().generated, generated.length);
    assert.equal(job.modelTurn.budget.taskUsage().repaired, true);
    assert.equal(job.saved.length, 1);
    assert.match(job.saved[0][1], /126\.50/u);
    assert.match(job.saved[0][1], /资料来源/u);
    assert.deepEqual(job.events.filter(([type]) => ['delta', 'send'].includes(type)), [['send', job.saved[0][1]]]);
  });
}
