import { button, element as el } from './ui.js';
import { enhanceSelect } from './select.js';
import {
  REASONING_EFFORT_OPTIONS,
  effortLabel,
  formatCnyEstimate,
  formatMs,
  formatReasoningEffortHint,
  formatTokenCount,
  formatUsd,
  isNonNegativeNumber,
  isTokenCount,
  reasoningStatusInfo,
  reportedEffortDisplay,
  sentEffortDisplay,
} from './execution-format.js';

function candidateRole(item, index, primaryId) {
  if (!item.enabled) return { text: `#${index + 1} 已停用`, role: 'disabled', isPrimary: false };
  if (item.id === primaryId) return { text: `#${index + 1} 主用`, role: 'primary', isPrimary: true };
  return { text: `#${index + 1} 备选`, role: 'backup', isPrimary: false };
}

function makeInput(type, value, placeholder = '') {
  const node = el('input');
  node.type = type;
  node.value = value ?? '';
  if (placeholder) node.placeholder = placeholder;
  return node;
}

function makeSwitch(labelText, checked, onChange, ariaLabel) {
  const wrap = el('label', null, 'switch');
  const box = el('input');
  box.type = 'checkbox';
  box.setAttribute('role', 'switch');
  box.checked = Boolean(checked);
  if (ariaLabel) box.setAttribute('aria-label', ariaLabel);
  box.onchange = () => onChange(box.checked, box);
  wrap.append(box, el('span', labelText));
  return { wrap, box };
}

function formatProbeUsage(tokens, conflict) {
  const parts = [];
  if (tokens && typeof tokens === 'object') {
    if (isTokenCount(tokens.input_tokens)) parts.push(`输入 ${formatTokenCount(tokens.input_tokens)}`);
    if (isTokenCount(tokens.output_tokens)) parts.push(`输出 ${formatTokenCount(tokens.output_tokens)}`);
    if (isTokenCount(tokens.reasoning_tokens)) parts.push(`推理 ${formatTokenCount(tokens.reasoning_tokens)}`);
    if (isTokenCount(tokens.cache_hit_tokens)) parts.push(`缓存命中 ${formatTokenCount(tokens.cache_hit_tokens)}`);
    if (isTokenCount(tokens.cache_miss_tokens)) parts.push(`缓存未命中 ${formatTokenCount(tokens.cache_miss_tokens)}`);
    if (isTokenCount(tokens.total_tokens) && !parts.length) parts.push(`总计 ${formatTokenCount(tokens.total_tokens)}`);
  }
  if (conflict) parts.push('用量存在冲突');
  return parts.length ? `${parts.join(' · ')} token` : '';
}

function addReportMetric(list, term, value, extraClass = '') {
  const item = el('div', null, ['pool-test-metric', extraClass].filter(Boolean).join(' '));
  item.append(el('dt', term), el('dd', value));
  list.append(item);
}

