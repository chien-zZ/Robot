import { element as el } from './ui.js';
import {
  MCP_QUEUE_STATUS_LABELS,
  MCP_SETTLEMENT_LABELS,
  MCP_STAGE_LABELS,
  MCP_STAGE_ORDER,
  MCP_STATUS_LABELS,
  MCP_STATUS_TONES,
  formatMs,
  isNonNegativeNumber,
  isTokenCount,
  labelOf,
} from './execution-format.js';
import { countBadges } from './trace-accounting-view.js';

const MCP_COUNT_FIELDS = [
  ['requests', 'POST'],
  ['businessRequests', '业务提交'],
  ['handshakeRequests', '握手通知'],
  ['initializations', '初始化'],
  ['connections', '新建连接'],
  ['socketReuses', '套接字复用'],
];

function statusLabel(status, queueTimeout = false) {
  if (status === 'timeout' && queueTimeout === true) return '本地排队超时';
  if (!status) return '未知';
  return Object.hasOwn(MCP_STATUS_LABELS, status) ? MCP_STATUS_LABELS[status] : String(status);
}

function statusTone(status, queueTimeout = false) {
  if (status === 'timeout' && queueTimeout === true) return 'warn';
  return Object.hasOwn(MCP_STATUS_TONES, status) ? MCP_STATUS_TONES[status] : 'neutral';
}

function isLegacyAttempt(item) {
  if (!item || typeof item !== 'object') return true;
  if (typeof item.sessionReused === 'boolean' || typeof item.stateful === 'boolean' || typeof item.queueTimeout === 'boolean') {
    return false;
  }
  if (item.charged === null || isTokenCount(item.charged)
    || typeof item.queueStatus === 'string' || typeof item.settlement === 'string') {
    return false;
  }
  if (Array.isArray(item.skipped) && item.skipped.length > 0) return false;
  for (const key of MCP_STAGE_ORDER) {
    if (isNonNegativeNumber(item[key])) return false;
  }
  for (const [key] of MCP_COUNT_FIELDS) {
    if (isTokenCount(item[key])) return false;
  }
  return true;
}

function hasMeasuredNewTotals(totals) {
  return ['requests', 'sessionReuses', 'businessRequests', 'handshakeRequests', 'charged', 'retries']
    .some(key => (totals?.[key]?.measured ?? 0) > 0);
}

function partialNote(measured, total) {
  if (!total || measured >= total) return '';
  return `已测 ${measured}/${total} 次`;
}

