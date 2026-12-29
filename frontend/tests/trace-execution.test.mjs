import test from 'node:test';
import assert from 'node:assert/strict';
import { traces } from '../src/traces.js';
import { json, makeAttempt, setupView } from './execution-test-helpers.mjs';

test('管理台追踪详情展示阶段与逐次派发指标、显式缺失与用量冲突、实付美元与预计人民币分离', async t => {
  const ui = setupView(t);
  const traceId = '22222222-2222-4222-8222-222222222222';
  const payload = {
    id: traceId,
    started: 1766040000000,
    ended: 1766040002450,
    platform: 'web',
    slot: 'web',
    outcome: 'completed',
    truncated: false,
    events: [
      {
        id: `${traceId}:1`, at: 1766040000100, stage: 'model.response', status: 'received', tool: null, bodyStatus: 'expired',
        detail: {
          attempt: 1, purpose: 'answer', candidateId: 'ds-flash', protocol: 'chat', ms: 820, firstOutputMs: 210,
          estimatedCostCny: { currency: 'CNY', min: 4.02, max: 8.04, tier: 'range' },
        },
      },
      {
        id: `${traceId}:2`, at: 1766040001000, stage: 'web.progress', status: 'completed', tool: null, bodyStatus: 'not_captured',
        detail: { stepId: '1.2', kind: 'local_tool', ms: 18 },
      },
    ],
    execution: {
      attempts: [
        makeAttempt({
          attempt: 1, status: 'http_error', candidateId: 'openai-primary', protocol: 'responses',
          http: 503, requestedEffort: 'medium', sentEffort: 'medium', ms: 340,
        }),
        makeAttempt({
          attempt: 2, status: 'received', candidateId: 'ds-flash', protocol: 'chat',
          http: 200, requestedEffort: 'xhigh', sentEffort: 'high', reportedEffort: 'high',
          reasoningStatus: 'confirmed', ms: 820, firstOutputMs: 210, costUsd: 0.0025,
          estimatedCostCny: { currency: 'CNY', min: 4.02, max: 8.04, tier: 'range', provenance: { quotedOn: '2026-12-18' } },
          input_tokens: 1200, output_tokens: 300, total_tokens: 1500,
          cache_hit_tokens: 800, cache_miss_tokens: 400, reasoning_tokens: 120,
        }),
        makeAttempt({
          attempt: 3, stage: 'review', status: 'partial', candidateId: 'ds-flash', protocol: 'chat',
          purpose: 'audit', reportedEffort: 'low', reasoningStatus: 'mismatch', usageConflict: true,
          ms: 190, output_tokens: 24, reasoning_tokens: 8,
        }),
      ],
      stages: {
        generation: {
          attempts: 2,
          ms: { total: 1160, measured: 2 },
          costUsd: { total: 0.0025, measured: 1 },
          estimatedCostCny: { min: 4.02, max: 8.04, measured: 1 },
          input_tokens: { total: 1200, measured: 1 },
          output_tokens: { total: 300, measured: 1 },
          total_tokens: { total: 1500, measured: 1 },
          cache_hit_tokens: { total: 800, measured: 1 },
          cache_miss_tokens: { total: 400, measured: 1 },
          cache_write_tokens: { total: null, measured: 0 },
          reasoning_tokens: { total: 120, measured: 1 },
        },
        review: {
          attempts: 1,
          ms: { total: 190, measured: 1 },
          costUsd: { total: null, measured: 0 },
          estimatedCostCny: null,
          input_tokens: { total: null, measured: 0 },
          output_tokens: { total: 24, measured: 1 },
          total_tokens: { total: null, measured: 0 },
          cache_hit_tokens: { total: null, measured: 0 },
          cache_miss_tokens: { total: null, measured: 0 },
          cache_write_tokens: { total: null, measured: 0 },
          reasoning_tokens: { total: 8, measured: 1 },
        },
      },
      timing: {
        'tool.result': { ms: 18, measured: 1 },
        'reply.review': { ms: 195, measured: 1 },
      },
    },
  };

  globalThis.fetch = async path => {
    assert.equal(path, '/api/traces/' + traceId);
    return json(payload);
  };
  await traces(ui, new URLSearchParams({ trace: traceId }));

  const execEl = ui.view.querySelector('.trace-execution');
  assert.ok(execEl, 'execution summary block should render');
  assert.doesNotMatch(ui.view.textContent, /\[object Object\]/, 'nested object details must never render as [object Object]');

  const overviewText = execEl.querySelector('.trace-overview').textContent;
  assert.match(overviewText, /2\.45 s/);
  assert.match(overviewText, /3 次/);
  assert.match(overviewText, /\$0\.0025/);
  assert.match(overviewText, /预计费用（人民币）/);
  assert.match(overviewText, /¥4\.02 – ¥8\.04/);
  assert.match(overviewText, /已测 1\/3 次/);

  const genStage = execEl.querySelector('.trace-stage-card[data-stage="generation"]').textContent;
  assert.match(genStage, /2 次派发/);
  assert.match(genStage, /已测 1\/2 次/);
  assert.match(genStage, /800/);
  assert.match(genStage, /400/);

  const timingText = execEl.querySelector('.trace-timing-strip').textContent;
  assert.match(timingText, /本地工具/);
  assert.match(timingText, /18 ms/);
  assert.match(timingText, /回复审核/);

  const rows = execEl.querySelectorAll('.trace-attempts-table tbody tr');
  assert.equal(rows.length, 3);
  assert.match(rows[0].textContent, /HTTP 503/);
  assert.match(rows[0].textContent, /未提供/);
  assert.match(rows[1].textContent, /由 xhigh 映射/);
  assert.match(rows[1].textContent, /首字：210 ms/);
  assert.match(rows[1].textContent, /实付（美元）/);
  assert.match(rows[1].textContent, /预计费用（人民币）/);
  assert.match(rows[1].textContent, /2026-12-18/);
  assert.match(rows[2].textContent, /与请求不一致/);
  assert.match(rows[2].textContent, /用量冲突/);

  assert.match(ui.view.querySelector('.trace-events').textContent, /步骤 1\.2 · 本地工具/);
});

