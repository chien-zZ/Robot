import { element as el } from './ui.js';
import {
  ATTEMPT_STATUS_LABELS,
  ATTEMPT_STATUS_TONES,
  KNOWLEDGE_PHASE_LABELS,
  KNOWLEDGE_ROUTE_LABELS,
  KNOWLEDGE_SOURCE_LABELS,
  LOCAL_ADMISSION_LABELS,
  PROTOCOL_LABELS,
  PURPOSE_LABELS,
  STAGE_LABELS,
  TIMING_LABELS,
  effortLabel,
  formatCnyAmount,
  formatCnyEstimate,
  formatMs,
  formatTokenCount,
  formatUsd,
  isNonNegativeNumber,
  isTokenCount,
  knownLabel,
  labelOf,
  partialSuffix,
  reasoningStatusInfo,
  recordedEffort,
  reportedEffortDisplay,
  sentEffortDisplay,
} from './execution-format.js';
import { renderAccountingCards, renderPurposes } from './trace-accounting-view.js';
import {
  checks, effects, isReviewAttempt, isReviewEvent, phases, reviewModeLabel, reviewReasonLabel, roles,
} from './review-format.js';
import { formatMcpEventSummary, renderMcpExecution } from './trace-mcp-view.js';

const STAGE_ORDER = ['generation', 'search', 'review', 'decision', 'probe', 'model'];

function formatAggTokens(metric, attempts) {
  if (!metric || !metric.measured || !isTokenCount(metric.total)) return '未提供';
  return `${formatTokenCount(metric.total)}${partialSuffix(metric.measured, attempts)}`;
}

function formatAggMs(metric, attempts) {
  if (!metric || !metric.measured || !isNonNegativeNumber(metric.total)) return '未测得';
  return `${formatMs(metric.total)}${partialSuffix(metric.measured, attempts)}`;
}

function formatAggUsd(metric, attempts) {
  if (!metric || !metric.measured || !isNonNegativeNumber(metric.total)) return '未提供';
  return `${formatUsd(metric.total)}${partialSuffix(metric.measured, attempts)}`;
}

function formatAggCny(metric, attempts) {
  if (!metric || !metric.measured || !isNonNegativeNumber(metric.min) || !isNonNegativeNumber(metric.max)) {
    return '未提供';
  }
  const range = metric.min === metric.max
    ? formatCnyAmount(metric.min)
    : `${formatCnyAmount(metric.min)} – ${formatCnyAmount(metric.max)}`;
  return `${range}${partialSuffix(metric.measured, attempts)}`;
}

function sumMetricAcrossAttempts(attempts, key, validator) {
  const measured = attempts.map(item => item[key]).filter(validator);
  return {
    total: measured.length ? measured.reduce((sum, value) => sum + value, 0) : null,
    measured: measured.length,
  };
}

function sumCnyAcrossAttempts(attempts) {
  const estimates = attempts.map(item => item.estimatedCostCny).filter(
    est => est && isNonNegativeNumber(est.min) && isNonNegativeNumber(est.max),
  );
  if (!estimates.length) return null;
  return {
    min: estimates.reduce((sum, item) => sum + item.min, 0),
    max: estimates.reduce((sum, item) => sum + item.max, 0),
    measured: estimates.length,
  };
}