function skippedCountsByStage(attempts) {
  const counts = new Map();
  for (const item of attempts) {
    if (!Array.isArray(item.skipped)) continue;
    for (const key of item.skipped) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return counts;
}

function reuseVerdict(totals, attempts) {
  const hasNewMetrics = attempts.some(item => !isLegacyAttempt(item)) || hasMeasuredNewTotals(totals);
  if (!hasNewMetrics) return { label: '旧版记录（无阶段明细）', tone: 'neutral' };
  const socketHit = (totals?.socketReuses?.total ?? 0) > 0;
  const sessionHit = (totals?.sessionReuses?.total ?? 0) > 0;
  if (socketHit && sessionHit) return { label: '已复用连接与会话', tone: 'success' };
  if (socketHit) return { label: '已复用 HTTPS 连接', tone: 'success' };
  if (sessionHit) return { label: '已复用 MCP 会话', tone: 'success' };
  return { label: '未发生复用', tone: 'neutral' };
}

function addSummaryMetric(list, label, value, sub = '', state = '') {
  const row = el('div', null, 'trace-mcp-metric');
  if (state) row.dataset.state = state;
  row.append(el('dt', label), el('dd', value));
  if (sub) row.append(el('small', sub, 'trace-mcp-metric-sub'));
  list.append(row);
}

function formatTotalCount(metric, totalAttempts) {
  if (!metric || !metric.measured || !isTokenCount(metric.total)) {
    return { value: '未测得', sub: '', state: 'unavailable' };
  }
  return {
    value: `${metric.total} 次`,
    sub: partialNote(metric.measured, totalAttempts),
    state: 'measured',
  };
}

function formatSessionReuseTotal(metric, totalAttempts) {
  if (!metric || !metric.measured || !isTokenCount(metric.total)) {
    return { value: '未测得', sub: '', state: 'unavailable' };
  }
  return {
    value: `${metric.total} / ${metric.measured} 次`,
    sub: metric.measured < totalAttempts ? `已测 ${metric.measured}/${totalAttempts} 次` : '已提交业务调用',
    state: metric.total > 0 ? 'reused' : 'measured',
  };
}

function formatChargedTotal(metric, totalAttempts, unknownCharges) {
  if (metric?.measured > 0 && isTokenCount(metric.total)) {
    const sub = unknownCharges > 0
      ? `已测 ${metric.measured}/${totalAttempts} 次 · 未知计次 ${unknownCharges} 次`
      : partialNote(metric.measured, totalAttempts);
    return { value: `${metric.total} 次`, sub, state: unknownCharges > 0 ? 'warn' : 'measured' };
  }
  if (unknownCharges > 0) {
    return { value: '未知', sub: `未知计次 ${unknownCharges} 次`, state: 'warn' };
  }
  return { value: '未测得', sub: '', state: 'unavailable' };
}

function renderReuseTotalsCard(totals, totalAttempts, unknownCharges) {
  const card = el('article', null, 'trace-mcp-card');
  card.append(el('h4', '连接、计次与复用汇总', 'trace-mcp-card-title'));
  const dl = el('dl', null, 'trace-mcp-counts-grid');
  const msMetric = totals?.ms;
  const msValue = msMetric?.measured && isNonNegativeNumber(msMetric.total) ? formatMs(msMetric.total) : '未测得';
  addSummaryMetric(dl, '尝试总耗时', msValue, msMetric?.measured ? partialNote(msMetric.measured, totalAttempts) : '',
    msMetric?.measured ? 'measured' : 'unavailable');
  for (const [key, label] of [
    ['requests', 'HTTPS POST'],
    ['initializations', 'MCP 初始化'],
    ['connections', '新建 TCP 连接'],
    ['socketReuses', '套接字复用'],
  ]) {
    const info = formatTotalCount(totals?.[key], totalAttempts);
    addSummaryMetric(dl, label, info.value, info.sub, info.state);
  }
  const sessionInfo = formatSessionReuseTotal(totals?.sessionReuses, totalAttempts);
  addSummaryMetric(dl, '会话复用', sessionInfo.value, sessionInfo.sub, sessionInfo.state);

  const hasAccounting = unknownCharges > 0
    || ['businessRequests', 'handshakeRequests', 'charged', 'retries'].some(k => Object.hasOwn(totals || {}, k));
  if (hasAccounting) {
    for (const [key, label] of [['businessRequests', '业务提交'], ['handshakeRequests', '握手与通知']]) {
      const info = formatTotalCount(totals?.[key], totalAttempts);
      addSummaryMetric(dl, label, info.value, info.sub, info.state);
    }
    const charged = formatChargedTotal(totals?.charged, totalAttempts, unknownCharges);
    addSummaryMetric(dl, '已确认计次', charged.value, charged.sub, charged.state);
    if (Object.hasOwn(totals || {}, 'retries')) {
      const retries = formatTotalCount(totals.retries, totalAttempts);
      addSummaryMetric(dl, '重试尝试', retries.value, retries.sub, retries.state);
    }
  }
  card.append(dl);
  return card;
}

function renderStageTotalsCard(totals, totalAttempts, skippedMap, truncated, visibleCount) {
  const card = el('article', null, 'trace-mcp-card');
  card.append(el('h4', '分阶段耗时汇总（已测样本）', 'trace-mcp-card-title'));
  const dl = el('dl', null, 'trace-mcp-stages-grid');
  for (const key of MCP_STAGE_ORDER) {
    const metric = totals?.[key];
    const skippedCount = skippedMap.get(key) ?? 0;
    const skipNote = skippedCount > 0
      ? (truncated ? `前 ${visibleCount} 项跳过 ${skippedCount} 次` : `跳过 ${skippedCount} 次`)
      : '';
    if (metric?.measured > 0 && isNonNegativeNumber(metric.total)) {
      const notes = [partialNote(metric.measured, totalAttempts), skipNote].filter(Boolean);
      addSummaryMetric(dl, MCP_STAGE_LABELS[key], formatMs(metric.total), notes.join(' · '), 'measured');
    } else if (skippedCount > 0) {
      const sub = truncated ? `前 ${visibleCount} 项跳过 ${skippedCount} 次` : `跳过 ${skippedCount}/${totalAttempts} 次`;
      addSummaryMetric(dl, MCP_STAGE_LABELS[key], '复用跳过', sub, 'skipped');
    } else {
      addSummaryMetric(dl, MCP_STAGE_LABELS[key], '未测得', '', 'unavailable');
    }
  }
  card.append(dl);
  return card;
}

function mcpAccountingTokens(item) {
  const tokens = [];
  if (typeof item.queueStatus === 'string') {
    tokens.push({ text: `排队：${labelOf(MCP_QUEUE_STATUS_LABELS, item.queueStatus, '未知')}`, warn: false });
  }
  if (typeof item.settlement === 'string') {
    tokens.push({ text: labelOf(MCP_SETTLEMENT_LABELS, item.settlement, '未知'), warn: item.settlement === 'unknown' });
  }
  if (item.charged === null || item.settlement === 'unknown') {
    tokens.push({ text: '业务计次 未知', warn: true });
  } else if (isTokenCount(item.charged)) {
    tokens.push({ text: `业务计次 ${item.charged} 次`, warn: false });
  }
  return tokens;
}

function renderMcpBreakdown(mcp) {
  const stChips = countBadges(mcp?.statuses, MCP_STATUS_LABELS, statusTone, '未知状态');
  const qTone = key => (key === 'acquired' ? 'success' : key === 'not_entered' ? 'neutral' : key === 'failed' ? 'error' : 'warn');
  const qChips = countBadges(mcp?.queueStatuses, MCP_QUEUE_STATUS_LABELS, qTone, '未知');
  if (!stChips.childElementCount && !qChips.childElementCount) return null;
  const wrap = el('div', null, 'trace-mcp-card trace-mcp-breakdown');
  for (const [title, chips] of [['全局尝试状态', stChips], ['全局排队状态', qChips]]) {
    if (!chips.childElementCount) continue;
    const row = el('div', null, 'trace-mcp-breakdown-row');
    row.append(el('span', title, 'trace-mcp-breakdown-label'), chips);
    wrap.append(row);
  }
  return wrap;
}

function renderAttemptEvidence(item) {
  const bar = el('div', null, 'trace-mcp-evidence');
  const sessionBadge = el('span', '', 'exec-badge');
  if (item.sessionReused === true) {
    sessionBadge.textContent = '复用 MCP 会话';
    sessionBadge.dataset.tone = 'success';
  } else if (item.sessionReused === false) {
    sessionBadge.textContent = '新建 MCP 会话';
    sessionBadge.dataset.tone = 'neutral';
  } else {
    sessionBadge.textContent = '未提交业务调用';
    sessionBadge.dataset.tone = 'neutral';
  }
  bar.append(sessionBadge);

  if (typeof item.stateful === 'boolean') {
    const statefulPill = el('span', item.stateful ? '携带会话（有状态）' : '无会话编号（无状态）', 'trace-mcp-pill');
    bar.append(statefulPill);
  }

  if (item.queueTimeout === true && item.status !== 'timeout') {
    bar.append(el('span', '本地排队超时', 'trace-mcp-pill'));
  }

  for (const token of mcpAccountingTokens(item)) {
    const node = el('span', token.text, token.warn ? 'exec-badge' : 'trace-mcp-pill');
    if (token.warn) node.dataset.tone = 'warn';
    bar.append(node);
  }

  const counts = el('span', null, 'trace-mcp-counts-inline');
  for (const [key, label] of MCP_COUNT_FIELDS) {
    if (isTokenCount(item[key])) {
      counts.append(el('span', `${label} ${item[key]} 次`, 'trace-mcp-count-item'));
    }
  }
  if (counts.childElementCount) bar.append(counts);
  return bar;
}

function renderAttemptStages(item) {
  const skipped = new Set(Array.isArray(item.skipped) ? item.skipped : []);
  const dl = el('dl', null, 'trace-mcp-attempt-stages');
  for (const key of MCP_STAGE_ORDER) {
    const cell = el('div', null, 'trace-mcp-stage-cell');
    cell.dataset.stage = key;
    let text = '未测得';
    let state = 'unavailable';
    if (isNonNegativeNumber(item[key])) {
      text = formatMs(item[key]);
      state = 'measured';
    } else if (skipped.has(key)) {
      text = '复用跳过';
      state = 'skipped';
    }
    cell.dataset.state = state;
    cell.append(el('dt', MCP_STAGE_LABELS[key]), el('dd', text));
    dl.append(cell);
  }
  return dl;
}

function renderAttemptCard(item, index) {
  const card = el('article', null, 'trace-mcp-attempt');
  card.dataset.mcpAttempt = String(index + 1);
  card.dataset.status = String(item.status ?? '');
  if (item.queueTimeout === true) card.dataset.queueTimeout = 'true';

  const head = el('header', null, 'trace-mcp-attempt-head');
  const titleGroup = el('div', null, 'trace-mcp-attempt-title');
  titleGroup.append(el('strong', `#${index + 1} 外部工具尝试`));
  if (Number.isInteger(item.attempt) && item.attempt > 0) {
    const retryPill = el('span', item.attempt > 1 ? `重试 #${item.attempt}` : '首次尝试', 'exec-meta-pill');
    titleGroup.append(retryPill);
  }
  if (isTokenCount(item.requestAttempt) && item.requestAttempt > 0) {
    titleGroup.append(el('span', `请求尝试 #${item.requestAttempt}`, 'exec-meta-pill'));
  }
  const badge = el('span', statusLabel(item.status, item.queueTimeout), 'exec-badge');
  badge.dataset.tone = statusTone(item.status, item.queueTimeout);
  titleGroup.append(badge);
  head.append(titleGroup, el('strong', formatMs(item.ms), 'trace-mcp-attempt-ms'));
  card.append(head);

  if (isLegacyAttempt(item)) {
    card.dataset.legacy = 'true';
    card.append(el('p', '旧版追踪记录仅包含尝试总耗时，未采集分阶段耗时与连接/会话复用明细。', 'trace-mcp-legacy'));
    return card;
  }

  card.append(renderAttemptEvidence(item), renderAttemptStages(item));
  return card;
}

export function renderMcpExecution(mcp) {
  const attempts = Array.isArray(mcp?.attempts) ? mcp.attempts : [];
  const totalCount = isTokenCount(mcp?.count) ? mcp.count : attempts.length;
  if (!totalCount && !attempts.length) return null;
  const truncated = mcp?.attemptsTruncated === true;
  const unknownCharges = isTokenCount(mcp?.unknownCharges) ? mcp.unknownCharges : 0;
  const totals = mcp?.totals && typeof mcp.totals === 'object' ? mcp.totals : {};
  const skippedMap = skippedCountsByStage(attempts);
  const allLegacy = attempts.every(isLegacyAttempt) && !hasMeasuredNewTotals(totals);

  const section = el('section', null, 'trace-exec-block trace-mcp-section');
  const head = el('div', null, 'trace-mcp-section-head');
  head.append(el('h3', '外部工具（MCP）复用与阶段明细', 'trace-exec-heading'));
  const headMeta = el('div', null, 'trace-mcp-head-meta');
  headMeta.append(el('span', `${totalCount} 次尝试`, 'exec-meta-pill'));
  if (truncated) {
    const truncBadge = el('span', `明细仅列前 ${attempts.length} / ${totalCount} 项`, 'exec-badge');
    truncBadge.dataset.tone = 'warn';
    headMeta.append(truncBadge);
  }
  if (!allLegacy && unknownCharges > 0) {
    const unkBadge = el('span', `未知计次 ${unknownCharges} 次`, 'exec-badge');
    unkBadge.dataset.tone = 'warn';
    headMeta.append(unkBadge);
  }
  const verdict = reuseVerdict(totals, attempts);
  const verdictBadge = el('span', verdict.label, 'exec-badge');
  verdictBadge.dataset.tone = verdict.tone;
  headMeta.append(verdictBadge);
  head.append(headMeta);
  section.append(head);

  if (allLegacy) {
    const legacyCard = el('article', null, 'trace-mcp-card trace-mcp-legacy-summary');
    const msMetric = totals?.ms;
    const msValue = msMetric?.measured && isNonNegativeNumber(msMetric.total) ? formatMs(msMetric.total) : '未测得';
    const dl = el('dl', null, 'trace-mcp-counts-grid');
    addSummaryMetric(dl, '尝试总耗时', msValue, msMetric?.measured ? partialNote(msMetric.measured, totalCount) : '',
      msMetric?.measured ? 'measured' : 'unavailable');
    addSummaryMetric(dl, '阶段与复用明细', '未采集', '旧版事件仅记录尝试总耗时', 'unavailable');
    if (unknownCharges > 0) {
      addSummaryMetric(dl, '已确认计次', '未知', `旧版事件未采集计次（${unknownCharges} 次未知）`, 'warn');
    }
    legacyCard.append(dl);
    section.append(legacyCard);
  } else {
    const summary = el('div', null, 'trace-mcp-summary');
    summary.append(
      renderReuseTotalsCard(totals, totalCount, unknownCharges),
      renderStageTotalsCard(totals, totalCount, skippedMap, truncated, attempts.length),
    );
    section.append(summary);
    const breakdown = renderMcpBreakdown(mcp);
    if (breakdown) section.append(breakdown);
  }

  section.append(el(
    'p',
    truncated
      ? `明细仅返回前 ${attempts.length} 项，上方汇总已统计全部 ${totalCount} 次尝试；尝试总耗时包含预留、排队、网络、结果处理与结算，各阶段可能重叠，不可直接相加作为回合总耗时。`
      : '尝试总耗时包含预留、排队、网络、结果处理与结算；初始化耗时包含对应建连与发送前检查。各阶段可能重叠且与外部工具汇总对应同一批尝试，不可直接相加作为回合总耗时。',
    'trace-exec-footnote',
  ));

  const list = el('div', null, 'trace-mcp-attempts');
  for (let i = 0; i < attempts.length; i++) {
    list.append(renderAttemptCard(attempts[i], i));
  }
  section.append(list);
  return section;
}

export function formatMcpEventSummary(mcp) {
  if (!mcp || typeof mcp !== 'object') return [];
  const parts = [];
  if (mcp.queueTimeout === true) parts.push('本地排队超时');
  for (const token of mcpAccountingTokens(mcp)) parts.push(token.text);
  if (mcp.sessionReused === true) parts.push('复用 MCP 会话');
  else if (mcp.sessionReused === false) parts.push('新建 MCP 会话');
  if (typeof mcp.stateful === 'boolean') parts.push(mcp.stateful ? '有状态会话' : '无状态会话');
  for (const [key, label] of MCP_COUNT_FIELDS) {
    if (isTokenCount(mcp[key])) parts.push(`${label} ${mcp[key]} 次`);
  }
  for (const key of MCP_STAGE_ORDER) {
    if (isNonNegativeNumber(mcp[key])) parts.push(`${MCP_STAGE_LABELS[key]} ${formatMs(mcp[key])}`);
  }
  if (Array.isArray(mcp.skipped) && mcp.skipped.length) {
    const names = mcp.skipped
      .filter(key => Object.hasOwn(MCP_STAGE_LABELS, key))
      .map(key => MCP_STAGE_LABELS[key]);
    if (names.length) parts.push(`复用跳过：${names.join('、')}`);
  }
  return parts;
}