test('旧追踪或无模型派发的请求详情显示明确空态且不报错', async t => {
  const ui = setupView(t);
  const traceId = '33333333-3333-4333-8333-333333333333';
  globalThis.fetch = async () => json({
    id: traceId, started: 1766040000000, ended: 1766040000020, platform: 'qq', slot: 'qq-01',
    outcome: 'not_authorized', events: [], execution: { attempts: [], stages: {}, timing: {} },
  });
  await traces(ui, new URLSearchParams({ trace: traceId }));
  assert.match(ui.view.querySelector('.trace-exec-empty').textContent, /未记录模型派发与耗时明细/);
  assert.match(ui.view.textContent, /该请求尚无阶段记录/);
});

test('追踪详情覆盖 provider_default 与 unsupported 状态，且 403/503 错误清理加载态并交由外层处理', async t => {
  const ui = setupView(t);
  const traceId = '44444444-4444-4444-8444-444444444444';
  globalThis.fetch = async () => json({
    id: traceId, started: 1766040000000, ended: 1766040000500, platform: 'console', slot: 'console',
    outcome: 'failed', events: [],
    execution: {
      attempts: [
        makeAttempt({
          attempt: 1, stage: 'probe', status: 'http_error', candidateId: 'cand-x', protocol: 'responses',
          purpose: 'connection_test', http: 400, requestedEffort: 'max', sentEffort: 'max',
          reasoningStatus: 'unsupported', ms: 120,
        }),
        makeAttempt({
          attempt: 2, stage: 'probe', status: 'received', candidateId: 'cand-y', protocol: 'chat',
          purpose: 'connection_test', http: 200, requestedEffort: 'provider_default', sentEffort: null,
          reasoningStatus: 'provider_default', ms: 90, input_tokens: 10, output_tokens: 4, total_tokens: 14,
        }),
      ],
      stages: {},
      timing: {},
    },
  });
  await traces(ui, new URLSearchParams({ trace: traceId }));
  const rows = ui.view.querySelectorAll('.trace-attempts-table tbody tr');
  assert.equal(rows[0].querySelector('.trace-cell-reasoning .exec-badge').dataset.status, 'unsupported');
  assert.equal(rows[1].querySelector('.trace-cell-reasoning .exec-badge').dataset.status, 'provider_default');
  assert.match(rows[1].textContent, /省略参数/);

  for (const [status, message] of [[403, '无权查看请求追踪'], [503, '请求追踪数据暂不可用']]) {
    const failed = [];
    ui.view.replaceChildren();
    ui.fail = error => failed.push(error);
    globalThis.fetch = async () => json({ message }, status);
    await traces(ui, new URLSearchParams({ trace: traceId }));
    assert.equal(ui.view.querySelector('[role=status]'), null);
    assert.equal(failed.length, 1);
    assert.equal(failed[0].status, status);
    assert.equal(failed[0].message, message);
  }
});