function summarizeModelTotals(stages, attempts, truncated) {
  const stageList = Object.values(stages || {}).filter(item => item && isTokenCount(item.attempts));
  if (stageList.length) {
    const sumMetric = (key, valid) => stageList.reduce((acc, s) => {
      const m = s[key];
      if (m && isTokenCount(m.measured) && m.measured > 0 && valid(m.total)) {
        acc.total = (acc.total ?? 0) + m.total;
        acc.measured += m.measured;
      }
      return acc;
    }, { total: null, measured: 0 });
    const cny = stageList.reduce((acc, s) => {
      const e = s.estimatedCostCny;
      if (e && isTokenCount(e.measured) && e.measured > 0 && isNonNegativeNumber(e.min) && isNonNegativeNumber(e.max)) {
        return { min: (acc?.min ?? 0) + e.min, max: (acc?.max ?? 0) + e.max, measured: (acc?.measured ?? 0) + e.measured };
      }
      return acc;
    }, null);
    return {
      totalAttempts: stageList.reduce((sum, item) => sum + item.attempts, 0),
      truncatedUnknown: false,
      totalTokens: sumMetric('total_tokens', isTokenCount),
      inputTokens: sumMetric('input_tokens', isTokenCount),
      outputTokens: sumMetric('output_tokens', isTokenCount),
      usd: sumMetric('costUsd', isNonNegativeNumber),
      cny,
    };
  }
  if (truncated) {
    const empty = { total: null, measured: 0 };
    return {
      totalAttempts: null, truncatedUnknown: true,
      totalTokens: empty, inputTokens: empty, outputTokens: empty, usd: empty, cny: null,
    };
  }
  return {
    totalAttempts: attempts.length,
    truncatedUnknown: false,
    totalTokens: sumMetricAcrossAttempts(attempts, 'total_tokens', isTokenCount),
    inputTokens: sumMetricAcrossAttempts(attempts, 'input_tokens', isTokenCount),
    outputTokens: sumMetricAcrossAttempts(attempts, 'output_tokens', isTokenCount),
    usd: sumMetricAcrossAttempts(attempts, 'costUsd', isNonNegativeNumber),
    cny: sumCnyAcrossAttempts(attempts),
  };
}

function makeStatCard(label, value, sub = '') {
  const card = el('div', null, 'trace-stat-card');
  card.append(el('span', label, 'trace-stat-label'), el('strong', value, 'trace-stat-value'));
  if (sub) card.append(el('small', sub, 'trace-stat-sub'));
  return card;
}

function renderOverview(request, execution, attempts, stages) {
  const strip = el('div', null, 'trace-overview');
  const truncated = execution?.attemptsTruncated === true;
  const summary = summarizeModelTotals(stages, attempts, truncated);
  const elapsed = isNonNegativeNumber(request.ended) && isNonNegativeNumber(request.started)
    ? formatMs(Math.max(0, request.ended - request.started))
    : '进行中';
  const reqAttemptNote = isTokenCount(execution?.requestAttempt) && execution.requestAttempt > 0
    ? `请求尝试 #${execution.requestAttempt} · `
    : '';
  strip.append(makeStatCard('请求总耗时', elapsed, `${reqAttemptNote}${request.ended == null ? '等待结束' : '端到端时长'}`));

  const dispatchVal = summary.truncatedUnknown ? `超过 ${attempts.length} 次` : `${summary.totalAttempts} 次`;
  const dispatchSub = summary.truncatedUnknown
    ? '明细已截断，全局总数未提供'
    : truncated
      ? `含失败、重试与审核 · 明细仅列前 ${attempts.length} 项`
      : summary.totalAttempts ? '含失败、重试与审核' : '无模型派发';
  strip.append(makeStatCard('模型派发', dispatchVal, dispatchSub));

  const { totalAttempts, totalTokens, inputTokens, outputTokens, usd, cny } = summary;
  const tokenSub = summary.truncatedUnknown
    ? '明细已截断，未返回全局汇总'
    : inputTokens.measured || outputTokens.measured
      ? `输入 ${formatTokenCount(inputTokens.total)} · 输出 ${formatTokenCount(outputTokens.total)}`
      : '上游未返回用量';
  strip.append(makeStatCard(
    '总 Token（已测）',
    totalTokens.measured ? formatTokenCount(totalTokens.total) : '未提供',
    totalTokens.measured && totalAttempts && totalTokens.measured < totalAttempts
      ? `已测 ${totalTokens.measured}/${totalAttempts} 次 · ${tokenSub}`
      : tokenSub,
  ));

  strip.append(makeStatCard(
    '实付费用（美元）',
    usd.measured ? formatUsd(usd.total) : '未提供',
    usd.measured ? `上游账单${partialSuffix(usd.measured, totalAttempts)}` : '上游未提供美元账单',
  ));

  const cnyValue = cny
    ? (cny.min === cny.max ? formatCnyAmount(cny.min) : `${formatCnyAmount(cny.min)} – ${formatCnyAmount(cny.max)}`)
    : '未提供';
  strip.append(makeStatCard(
    '预计费用（人民币）',
    cnyValue,
    cny ? `按官方公开费率估算${partialSuffix(cny.measured, totalAttempts)}` : '不满足估算条件或用量缺失',
  ));
  return { strip, totalAttempts };
}

