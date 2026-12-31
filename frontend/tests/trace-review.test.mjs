import test from 'node:test';
import assert from 'node:assert/strict';
import { checks, reasons, trace } from '../../backend/tests/review-contract-v1.mjs';
import { executionMetadata, traceExecution } from '../../backend/trace-execution.mjs';
import { formatTraceEventDetails } from '../src/trace-execution-view.js';
import { traces } from '../src/traces.js';
import { json, makeAttempt, setupView } from './execution-test-helpers.mjs';

async function detailView(t, events, execution = traceExecution(events, true)) {
  const ui = setupView(t);
  const started = 1766040000000;
  const paths = [];
  globalThis.fetch = async path => {
    paths.push(path);
    return json({
      id: 'synthetic', started, ended: started + 500, platform: 'web', outcome: 'INCOMPLETE_TASK',
      events: events.map(event => ({ at: started, ...event })), execution,
    });
  };
  ui.fail = assert.fail;
  await traces(ui, new URLSearchParams({ trace: 'synthetic' }));
  assert.deepEqual(paths, ['/api/traces/synthetic']);
  return ui.view;
}

test('审核项使用服务端公开字段，检查项和原因均显示中文，区分无派发和零耗时', () => {
  const detail = executionMetadata(trace.detail, trace.stage);
  const format = fields => formatTraceEventDetails({ ...trace, detail: { ...detail, ...fields } }).join(' · ');
  assert.match(format({}), /事实依据.*与证据矛盾.*首次审核.*交付前.*强制审核.*审核模型池.*请求尝试 #1.*模型派发 #3.*12 ms/);
  for (const check of checks) assert.match(format({ check }), /^(角色一致性|事实依据|操作意图|回答完整性|安全边界)/);
  for (const reason of Object.values(reasons).flat()) {
    assert.doesNotMatch(format({ reason }), /原因未记录|[a-z_]{3}/);
  }
  assert.match(format({ attempt: null, ms: null, mode: 'off', reason: 'off' }), /按配置跳过.*跳过语义审核.*未派发模型.*耗时未测得/);
  assert.match(format({ ms: 0, mode: 'shadow' }), /仅记录判定.*0 ms/);
});

test('审核汇总依据服务端判定计数，时间线分别展示首次审核、复审、未执行及操作结果', async t => {
  const result = (status, fields) => ({
    stage: 'review.result', status, detail: { ...trace.detail, repairs: 0, effects: 'none', reason: null, ...fields },
  });
  const events = [
    trace, result('reject', { reason: 'incomplete_task', effects: 'applied' }),
    { ...trace, status: 'skipped', detail: { ...trace.detail, check: 'intent', reason: 'not_applicable' } },
    result('error', { purpose: 'reaudit', round: 1, repairs: 1, reason: 'timeout', effects: 'unknown' }),
    result('skipped', { phase: 'completion', purpose: 'completion_check', reason: 'not_run' }),
    result('pass', { phase: 'pre_action', purpose: 'task_intent' }),
    result('reject', { phase: 'pre_action', purpose: 'task_intent', reason: 'intent_denied' }),
  ];
  const view = await detailView(t, events);
  assert.equal(view.querySelector('h2').textContent, '任务未完成');
  const summary = view.querySelector('[data-accounting=review]');
  assert.match(summary.textContent, /首次审核任务未完成 1/);
  assert.match(summary.textContent, /操作意图复核通过 1拒绝 1/);
  assert.match(summary.textContent, /完成度核对已跳过 1/);
  assert.match(summary.textContent, /复审异常 1/);
  const timeline = view.querySelector('.trace-events').textContent;
  assert.match(timeline, /审核项 · 拒绝.*事实依据.*与证据矛盾/);
  assert.match(timeline, /审核结论 · 拒绝.*操作已生效.*已修正 0 次/);
  assert.match(timeline, /审核项 · 已跳过.*操作意图.*不适用/);
  assert.match(timeline, /审核结论 · 异常.*审核超时.*操作结果未确认.*已修正 1 次.*复审/);
  assert.match(timeline, /审核结论 · 已跳过.*未执行.*未产生变更/);
  assert.doesNotMatch(view.textContent, /review\.|INCOMPLETE_TASK|reject|skipped|enforce|reaudit/);
});

test('旧审核保留已知判定，缺项不推断派发、修正次数或操作结果', async t => {
  const view = await detailView(t, [
    { stage: 'audit', status: 'ALLOW', detail: { purpose: 'audit' } },
    { stage: 'review.result', status: 'pass', detail: {} },
    { stage: 'reply.review', status: 'approved', detail: { ms: 14 } },
  ]);
  assert.match(view.textContent, /首次审核审核通过 1/);
  assert.match(view.textContent, /回复审核 · 审核通过14 ms/);
  assert.doesNotMatch(view.textContent, /已修正|未产生变更|操作已生效|审核模型池|未派发模型|undefined/);
});

test('仅显示已知审核元数据，未知键值、正文入口、引用、候选编号及密钥不进入 DOM', async t => {
  const secret = 'private-value';
  const detail = {
    check: secret, reason: secret, role: secret, mode: secret, purpose: secret, ms: secret,
    candidateId: secret, refs: [secret], body: secret, apiKey: secret, [secret]: { value: secret },
  };
  const event = { id: secret, tool: secret, status: secret, bodyStatus: 'stored', detail };
  const view = await detailView(t, [
    { ...event, stage: 'review.check' },
    { ...event, stage: 'review.result', detail: { ...detail, effects: secret, repairs: secret } },
    { ...event, stage: 'model.response', detail: { ...detail, role: 'review' } },
  ], {
    attempts: [
      makeAttempt({ role: 'generation' }),
      makeAttempt({
        role: 'review', attempt: secret, purpose: 'reaudit', stage: 'review', candidateId: secret,
        requestedEffort: secret, sentEffort: secret, reportedEffort: secret, protocol: secret, status: secret,
      }),
    ],
    review: { [secret]: { [secret]: 1 }, audit: { ALLOW: 2, constructor: 1 } },
  });
  assert.match(view.textContent, /生成模型池.*复审.*审核模型池/);
  assert.match(view.textContent, /未知判定/);
  assert.equal(view.querySelector('.trace-body'), null);
  assert.doesNotMatch(view.innerHTML, /private-value|constructor|apiKey|refs|查看正文/);
});

test('关闭交付审核时显示按配置跳过且无审核派发，意图与清单核对明确归属生成模型池', async t => {
  const genBase = { version: 1, mode: 'enforce', round: 0, requestAttempt: 1, role: 'generation', ms: 18 };
  const skipBase = {
    version: 1, mode: 'off', phase: 'delivery', round: 0, requestAttempt: 1,
    attempt: null, role: 'review', purpose: 'audit', ms: null,
  };
  const genReq = (attempt, purpose) => ({
    stage: 'model.request', status: 'submitted',
    detail: { attempt, role: 'generation', purpose, candidateId: 'gen-1', protocol: 'chat' },
  });
  const genRes = (attempt, purpose, ms) => ({
    stage: 'model.response', status: 'received',
    detail: { attempt, role: 'generation', purpose, candidateId: 'gen-1', protocol: 'chat', ms },
  });
  const genResult = (phase, purpose, attempt, extra = {}) => ({
    stage: 'review.result', status: 'pass',
    detail: { ...genBase, phase, purpose, attempt, reason: null, effects: 'none', repairs: 0, ...extra },
  });
  const events = [
    genReq(1, 'task_intent'),
    genRes(1, 'task_intent', 18),
    genResult('pre_action', 'task_intent', 1),
    genReq(2, 'completion_check'),
    genRes(2, 'completion_check', 22),
    genResult('completion', 'completion_check', 2),
    { stage: 'review.check', status: 'skipped', detail: { ...skipBase, check: 'grounding', reason: 'off' } },
    { stage: 'review.check', status: 'skipped', detail: { ...skipBase, check: 'intent', reason: 'not_applicable' } },
    { stage: 'review.result', status: 'skipped', detail: { ...skipBase, reason: 'off', effects: 'none', repairs: 0 } },
  ];
  const view = await detailView(t, events);

  // Generation-owned task_intent & completion_check keep candidate visible and show 生成模型池
  const rows = [...view.querySelectorAll('.trace-attempts-table tbody tr')];
  assert.equal(rows.length, 2);
  assert.match(rows[0].textContent, /回答生成.*操作意图复核.*生成模型池.*gen-1/);
  assert.match(rows[1].textContent, /回答生成.*完成度核对.*生成模型池.*gen-1/);
  assert.doesNotMatch(rows[0].textContent, /候选已隐藏/);
  assert.doesNotMatch(rows[1].textContent, /候选已隐藏/);

  // Purposes cards show generation stage ownership
  assert.match(view.querySelector('[data-purpose=task_intent]').textContent, /操作意图复核.*回答生成 · 1 次/);
  assert.match(view.querySelector('[data-purpose=completion_check]').textContent, /完成度核对.*回答生成 · 1 次/);

  // Review accounting card shows ONLY final delivery audit as 按配置跳过 with neutral tone
  const reviewCard = view.querySelector('[data-accounting=review]');
  assert.match(reviewCard.textContent, /首次审核按配置跳过 1/);
  assert.doesNotMatch(reviewCard.textContent, /操作意图|完成度/);
  const skipChip = reviewCard.querySelector('.exec-badge');
  assert.equal(skipChip.textContent, '按配置跳过 1');
  assert.equal(skipChip.dataset.tone, 'neutral');

  // Timeline distinguishes generation check events from config-skipped delivery review
  const timeline = view.querySelector('.trace-events').textContent;
  assert.match(timeline, /核对结论 · 通过.*操作意图复核.*操作前.*强制核对.*生成模型池/);
  assert.match(timeline, /核对结论 · 通过.*完成度核对.*任务完成核对.*强制核对.*生成模型池/);
  assert.match(timeline, /审核项 · 按配置跳过.*事实依据.*跳过语义审核.*未派发模型.*耗时未测得/);
  assert.match(timeline, /审核项 · 已跳过.*操作意图.*不适用/);
  assert.match(timeline, /审核结论 · 按配置跳过.*未产生变更.*首次审核.*交付前.*跳过语义审核.*审核模型池.*未派发模型/);
});

test('生成角色意图与清单核对使用生成/核对失败与模式文案，历史审核角色保留原审核文案', async t => {
  const genErr = (phase, purpose, reason) => ({
    stage: 'review.result',
    status: 'error',
    detail: {
      version: 1, mode: 'enforce', phase, purpose, round: 0, requestAttempt: 1,
      attempt: 1, role: 'generation', reason, effects: 'none', repairs: 0, ms: 20,
    },
  });
  const revErr = reason => ({
    stage: 'review.result',
    status: 'error',
    detail: {
      version: 1, mode: 'enforce', phase: 'delivery', purpose: 'audit', round: 0, requestAttempt: 1,
      attempt: 2, role: 'review', reason, effects: 'none', repairs: 0, ms: 30,
    },
  });
  const view = await detailView(t, [
    genErr('pre_action', 'task_intent', 'budget_exceeded'),
    genErr('completion', 'completion_check', 'http_error'),
    genErr('completion', 'completion_check', 'timeout'),
    genErr('pre_action', 'task_intent', 'service_error'),
    genErr('completion', 'completion_check', 'invalid_verdict'),
    revErr('budget_exceeded'),
    revErr('http_error'),
  ]);

  const items = [...view.querySelectorAll('.trace-events li')].map(node => node.textContent);
  assert.match(items[0], /核对结论 · 异常.*生成额度不足.*操作意图复核.*操作前.*强制核对.*生成模型池/);
  assert.match(items[1], /核对结论 · 异常.*生成请求失败.*完成度核对.*任务完成核对.*强制核对.*生成模型池/);
  assert.match(items[2], /核对结论 · 异常.*核对超时.*完成度核对.*强制核对.*生成模型池/);
  assert.match(items[3], /核对结论 · 异常.*生成服务异常.*操作意图复核.*强制核对.*生成模型池/);
  assert.match(items[4], /核对结论 · 异常.*核对判定无效.*完成度核对.*强制核对.*生成模型池/);
  for (let i = 0; i < 5; i++) {
    assert.doesNotMatch(items[i], /审核额度不足|审核请求失败|审核超时|审核服务异常|审核判定无效|强制审核/);
  }
  // Historical / review-role events retain reviewer wording
  assert.match(items[5], /审核结论 · 异常.*审核额度不足.*首次审核.*交付前.*强制审核.*审核模型池/);
  assert.match(items[6], /审核结论 · 异常.*审核请求失败.*首次审核.*交付前.*强制审核.*审核模型池/);
});