function renderTestReport(container, report) {
  container.replaceChildren();
  const execution = report?.execution;
  const warnings = Array.isArray(report?.warnings) ? report.warnings.filter(Boolean) : [];
  if (!execution && !warnings.length) {
    container.hidden = true;
    return;
  }
  container.hidden = false;
  if (execution) {
    const head = el('div', null, 'pool-test-report-head');
    const statusInfo = reasoningStatusInfo(execution.reasoningStatus);
    if (statusInfo) {
      const badge = el('span', `推理状态：${statusInfo.label}`, 'exec-badge');
      badge.dataset.tone = statusInfo.tone;
      badge.dataset.status = execution.reasoningStatus;
      head.append(badge);
    }
    if (Number.isInteger(execution.http)) {
      const httpPill = el('span', `HTTP ${execution.http}`, 'exec-meta-pill');
      head.append(httpPill);
    }
    if (head.childNodes.length) container.append(head);

    const metrics = el('dl', null, 'pool-test-metrics');
    addReportMetric(metrics, '请求强度', effortLabel(execution.requestedEffort));
    addReportMetric(metrics, '实际发送', sentEffortDisplay(execution.requestedEffort, execution.sentEffort));
    addReportMetric(metrics, '上游回报', reportedEffortDisplay(execution.reportedEffort));
    const timingParts = [];
    if (isNonNegativeNumber(execution.ms)) timingParts.push(`总耗时 ${formatMs(execution.ms)}`);
    if (isNonNegativeNumber(execution.firstOutputMs)) timingParts.push(`首字 ${formatMs(execution.firstOutputMs)}`);
    if (timingParts.length) addReportMetric(metrics, '耗时', timingParts.join(' · '));
    const usageText = formatProbeUsage(execution.tokens, execution.usageConflict === true);
    if (usageText) addReportMetric(metrics, 'Token 用量', usageText, 'pool-test-metric-wide');
    if (isNonNegativeNumber(execution.costUsd)) {
      addReportMetric(metrics, '实付费用（美元）', formatUsd(execution.costUsd));
    }
    const cny = formatCnyEstimate(execution.estimatedCostCny);
    if (cny) {
      const detail = cny.tierLabel ? `${cny.valueText}（${cny.tierLabel}）` : cny.valueText;
      addReportMetric(metrics, '预计费用（人民币）', detail);
    }
    container.append(metrics);
  }
  if (warnings.length) {
    const list = el('ul', null, 'pool-test-warnings');
    for (const warning of warnings) list.append(el('li', warning));
    container.append(list);
  }
}

function renderCardHeader(item, index, total, primaryId, handlers) {
  const head = el('div', null, 'pool-card-head');
  const titleWrap = el('div', null, 'pool-card-title');
  const { text: rankText, role, isPrimary } = candidateRole(item, index, primaryId);
  const rank = el('span', rankText, 'pool-rank');
  rank.dataset.role = role;
  if (isPrimary) rank.dataset.primary = 'true';
  const nameText = el('span', item.label.trim() || item.model.trim() || `候选 ${index + 1}`, 'pool-card-name');
  titleWrap.append(rank, nameText);

  const controls = el('div', null, 'pool-card-controls');
  const stateGroup = el('div', null, 'pool-card-state');
  const orderGroup = el('div', null, 'pool-card-order');
  const enabledSwitch = makeSwitch('启用', item.enabled, checked => {
    item.enabled = checked;
    handlers.markPoolDirty?.();
    handlers.render();
  }, `启用候选 ${index + 1}`);
  const upBtn = button('上移', () => handlers.move(index, -1), 'quiet');
  upBtn.dataset.move = 'up';
  upBtn.setAttribute('aria-label', `上移候选 ${index + 1}`);
  upBtn.disabled = index === 0;
  const downBtn = button('下移', () => handlers.move(index, 1), 'quiet');
  downBtn.dataset.move = 'down';
  downBtn.setAttribute('aria-label', `下移候选 ${index + 1}`);
  downBtn.disabled = index === total - 1;
  orderGroup.append(upBtn, downBtn);
  stateGroup.append(enabledSwitch.wrap, orderGroup);

  const actionGroup = el('div', null, 'pool-card-actions');
  const testBtn = button(item.testing ? '测试中…' : '测试连接', () => handlers.test(item), 'secondary');
  testBtn.dataset.action = 'test';
  testBtn.disabled = item.testing;
  const delBtn = button('删除', () => handlers.remove(index), 'quiet destructive');
  delBtn.setAttribute('aria-label', `删除候选 ${index + 1}`);
  actionGroup.append(testBtn, delBtn);

  controls.append(stateGroup, actionGroup);
  head.append(titleWrap, controls);
  return { head, nameText };
}