function addStageMetric(list, term, value) {
  const row = el('div', null, 'trace-stage-metric');
  row.append(el('dt', term), el('dd', value));
  list.append(row);
}

function renderStages(stagesObj) {
  const keys = Object.keys(stagesObj || {});
  if (!keys.length) return null;
  const ordered = [
    ...STAGE_ORDER.filter(key => keys.includes(key)),
    ...keys.filter(key => !STAGE_ORDER.includes(key)),
  ];
  const section = el('section', null, 'trace-exec-block');
  section.append(el('h3', '阶段汇总', 'trace-exec-heading'));
  const grid = el('div', null, 'trace-stage-grid');
  for (const key of ordered) {
    const stage = stagesObj[key];
    if (!stage) continue;
    const card = el('article', null, 'trace-stage-card');
    card.dataset.stage = key;
    const head = el('header', null, 'trace-stage-head');
    head.append(
      el('h4', labelOf(STAGE_LABELS, key)),
      el('span', `${stage.attempts ?? 0} 次派发`, 'exec-meta-pill'),
    );
    const metrics = el('dl', null, 'trace-stage-metrics');
    addStageMetric(metrics, '模型耗时', formatAggMs(stage.ms, stage.attempts));
    addStageMetric(metrics, '总 Token', formatAggTokens(stage.total_tokens, stage.attempts));
    addStageMetric(metrics, '输入 / 输出',
      `${formatAggTokens(stage.input_tokens, stage.attempts)} / ${formatAggTokens(stage.output_tokens, stage.attempts)}`);
    addStageMetric(metrics, '缓存命中 / 未命中',
      `${formatAggTokens(stage.cache_hit_tokens, stage.attempts)} / ${formatAggTokens(stage.cache_miss_tokens, stage.attempts)}`);
    if (stage.cache_write_tokens?.measured > 0) {
      addStageMetric(metrics, '缓存写入', formatAggTokens(stage.cache_write_tokens, stage.attempts));
    }
    addStageMetric(metrics, '推理 Token（含于输出）', formatAggTokens(stage.reasoning_tokens, stage.attempts));
    if (stage.costUsd?.measured > 0) {
      addStageMetric(metrics, '实付费用（美元）', formatAggUsd(stage.costUsd, stage.attempts));
    }
    if (stage.estimatedCostCny?.measured > 0) {
      addStageMetric(metrics, '预计费用（人民币）', formatAggCny(stage.estimatedCostCny, stage.attempts));
    }
    card.append(head, metrics);
    grid.append(card);
  }
  section.append(grid);
  return section;
}

function renderTiming(timing) {
  const entries = Object.entries(timing || {}).filter(([, value]) => value && isNonNegativeNumber(value.ms));
  if (!entries.length) return null;
  const section = el('section', null, 'trace-exec-block');
  section.append(el('h3', '工具与非模型阶段耗时', 'trace-exec-heading'));
  const list = el('div', null, 'trace-timing-strip');
  for (const [key, value] of entries) {
    const item = el('div', null, 'trace-timing-item');
    item.append(
      el('span', labelOf(TIMING_LABELS, key), 'trace-timing-name'),
      el('strong', formatMs(value.ms), 'trace-timing-ms'),
      el('small', `${value.measured ?? 0} 次记录`, 'trace-timing-count'),
    );
    list.append(item);
  }
  section.append(list, el('p', '不同阶段之间可能存在嵌套重叠，耗时不可直接相加作为端到端总耗时。', 'trace-exec-footnote'));
  return section;
}

