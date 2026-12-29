import { api, button, element as el } from './ui.js';
import { enhanceSelect } from './select.js';
import { accountingTone } from './execution-format.js';
import { checks, options, skips, statuses } from './review-format.js';

function renderResult(result, request) {
  const findings = result?.findings;
  const count = value => Number.isSafeInteger(value) && value >= 0;
  if (result?.simulated !== true || result.version !== request.version || result.mode !== request.mode
    || result.caseId !== request.caseId || result.effects !== 'none' || !statuses.has(result.decision)
    || !count(result.semanticCalls) || !count(result.repairs) || !Array.isArray(findings)
    || findings.length !== checks.size || new Set(findings.map(item => item?.check)).size !== checks.size
    || findings.some(item => !checks.has(item?.check) || !statuses.has(item.status)
      || (item.status === 'skipped' && !skips.has(item.reason)))
    || (request.mode === 'off' && (result.decision !== 'skipped' || result.semanticCalls
      || result.repairs || findings.some(item => item.status !== 'skipped')))) {
    throw Error('模拟结果不完整或与本次调试不符，请重试。');
  }
  const summary = el('div', null, 'model-debug-summary');
  const head = el('div', null, 'model-debug-result-head');
  const decisionBadge = el('span', statuses.get(result.decision), 'exec-badge');
  decisionBadge.dataset.tone = accountingTone(result.decision);
  head.append(el('strong', '模拟判定'), decisionBadge);
  const detail = el('p', `语义调用 ${result.semanticCalls} 次 · 修正 ${result.repairs} 次 · 无实际操作`, 'model-debug-meta');
  summary.append(head, detail);
  const list = el('dl', null, 'pool-test-metrics model-findings');
  for (const { check, status, reason } of findings) {
    const row = el('div', null, 'pool-test-metric model-finding-item');
    const value = el('dd', null, 'model-finding-value');
    const badge = el('span', statuses.get(status), 'exec-badge');
    badge.dataset.tone = accountingTone(status);
    value.append(badge);
    if (reason) value.append(el('span', `（${skips.get(reason) ?? reason}）`, 'model-finding-reason'));
    row.append(el('dt', checks.get(check)), value);
    list.append(row);
  }
  return [summary, list];
}

export function reviewDebug(ui) {
  const panel = el('section', null, 'panel model');
  const label = el('label', '模拟审核模式');
  const select = el('select');
  select.setAttribute('aria-label', '模拟审核模式');
  for (const [mode, text] of options) {
    const option = el('option', text);
    option.value = mode;
    select.append(option);
  }
  label.append(select);
  enhanceSelect(select, { guardStationaryPointer: true });
  const status = el('div', null, 'model-debug-status');
  status.setAttribute('role', 'status');
  const run = button('运行模拟', async () => {
    if (run.disabled || !ui.fresh() || !options.has(select.value)) return;
    const request = { version: 1, caseId: 'tool-v1', mode: select.value };
    run.disabled = select.disabled = true;
    delete status.dataset.state;
    status.dataset.tone = 'busy';
    status.textContent = '正在模拟审核…';
    try {
      const result = await api('model/review/debug', request);
      if (!ui.fresh()) return;
      status.replaceChildren(...renderResult(result, request));
      status.dataset.state = 'result';
      run.textContent = '运行模拟';
      delete status.dataset.tone;
    } catch (error) {
      if (!ui.fresh()) return;
      if (error.status === 401) return ui.fail(error);
      delete status.dataset.state;
      status.dataset.tone = 'error';
      status.textContent = error.status === 403 ? '当前账号无权调试审核。' : error.message;
      run.textContent = '重试模拟';
    } finally {
      run.disabled = select.disabled = false;
    }
  }, 'primary');
  select.onchange = () => {
    delete status.dataset.state;
    delete status.dataset.tone;
    status.replaceChildren();
    run.textContent = '运行模拟';
  };
  const controls = el('div', null, 'model-debug-controls');
  controls.append(label, run);
  panel.append(
    el('h2', '审核调试'),
    el('p', '使用固定算例「17 × 19 = 323」模拟工具回执。所选模式仅对本次模拟有效，不影响实际对话。', 'model-debug-desc'),
    controls,
    status,
  );
  ui.view.append(panel);
}