function renderCardBody(item, index, nameText, onFieldEdit, onBaseChange) {
  const grid = el('div', null, 'pool-grid');
  const addField = (labelText, inputNode, fieldName, spanClass = 'pool-span-3') => {
    inputNode.dataset.field = fieldName;
    const wrap = el('label', labelText, spanClass);
    wrap.append(inputNode);
    grid.append(wrap);
    return inputNode;
  };
  const labelInput = addField(
    '备注名称（选填）',
    makeInput('text', item.label, '留空默认显示模型名称，例如 OpenAI 网关 / DeepSeek'),
    'label',
  );
  labelInput.maxLength = 60;
  labelInput.oninput = () => {
    item.label = labelInput.value;
    nameText.textContent = item.label.trim() || item.model.trim() || `候选 ${index + 1}`;
    onFieldEdit(item, 'label');
  };
  const protoSelect = el('select');
  protoSelect.setAttribute('aria-label', `候选 ${index + 1} 接口协议`);
  for (const [val, text] of [['chat', 'Chat Completions'], ['responses', 'Responses API']]) {
    const opt = el('option', text);
    opt.value = val;
    protoSelect.append(opt);
  }
  protoSelect.value = item.protocol;
  addField('接口协议', protoSelect, 'protocol');
  enhanceSelect(protoSelect, { guardStationaryPointer: true });
  const baseInput = addField('Base URL', makeInput('url', item.base, 'https://api.example.com/v1'), 'base', 'pool-span-4');
  baseInput.oninput = () => {
    item.base = baseInput.value;
    onBaseChange();
    onFieldEdit(item, 'base');
  };
  const ttftInput = addField('首字超时（毫秒，选填）', makeInput('number', item.ttftTimeoutMs, '默认 15000'), 'ttftTimeoutMs', 'pool-span-2');
  ttftInput.min = '3000';
  ttftInput.max = '120000';
  ttftInput.step = '1';
  ttftInput.oninput = () => {
    item.ttftTimeoutMs = ttftInput.value;
    onFieldEdit(item, 'ttftTimeoutMs');
  };
  const modelInput = addField('模型名称', makeInput('text', item.model, '例如 gpt-4.1 / deepseek-chat'), 'model');
  modelInput.maxLength = 160;
  modelInput.oninput = () => {
    item.model = modelInput.value;
    if (!item.label.trim()) nameText.textContent = item.model.trim() || `候选 ${index + 1}`;
    onFieldEdit(item, 'model');
  };
  const keyInput = addField('API Key', makeInput('password', item.apiKey,
    item.hasKey ? '已配置 · 留空沿用当前密钥' : '按模型服务要求填写'), 'apiKey');
  keyInput.autocomplete = 'new-password';
  keyInput.oninput = () => {
    item.apiKey = keyInput.value;
    onFieldEdit(item, 'apiKey');
  };
  return { grid, protoSelect };
}

function renderCardCapabilities(item, index, protoSelect, handlers) {
  const capability = el('div', null, 'pool-capability');

  const reasoningBox = el('div', null, 'pool-capability-item pool-reasoning-box');
  const reasoningLabel = el('label', '推理强度');
  const reasoningSelect = el('select');
  reasoningSelect.dataset.field = 'reasoningEffort';
  reasoningSelect.setAttribute('aria-label', `候选 ${index + 1} 推理强度`);
  for (const [val, text] of REASONING_EFFORT_OPTIONS) {
    const opt = el('option', text);
    opt.value = val;
    reasoningSelect.append(opt);
  }
  reasoningSelect.value = item.reasoningEffort;
  reasoningLabel.append(reasoningSelect);
  enhanceSelect(reasoningSelect, { guardStationaryPointer: true });
  const reasoningHint = el('small', '', 'pool-reasoning-hint');
  const syncReasoningHint = () => {
    reasoningHint.textContent = formatReasoningEffortHint(item.reasoningEffort, item.base);
  };
  reasoningSelect.onchange = () => {
    item.reasoningEffort = reasoningSelect.value;
    syncReasoningHint();
    handlers.clearFieldError(item, 'reasoningEffort');
  };
  syncReasoningHint();
  reasoningBox.append(reasoningLabel, reasoningHint);

  const searchBox = el('div', null, 'pool-capability-item pool-search-box');
  const searchSwitch = makeSwitch('支持内置联网搜索', item.webSearch, checked => {
    item.webSearch = checked;
    handlers.clearFieldError(item, 'webSearch');
  }, `候选 ${index + 1} 内置联网搜索`);
  const searchHint = el('small');
  const syncProtocol = () => {
    const canSearch = handlers.role !== 'review' && item.protocol === 'responses';
    if (!canSearch) {
      item.webSearch = false;
      searchSwitch.box.checked = false;
    }
    searchSwitch.box.disabled = !canSearch;
    if (handlers.role === 'review') {
      searchHint.textContent = '审核只核对已有材料，不联网搜索或调用工具。';
      return;
    }
    searchHint.textContent = canSearch
      ? '开启后将通过 Responses API 调用上游 web_search；本地工具在两种协议下均可用。'
      : '仅 Responses API 支持内置联网搜索；取时、读网页、计算和提醒工具仍可用。';
  };
  protoSelect.onchange = () => {
    item.protocol = protoSelect.value;
    syncProtocol();
    handlers.clearFieldError(item, 'protocol');
  };
  syncProtocol();
  searchBox.append(searchSwitch.wrap, searchHint);

  capability.append(reasoningBox, searchBox);
  return { capability, syncReasoningHint };
}