function renderAttemptReasoningCell(item) {
  const cell = el('td', null, 'trace-cell-reasoning');
  cell.dataset.label = '推理强度';
  const info = reasoningStatusInfo(item.reasoningStatus);
  if (info) {
    const badge = el('span', info.label, 'exec-badge');
    badge.dataset.tone = info.tone;
    badge.dataset.status = item.reasoningStatus;
    cell.append(badge);
  } else {
    cell.append(el('span', '未记录', 'trace-cell-muted'));
  }
  const lines = el('div', null, 'trace-cell-lines');
  const requested = recordedEffort(item.requestedEffort);
  lines.append(
    el('small', `请求：${effortLabel(requested)}`),
    el('small', `发送：${sentEffortDisplay(requested, recordedEffort(item.sentEffort))}`),
    el('small', `回报：${reportedEffortDisplay(recordedEffort(item.reportedEffort))}`),
  );
  cell.append(lines);
  return cell;
}

function renderAttemptUsageCell(item) {
  const cell = el('td', null, 'trace-cell-usage');
  cell.dataset.label = 'Token 用量';
  const top = el('div', null, 'trace-cell-top');
  top.append(el('strong', `总计 ${formatTokenCount(item.total_tokens)}`));
  if (item.usageConflict) {
    const badge = el('span', '用量冲突', 'exec-badge');
    badge.dataset.tone = 'warn';
    top.append(badge);
  }
  const lines = el('div', null, 'trace-cell-lines');
  lines.append(
    el('small', `输入 ${formatTokenCount(item.input_tokens)} · 输出 ${formatTokenCount(item.output_tokens)}`),
    el('small', `缓存命中 ${formatTokenCount(item.cache_hit_tokens)} · 未命中 ${formatTokenCount(item.cache_miss_tokens)}`),
  );
  if (isTokenCount(item.cache_write_tokens)) {
    lines.append(el('small', `缓存写入 ${formatTokenCount(item.cache_write_tokens)}`));
  }
  lines.append(el('small', `推理 ${formatTokenCount(item.reasoning_tokens)}（含于输出）`));
  cell.append(top, lines);
  return cell;
}

function renderAttemptCostCell(item) {
  const cell = el('td', null, 'trace-cell-cost');
  cell.dataset.label = '费用';
  const hasUsd = isNonNegativeNumber(item.costUsd);
  const cny = formatCnyEstimate(item.estimatedCostCny);
  if (!hasUsd && !cny) {
    cell.append(el('span', '未提供', 'trace-cell-muted'));
    return cell;
  }
  const lines = el('div', null, 'trace-cell-lines');
  if (hasUsd) {
    const usdRow = el('div', null, 'trace-cost-line');
    usdRow.append(el('small', '实付（美元）'), el('strong', formatUsd(item.costUsd)));
    lines.append(usdRow);
  }
  if (cny) {
    const cnyRow = el('div', null, 'trace-cost-line');
    cnyRow.append(el('small', '预计费用（人民币）'), el('strong', cny.valueText));
    lines.append(cnyRow);
    const quotedOn = cny.provenance?.quotedOn;
    const meta = [cny.tierLabel, typeof quotedOn === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(quotedOn) ? `费率核对 ${quotedOn}` : ''].filter(Boolean);
    if (meta.length) lines.append(el('small', meta.join(' · ')));
  }
  cell.append(lines);
  return cell;
}

function renderAttemptRow(item) {
  const tr = el('tr');
  const attempt = isTokenCount(item.attempt) && item.attempt > 0 ? item.attempt : null;
  if (attempt) tr.dataset.attempt = String(attempt);

  const stageCell = el('td', null, 'trace-cell-stage');
  stageCell.dataset.label = '派发与阶段';
  const titleRow = el('div', null, 'trace-cell-top');
  titleRow.append(el('strong', (attempt ? `#${attempt} ` : '') + knownLabel(STAGE_LABELS, item.stage)));
  const statusBadge = el('span', knownLabel(ATTEMPT_STATUS_LABELS, item.status, '未知'), 'exec-badge');
  statusBadge.dataset.tone = knownLabel(ATTEMPT_STATUS_TONES, item.status, 'neutral');
  titleRow.append(statusBadge);
  const stageMeta = [];
  if (item.purpose) stageMeta.push(knownLabel(PURPOSE_LABELS, item.purpose, '未标注用途'));
  if (roles.has(item.role)) stageMeta.push(roles.get(item.role));
  if (Number.isInteger(item.http)) stageMeta.push(`HTTP ${item.http}`);
  if (isTokenCount(item.requestAttempt) && item.requestAttempt > 0) stageMeta.push(`请求尝试 #${item.requestAttempt}`);
  stageCell.append(titleRow);
  if (stageMeta.length) stageCell.append(el('small', stageMeta.join(' · ')));

  const candCell = el('td', null, 'trace-cell-candidate');
  candCell.dataset.label = '候选与协议';
  candCell.append(
    el('span', isReviewAttempt(item) ? '候选已隐藏' : item.candidateId || '未记录', 'mono'),
    el('small', knownLabel(PROTOCOL_LABELS, item.protocol)),
  );
  if (item.protocolFallback === true) {
    const fbBadge = el('span', '协议回退', 'exec-badge');
    fbBadge.dataset.tone = 'warn';
    candCell.append(fbBadge);
  }

  const timeCell = el('td', null, 'trace-cell-latency');
  timeCell.dataset.label = '耗时';
  timeCell.append(
    el('strong', formatMs(item.ms)),
    el('small', `首字：${formatMs(item.firstOutputMs)}`),
  );

  tr.append(
    stageCell,
    candCell,
    renderAttemptReasoningCell(item),
    timeCell,
    renderAttemptUsageCell(item),
    renderAttemptCostCell(item),
  );
  return tr;
}

