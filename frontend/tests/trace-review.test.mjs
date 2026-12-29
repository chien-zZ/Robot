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
  assert.match(format({ attempt: null, ms: null, mode: 'off', reason: 'off' }), /本次关闭.*跳过语义审核.*未派发模型.*耗时未测得/);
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
  assert.match(summary.textContent, /操作意图审核通过 1拒绝 1/);
  assert.match(summary.textContent, /完成度审核已跳过 1/);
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
