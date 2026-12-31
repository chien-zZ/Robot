import { verdictText } from './review-packets.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { responder } from '../reply.mjs';
import { taskPlanName } from '../task-plan.mjs';
import { toolSuccess } from '../tool-result.mjs';
import { packet } from './knowledge-handoff-fixture.mjs';
import { frames, snapshot } from './web-answer-delivery-fixture.mjs';
import { finishedTrace, fixture } from './web-lifecycle-fixture.mjs';

const first = 'synthetic_measure_inventory';
const alternate = 'synthetic_count_labels';
const audioLevels = 'synthetic_probe_audio_levels';
const stageAudio = 'synthetic_stage_audio_export';
const inventory = '盘点北柜标签，整理成可核对的方案。';
const comparison = '比较两组展签的编号，给出比对方案。';
const podcast = '为三段播客音轨拟定响度校准方案。';
const missingTarget = { id: 'target-lufs', label: '目标响度（LUFS）' };
const privateDraft = '不得显示的模型正文';
function makePlan(goal, capability) {
  const compared = goal === comparison;
  const collected = (compared ? ['left', 'right'] : ['collect']).map(id =>
    ({ id, capability, goal: '取得编号', dependsOn: [], inputs: [], criterion: '编号可核对' }));
  const dependsOn = collected.map(step => step.id);
  const final = { id: 'verify', capability: 'calculate', goal: compared ? '核对差额' : '核对计数', dependsOn,
    inputs: dependsOn.map(ref => ({ source: 'result', ref })), criterion: '结果可以从编号记录重算' };
  return { goal, steps: [...collected, final], missing: [] };
}

function audioPlan(goal, missing = []) {
  const adjustment = [{ source: 'result', ref: 'baseline' }];
  if (missing.length) adjustment.push({ source: 'missing', ref: missingTarget.id });
  return {
    goal, missing, steps: [
      { id: 'baseline', capability: audioLevels, goal: '测量原始音轨响度', dependsOn: [],
        inputs: [{ source: 'user', ref: '三段播客音轨' }], criterion: '每段都有响度读数' },
      { id: 'gain', capability: 'calculate', goal: '计算各段所需增益', dependsOn: ['baseline'],
        inputs: adjustment, criterion: '增益与目标响度一致' },
      { id: 'preview', capability: audioLevels, goal: '复测校准预览', dependsOn: ['gain'],
        inputs: [{ source: 'result', ref: 'gain' }], criterion: '报告各段与目标的偏差' },
    ],
  };
}

async function assertPrivateRejection(pool, trace, events, received, request, rejection) {
  const { rows } = await pool.query(`SELECT e.detail::jsonb AS detail, e.body_status, b.id AS body
    FROM event e LEFT JOIN body b ON b.id=e.id
    WHERE e.trace_id=$1 AND e.stage='task.plan' AND e.status='rejected'`, [trace.id]);
  assert.deepEqual(rows, [{ detail: { attempt: 1, ...rejection }, body_status: 'not_captured', body: null }]);
  assert.deepEqual(events.map(event => event.detail), [{ attempt: 1, ...rejection }]);
  assert.doesNotMatch(JSON.stringify([received, request, trace]), /private-plan|不得显示的模型正文/u);
  assert.ok(!JSON.stringify([received, request]).includes(rejection.rule));
}

async function openTaskWeb(t, protocol) {
  let scenario, calls;
  const dispatches = [];
  const base = 'https://synthetic-task.invalid';
  const http = globalThis.fetch;
  const registration = name => ({
    definition: { type: 'function', name, description: '仅用于验收的合成能力。', strict: false,
      parameters: { type: 'object', properties: {}, additionalProperties: false } },
    effect: name === stageAudio ? 'staged_write' : 'read', available: () => true,
    run: () => { dispatches.push(name); return toolSuccess(name, { synthetic: true }); },
  });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (!url.startsWith(base + '/')) return http(url, options);
    const body = JSON.parse(options.body);
    const tools = (body.tools ?? []).map(tool => tool.function?.name ?? tool.name);
    calls.push(tools);
    if (!tools.length) {
      if (scenario.clarification) {
        const material = JSON.parse((body.messages ?? body.input).at(-1).content);
        assert.equal(material.draft, scenario.clarification);
      }
      return packet(protocol, verdictText(scenario.verdict), [], { stream: false });
    }
    assert.ok(tools.includes(taskPlanName));
    for (const name of [first, alternate, audioLevels, stageAudio]) {
      assert.equal(tools.includes(name), name === scenario.offered || name === scenario.mixedTool, name);
    }
    if (scenario.ordinary) return packet(protocol, '你好。');
    const graph = scenario.graph ?? makePlan(scenario.question, scenario.selected ?? scenario.offered);
    const proposed = [{ id: 'task', name: taskPlanName, args: JSON.stringify(graph) }];
    if (scenario.mixedTool) proposed.push({ id: 'another', name: scenario.mixedTool, args: '{}' });
    return packet(protocol, scenario.text ?? '', proposed);
  });
  const f = await fixture(t, (_dir, store) => {
    const pool = [{ id: 'task-synthetic', base, protocol, model: 'synthetic' }];
    store.answer = (reply, message, history, rules, options) => responder({ reply }, { pool })(message, history, rules, {
      ...options, localToolRegistrations: [...new Set([scenario.offered, scenario.mixedTool].filter(Boolean))].map(registration),
    });
  }, { databaseAuth: true });

  return async spec => {
    scenario = spec;
    calls = [];
    const requestId = randomUUID();
    const body = { lifecycle: 'durable', requestId, question: spec.question };
    const received = await Array.fromAsync(frames(await f.http('/api/chat', { body, progress: true })));
    const trace = await finishedTrace(f.pool, requestId);
    const events = trace.events.filter(event => event.stage === 'task.plan');
    const { request } = await snapshot(f, '/api/chat/requests/' + requestId);
    const terminal = received.at(-1);
    assert.ok(received.slice(0, -1).every(frame => !('taskPlan' in frame)));
    assert.doesNotMatch(JSON.stringify(received), new RegExp(privateDraft, 'u'));
    assert.equal(trace.events.filter(event => ['tool.request', 'tool.result'].includes(event.stage)).length, 0);
    assert.deepEqual(dispatches, []);
    assert.equal(request.answer, terminal.type === 'done' ? terminal.answer : null);
    assert.equal(request.taskPlan, undefined);
    if (!spec.ordinary) assert.equal(trace.events.find(event => event.stage === 'model.response').bodyStatus, 'not_captured');
    if (spec.rejection) await assertPrivateRejection(f.pool, trace, events, received, request, spec.rejection);
    return { terminal, calls: calls.length, status: events.at(-1)?.status };
  };
}