function renderAttemptsTable(attempts, totalAttempts, truncated) {
  if (!attempts.length) return null;
  const section = el('section', null, 'trace-exec-block');
  const headRow = el('div', null, 'trace-mcp-section-head');
  headRow.append(el('h3', '逐次派发明细', 'trace-exec-heading'));
  if (truncated) {
    const badge = el('span', `仅列前 ${attempts.length}${totalAttempts != null ? ` / ${totalAttempts}` : ''} 项`, 'exec-badge');
    badge.dataset.tone = 'warn';
    headRow.append(badge);
  }
  section.append(headRow);
  const wrap = el('div', null, 'trace-attempts-wrap');
  const table = el('table', null, 'trace-attempts-table');
  const head = el('tr');
  for (const heading of ['派发与阶段', '候选与协议', '推理强度', '耗时', 'Token 用量', '费用']) {
    const th = el('th', heading);
    th.scope = 'col';
    head.append(th);
  }
  table.append(el('thead'));
  table.tHead.append(head);
  const tbody = table.createTBody();
  for (const item of attempts) tbody.append(renderAttemptRow(item));
  wrap.append(table);
  section.append(wrap);
  if (truncated) {
    section.append(el('p', '派发明细最多返回前 500 项，上方概览、阶段与用途汇总已统计全部记录。', 'trace-exec-footnote'));
  }
  return section;
}

export function renderTraceExecution(request) {
  const execution = request?.execution;
  const attempts = Array.isArray(execution?.attempts) ? execution.attempts : [];
  const stages = execution?.stages && typeof execution.stages === 'object' ? execution.stages : {};
  const timing = execution?.timing && typeof execution.timing === 'object' ? execution.timing : {};
  const mcp = execution?.mcp && typeof execution.mcp === 'object' ? execution.mcp : null;
  const container = el('div', null, 'trace-execution');

  const { strip: overviewNode, totalAttempts } = renderOverview(request, execution, attempts, stages);
  const stagesNode = renderStages(stages);
  const purposesNode = renderPurposes(execution?.purposes);
  const acctNode = renderAccountingCards(execution, request?.events);
  const timingNode = renderTiming(timing);
  const mcpNode = renderMcpExecution(mcp);
  const attemptsNode = renderAttemptsTable(attempts, totalAttempts, execution?.attemptsTruncated === true);

  container.append(overviewNode);
  const blocks = [stagesNode, purposesNode, acctNode, timingNode, mcpNode, attemptsNode].filter(Boolean);
  if (!blocks.length) {
    container.append(el('p', '本次请求未记录模型派发与耗时明细。', 'trace-exec-empty'));
    return container;
  }
  container.append(...blocks);
  return container;
}

const PROGRESS_KIND_LABELS = {
  generation: '生成回答',
  local_tool: '本地工具',
  external_tool: '外部工具',
  external_retry: '外部重试',
  retrieval: '知识库检索',
  search: '联网搜索',
  review: '安全审核',
};