test('追踪详情将 provider_error、cancelled、unsupported 与 mismatch 渲染为中文语义徽章而非英文代码', async t => {
  const ui = setupView(t);
  const traceId = '55555555-5555-4555-8555-555555555555';
  globalThis.fetch = async () => json({
    id: traceId, started: 1766040000000, ended: 1766040000900, platform: 'web', slot: 'web',
    outcome: 'failed',
    events: [
      {
        id: `${traceId}:1`, at: 1766040000100, stage: 'model.response', status: 'provider_error',
        tool: null, bodyStatus: 'not_captured', detail: { attempt: 1 },
      },
      {
        id: `${traceId}:2`, at: 1766040000500, stage: 'model.response', status: 'cancelled',
        tool: null, bodyStatus: 'not_captured', detail: { attempt: 2 },
      },
    ],
    execution: {
      attempts: [
        makeAttempt({
          attempt: 1, status: 'provider_error', candidateId: 'cand-a', protocol: 'responses',
          requestedEffort: 'max', sentEffort: 'max', reasoningStatus: 'unsupported', ms: 210,
        }),
        makeAttempt({
          attempt: 2, status: 'cancelled', candidateId: 'cand-b', protocol: 'chat',
          http: null, requestedEffort: 'low', sentEffort: 'low', reportedEffort: 'high',
          reasoningStatus: 'mismatch', ms: 430, firstOutputMs: 120,
        }),
      ],
      stages: {},
      timing: {},
    },
  });
  await traces(ui, new URLSearchParams({ trace: traceId }));
  const rows = ui.view.querySelectorAll('.trace-attempts-table tbody tr');
  const badge1 = rows[0].querySelector('.trace-cell-stage .exec-badge');
  const reason1 = rows[0].querySelector('.trace-cell-reasoning .exec-badge');
  assert.equal(badge1.textContent, '上游错误');
  assert.equal(badge1.dataset.tone, 'error');
  assert.equal(reason1.textContent, '上游不支持');
  assert.equal(reason1.dataset.tone, 'error');

  const badge2 = rows[1].querySelector('.trace-cell-stage .exec-badge');
  const reason2 = rows[1].querySelector('.trace-cell-reasoning .exec-badge');
  assert.equal(badge2.textContent, '已取消');
  assert.equal(badge2.dataset.tone, 'warn');
  assert.equal(reason2.textContent, '与请求不一致');
  assert.equal(reason2.dataset.tone, 'warn');

  const timelineText = ui.view.querySelector('.trace-events').textContent;
  assert.match(timelineText, /model\.response · 上游错误/);
  assert.match(timelineText, /model\.response · 已取消/);
  assert.doesNotMatch(ui.view.textContent, /provider_error|cancelled/);
});