export function renderCandidateCard(item, index, total, primaryId, handlers) {
  const card = el('article', null, 'pool-card');
  card.dataset.id = item.id;
  card.dataset.enabled = String(item.enabled);
  const { head, nameText } = renderCardHeader(item, index, total, primaryId, handlers);
  let updateHint = () => {};
  const { grid, protoSelect } = renderCardBody(
    item, index, nameText, handlers.clearFieldError, () => updateHint(),
  );
  const { capability, syncReasoningHint } = renderCardCapabilities(item, index, protoSelect, handlers);
  updateHint = syncReasoningHint;

  const statusLine = el('p', item.statusText, 'pool-card-status');
  statusLine.id = `pool-status-${item.id}`;
  statusLine.setAttribute('role', 'status');
  if (item.statusTone) statusLine.dataset.tone = item.statusTone;

  const reportBox = el('div', null, 'pool-test-report');
  renderTestReport(reportBox, item.testReport);

  card.append(head, grid, capability, statusLine, reportBox);
  if (item.invalidField) {
    const raw = card.querySelector(`[data-field="${item.invalidField}"]`);
    const target = raw?.tagName === 'SELECT' ? (raw.parentElement?.querySelector('.select-trigger') ?? raw) : raw;
    target?.setAttribute('aria-invalid', 'true');
    target?.setAttribute('aria-describedby', statusLine.id);
  }
  return card;
}

export function syncCardStatus(poolList, item) {
  const card = [...poolList.querySelectorAll('.pool-card')].find(node => node.dataset.id === item.id);
  if (!card) return;
  const testBtn = card.querySelector('button[data-action=test]');
  if (testBtn) {
    testBtn.disabled = item.testing;
    testBtn.textContent = item.testing ? '测试中…' : '测试连接';
  }
  const statusLine = card.querySelector('.pool-card-status');
  if (statusLine) {
    statusLine.textContent = item.statusText;
    if (item.statusTone) statusLine.dataset.tone = item.statusTone;
    else delete statusLine.dataset.tone;
  }
  const reportBox = card.querySelector('.pool-test-report');
  if (reportBox) renderTestReport(reportBox, item.testReport);
  for (const field of card.querySelectorAll('[data-field]')) {
    const target = field.tagName === 'SELECT'
      ? (field.parentElement?.querySelector('.select-trigger') ?? field)
      : field;
    const isBad = Boolean(item.invalidField) && field.dataset.field === item.invalidField;
    if (isBad) {
      target.setAttribute('aria-invalid', 'true');
      if (statusLine?.id) target.setAttribute('aria-describedby', statusLine.id);
    } else {
      target.removeAttribute('aria-invalid');
      target.removeAttribute('aria-describedby');
    }
  }
}