function formatDetailField(event, key, value) {
  if (key === 'estimatedCostCny' && typeof value === 'object') {
    const est = formatCnyEstimate(value);
    return est ? `预计费用（人民币） ${est.valueText}` : null;
  }
  if (key === 'stepId') return `步骤 ${value}`;
  if (key === 'kind' && event.stage === 'web.progress') return labelOf(PROGRESS_KIND_LABELS, value);
  if (key === 'requestAttempt' && isTokenCount(value) && value > 0) return `请求尝试 #${value}`;
  if (key === 'purpose') return `用途 ${knownLabel(PURPOSE_LABELS, value, '未标注用途')}`;
  if (key === 'role') return roles.get(value);
  if (key === 'protocolFallback' && typeof value === 'boolean') return `协议回退 ${value ? '是' : '否'}`;
  if (key === 'admission' && event.stage === 'tool.result') return `准入 ${labelOf(LOCAL_ADMISSION_LABELS, value, '未知准入')}`;
  if (key === 'externalTool' && value === true) return '外部工具';
  if (event.stage.startsWith('knowledge.')) {
    if (key === 'route') return `来源 ${labelOf(KNOWLEDGE_ROUTE_LABELS, value, '未知来源')}`;
    if (key === 'source') return `检索阶段 ${labelOf(KNOWLEDGE_SOURCE_LABELS, value, '未知阶段')}`;
    if (key === 'phase') return `复核时机 ${labelOf(KNOWLEDGE_PHASE_LABELS, value, '未知时机')}`;
    if (['count', 'added', 'supplemental'].includes(key) && isTokenCount(value)) {
      const prefix = key === 'added' ? '新增片段' : key === 'supplemental' ? '补充片段' : '片段数';
      return `${prefix} ${value}`;
    }
  }
  return typeof value === 'object' ? `${key} ${JSON.stringify(value)}` : `${key} ${value}`;
}

function reviewDetails({ stage, detail }) {
  if (!detail) return [];
  const fields = [];
  if (stage === 'review.check') {
    fields.push(checks.get(detail.check) ?? (detail.role === 'generation' ? '未标注核对项' : '未标注审核项'));
  }
  if (detail.reason != null) fields.push(reviewReasonLabel(detail) ?? '原因未记录');
  if (stage === 'review.result') {
    if (effects.has(detail.effects)) fields.push(effects.get(detail.effects));
    if ([0, 1].includes(detail.repairs)) fields.push(`已修正 ${detail.repairs} 次`);
  }
  const purpose = knownLabel(PURPOSE_LABELS, detail.purpose, '');
  if (purpose) fields.push(purpose);
  else if ([0, 1].includes(detail.round)) fields.push(detail.round ? '修正稿' : '首稿');
  if (phases.has(detail.phase)) fields.push(phases.get(detail.phase));
  const modeText = reviewModeLabel(detail);
  if (modeText) fields.push(modeText);
  if (roles.has(detail.role)) fields.push(roles.get(detail.role));
  if (isTokenCount(detail.requestAttempt) && detail.requestAttempt > 0) fields.push(`请求尝试 #${detail.requestAttempt}`);
  if (isTokenCount(detail.attempt) && detail.attempt > 0) fields.push(`模型派发 #${detail.attempt}`);
  if (detail.attempt === null) fields.push('未派发模型');
  if (isTokenCount(detail.ms)) fields.push(formatMs(detail.ms));
  if (detail.ms === null) fields.push('耗时未测得');
  if (Number.isInteger(detail.http) && detail.http >= 100 && detail.http <= 599) fields.push(`HTTP ${detail.http}`);
  if (detail.protocolFallback === true) fields.push('协议回退');
  return fields;
}

export function formatTraceEventDetails(event) {
  if (isReviewEvent(event)) return reviewDetails(event);
  const details = [];
  if (event.tool) details.push(event.tool);
  for (const [key, value] of Object.entries(event.detail || {})) {
    if (value == null) continue;
    if (key === 'mcp' && typeof value === 'object') {
      details.push(...formatMcpEventSummary(value));
      continue;
    }
    const text = formatDetailField(event, key, value);
    if (text) details.push(text);
  }
  return details;
}