test('截断的模型派发采用服务端全局汇总，并展示用途、协议回退、拒答、本地复用、知识库复核与审核判定中文标签', async t => {
  const ui = setupView(t);
  const traceId = '56565656-5656-4565-8565-565656565656';
  globalThis.fetch = async () => json({
    id: traceId, started: 1766040000000, ended: 1766040005000, platform: 'web', slot: 'web',
    outcome: 'NEEDS_KNOWLEDGE', truncated: true,
    events: [
      {
        id: `${traceId}:1`, at: 1766040000100, stage: 'model.request', status: 'submitted', tool: null, bodyStatus: 'not_captured',
        detail: { attempt: 1, requestAttempt: 4, purpose: 'tool_summary', protocolFallback: true },
      },
      {
        id: `${traceId}:2`, at: 1766040000200, stage: 'model.response', status: 'refused', tool: null, bodyStatus: 'not_captured',
        detail: { attempt: 1, requestAttempt: 4, purpose: 'tool_summary', protocolFallback: true, ms: 320 },
      },
      {
        id: `${traceId}:3`, at: 1766040000300, stage: 'tool.result', status: 'ok', tool: 'read_url', bodyStatus: 'not_captured',
        detail: { admission: 'reused', requestAttempt: 4 },
      },
      {
        id: `${traceId}:4`, at: 1766040000400, stage: 'knowledge.validation', status: 'unknown', tool: null, bodyStatus: 'not_captured',
        detail: { route: 'audit_recovery', phase: 'save', count: 2, supplemental: 1 },
      },
      {
        id: `${traceId}:5`, at: 1766040000500, stage: 'audit', status: 'NEEDS_KNOWLEDGE', tool: null, bodyStatus: 'not_captured',
        detail: { purpose: 'audit' },
      },
    ],
    execution: {
      requestAttempt: 4,
      attemptsTruncated: true,
      attempts: [
        makeAttempt({
          attempt: 1, stage: 'generation', status: 'refused', candidateId: 'cand-fb', protocol: 'chat',
          purpose: 'tool_summary', requestAttempt: 4, protocolFallback: true, http: 200, ms: 320,
        }),
        makeAttempt({
          attempt: 2, stage: 'review', status: 'received', candidateId: 'cand-fb', protocol: 'chat',
          purpose: 'audit', requestAttempt: 4, protocolFallback: false, http: 200, ms: 180, total_tokens: 100,
        }),
      ],
      stages: {
        generation: {
          attempts: 510,
          ms: { total: 42000, measured: 510 },
          costUsd: { total: 1.25, measured: 500 },
          estimatedCostCny: { min: 2.5, max: 5.0, measured: 500 },
          input_tokens: { total: 40000, measured: 505 },
          output_tokens: { total: 11000, measured: 505 },
          total_tokens: { total: 51000, measured: 505 },
          cache_hit_tokens: { total: 0, measured: 505 },
          cache_miss_tokens: { total: 40000, measured: 505 },
          cache_write_tokens: { total: null, measured: 0 },
          reasoning_tokens: { total: 0, measured: 505 },
        },
        review: {
          attempts: 10,
          ms: { total: 1800, measured: 10 },
          costUsd: { total: null, measured: 0 },
          estimatedCostCny: null,
          input_tokens: { total: 900, measured: 10 },
          output_tokens: { total: 100, measured: 10 },
          total_tokens: { total: 1000, measured: 10 },
          cache_hit_tokens: { total: null, measured: 0 },
          cache_miss_tokens: { total: null, measured: 0 },
          cache_write_tokens: { total: null, measured: 0 },
          reasoning_tokens: { total: null, measured: 0 },
        },
      },
      purposes: {
        tool_summary: {
          stage: 'generation', attempts: 510, statuses: { refused: 2, http_error: 8, received: 500 },
          protocolFallbacks: { total: 3, measured: 510 },
        },
        unknown: {
          stage: 'review', attempts: 10, statuses: { received: 10 },
          protocolFallbacks: { total: null, measured: 0 },
        },
      },
      timing: { 'knowledge.validation': { ms: 24, measured: 2 } },
      local: { admissions: { dispatched: 1, reused: 2, denied: 1, unknown: 3 }, statuses: { ok: 3, rejected: 1 } },
      knowledge: {
        retrieval: { explicit: { initial: { matched: 1 } }, handoff: { supplemental: { empty: 1 } } },
        validation: { audit_recovery: { save: { valid: 1 } }, unknown: { unknown: { unknown: 1 } } },
      },
      review: { audit: { NEEDS_KNOWLEDGE: 1, ALLOW: 1 } },
    },
  });

  await traces(ui, new URLSearchParams({ trace: traceId }));
  const text = ui.view.textContent;
  assert.match(ui.view.querySelector('h2').textContent, /需检索知识库/);
  const overview = ui.view.querySelector('.trace-overview').textContent;
  assert.match(overview, /请求尝试 #4/);
  assert.match(overview, /520 次/);
  assert.match(overview, /明细仅列前 2 项/);
  assert.match(overview, /52,000/);
  assert.match(overview, /已测 515\/520 次/);
  assert.match(overview, /\$1\.25/);
  assert.match(overview, /¥2\.50 – ¥5\.00/);

  const summaryCard = ui.view.querySelector('[data-purpose="tool_summary"]').textContent;
  assert.match(summaryCard, /工具总结/);
  assert.match(summaryCard, /模型拒答 2/);
  assert.match(summaryCard, /HTTP 失败 8/);
  assert.match(summaryCard, /协议回退/);
  assert.match(summaryCard, /3 次/);

  const unknownPurpose = ui.view.querySelector('[data-purpose="unknown"]').textContent;
  assert.match(unknownPurpose, /未标注用途/);
  assert.match(unknownPurpose, /协议回退未记录/);
  assert.doesNotMatch(unknownPurpose, /协议回退\s*0 次/);

  const localCard = ui.view.querySelector('[data-accounting="local"]').textContent;
  assert.match(localCard, /实际派发 1/);
  assert.match(localCard, /结果复用 2/);
  assert.match(localCard, /拒绝执行 1/);
  assert.match(localCard, /未知准入 3/);

  const kbCard = ui.view.querySelector('[data-accounting="knowledge"]').textContent;
  assert.match(kbCard, /检索 · 显式问答 · 首次检索/);
  assert.match(kbCard, /复核 · 审核补证 · 保存前/);
  assert.match(kbCard, /复核 · 未知来源 · 未知时机/);
  assert.match(kbCard, /未知状态 1/);

  assert.match(ui.view.querySelector('[data-accounting="review"]').textContent, /首次审核.*需检索知识库 1/);
  assert.match(ui.view.querySelector('.trace-timing-strip').textContent, /知识库原文复核/);
  assert.match(ui.view.querySelector('.trace-attempts-table tbody tr').textContent, /工具总结.*请求尝试 #4.*协议回退/);
  assert.match(text, /仅列前 2 \/ 520 项/);

  const timeline = ui.view.querySelector('.trace-events').textContent;
  assert.match(timeline, /model\.response · 模型拒答/);
  assert.match(timeline, /用途 工具总结/);
  assert.match(timeline, /协议回退 是/);
  assert.match(timeline, /准入 结果复用/);
  assert.match(timeline, /knowledge\.validation · 未知状态/);
  assert.match(timeline, /来源 审核补证 · 复核时机 保存前 · 片段数 2 · 补充片段 1/);
  assert.match(timeline, /audit · 需检索知识库/);
  assert.doesNotMatch(text, /tool_summary|protocolFallback|requestAttempt|audit_recovery|NEEDS_KNOWLEDGE/);
});

test('截断但缺少阶段汇总时不以局部列表充当全局总数，仅含核算记录的追踪不误判为空态', async t => {
  const ui = setupView(t);
  const traceId = '57575757-5757-4575-8575-575757575757';
  globalThis.fetch = async () => json({
    id: traceId, started: 1766040000000, ended: 1766040000500, platform: 'web', slot: 'web',
    outcome: 'ended', events: [],
    execution: {
      attemptsTruncated: true,
      attempts: [makeAttempt({ attempt: 1, total_tokens: 99 })],
      stages: {},
      timing: {},
      local: { admissions: { reused: 1 }, statuses: { ok: 1 } },
    },
  });
  await traces(ui, new URLSearchParams({ trace: traceId }));
  const overview = ui.view.querySelector('.trace-overview').textContent;
  assert.match(overview, /超过 1 次/);
  assert.match(overview, /明细已截断，未返回全局汇总/);
  assert.doesNotMatch(overview, /\b99\b/);
  assert.equal(ui.view.querySelector('.trace-exec-empty'), null);
  assert.match(ui.view.querySelector('[data-accounting="local"]').textContent, /结果复用 1/);
});