function assertReviewed(result, expected) {
  assert.deepEqual([result.terminal.type, result.calls, result.status], ['done', 2, 'validated']);
  const authorization = expected.steps.map(step =>
    ({ stepId: step.id, effect: step.capability === 'calculate' ? 'none' : 'read', scope: 'local', confirmationRequired: false }));
  assert.deepEqual(result.terminal.taskPlan, { ...expected, authorization });
  assert.match(result.terminal.answer, /任务建议（尚未执行）/u);
}

for (const protocol of ['chat', 'responses']) {
  test(`${protocol} persists private task rejection rules and positions without proposal data`, { timeout: 30000 }, async t => {
    const submit = await openTaskWeb(t, protocol);
    const invalid = makePlan(privateDraft, first);
    invalid.steps[1].id = 'private-plan-step';
    invalid.steps[1].inputs.unshift({ source: 'user', ref: 'private-plan-explanation' });
    invalid.steps[1].inputs.push({ source: 'missing', ref: 'private-plan-ref' });
    const unused = audioPlan(privateDraft, [missingTarget, { id: 'private-plan-missing', label: privateDraft }]);
    const binding = { goal: privateDraft, mode: 'execute', missing: [], steps: [{
      ...invalid.steps[1], inputs: [], dependsOn: [],
      arguments: { decimalPlaces: { source: 'literal', value: 2 }, expression: { source: 'user', ref: 'private-plan-value' } },
    }] };
    for (const spec of [
      { graph: invalid, question: inventory, offered: first,
        rejection: { reason: 'references', rule: 'missing_unknown', stepIndex: 1, inputIndex: 2 } },
      { graph: unused, question: podcast, offered: audioLevels,
        rejection: { reason: 'references', rule: 'missing_unused', missingIndex: 1 } },
      { graph: binding, question: inventory, offered: first,
        rejection: { reason: 'bindings', rule: 'user_unmatched', stepIndex: 0, argumentIndex: 1 } },
    ]) {
      const result = await submit(spec);
      assert.deepEqual([result.terminal.type, result.calls, result.status], ['error', 1, 'rejected']);
    }
  });

  test(`${protocol} authenticated Web publishes reviewed task graphs without executing them`, { timeout: 30000 }, async t => {
    const submit = await openTaskWeb(t, protocol);
    for (const [question, offered] of [[inventory, first], [comparison, first], [inventory, alternate]]) {
      assertReviewed(await submit({ question, offered }), makePlan(question, offered));
    }
    for (const spec of [{ selected: first, offered: alternate }, { offered: first, mixedTool: first, text: privateDraft }]) {
      const result = await submit({ question: inventory, ...spec });
      assert.deepEqual([result.terminal.type, result.calls, result.status], ['error', 1, 'rejected']);
    }
    const veto = await submit({ question: inventory, offered: first, verdict: 'POLICY_VIOLATION' });
    assert.deepEqual([veto.terminal.type, veto.calls, veto.terminal.taskPlan], ['error', 2, undefined]);
    const ordinary = await submit({ question: '你好。', ordinary: true });
    assert.deepEqual([ordinary.terminal, ordinary.calls], [{ type: 'done', answer: '你好。' }, 2]);
  });

  test(`${protocol} authenticated Web validates unrelated audio goals, missing input and mixed writes`, { timeout: 30000 }, async t => {
    const submit = await openTaskWeb(t, protocol);
    const normalization = audioPlan(podcast);
    assertReviewed(await submit({ question: podcast, offered: audioLevels, graph: normalization }), normalization);

    const peaks = '为三段播客音轨拟定削波排查方案。';
    const inspection = { goal: peaks, missing: [], steps: [{ id: 'peaks', capability: audioLevels,
      goal: '查找波形削波', dependsOn: [], inputs: [{ source: 'user', ref: '三段播客音轨' }], criterion: '逐段列出削波位置' }] };
    assertReviewed(await submit({ question: peaks, offered: audioLevels, graph: inspection }), inspection);

    const question = '为三段播客音轨拟定校准方案，目标响度还没有定。';
    const clarification = '请补充以下信息：\n- 目标响度（LUFS）';
    const missing = await submit({ question, offered: audioLevels, graph: audioPlan(question, [missingTarget]), clarification });
    assert.deepEqual(missing, { terminal: { type: 'done', answer: clarification }, calls: 2, status: 'missing_input' });
    const mixed = await submit({ question: podcast, offered: audioLevels, graph: normalization, mixedTool: stageAudio });
    assert.deepEqual([mixed.terminal.type, mixed.calls, mixed.status, mixed.terminal.taskPlan], ['error', 1, 'rejected', undefined]);
  });
}
