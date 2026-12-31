import { api, button, element as el, scrollRegion } from './ui.js';
import { enhanceSelect, icon } from './select.js';
import { formatTraceEventDetails, renderTraceExecution } from './trace-execution-view.js';
import {
  isConfigSkipped,
  isGenerationCheckEvent,
  isReviewEvent,
  statuses as reviewStatuses,
} from './review-format.js';
import {
  ATTEMPT_STATUS_TONES,
  AUDIT_VERDICT_LABELS,
  KNOWLEDGE_STATUS_LABELS,
  MCP_STATUS_LABELS,
  TOOL_STATUS_LABELS,
  accountingTone,
  knownLabel,
} from './execution-format.js';

const platforms = { web: '网页', console: '管理台', knowledge: '知识库' };
const statuses = {
  ...MCP_STATUS_LABELS,
  ...AUDIT_VERDICT_LABELS,
  approved: '审核通过', needs_knowledge: '需检索知识库',
  confirmed: '已确认', rejected: '已拒绝', unconfirmed: '送达未确认', accepted: '服务已受理',
  queued: '已进入发送队列', submitting: '正在提交发送', http_response: '已返回网页响应',
  authorization_changed: '授权已变更', not_authorized: '未获回复授权', not_eligible: '不符合触发条件',
  duplicate: '重复事件', blocked: '审核未通过', timeout: '模型超时', network_error: '模型网络错误',
  http_error: 'HTTP 请求失败', invalid_json: '模型响应格式错误', running: '处理中', ended: '处理结束',
  failed: '处理失败', sent: '提醒已发送', revoked: '已撤销', prepare_failed: '发送准备失败',
  attempt_failed: '候选尝试失败', switched: '已切换备选模型',
  submitted: '已派发', received: '已接收', partial: '部分返回', refused: '模型拒答', completed: '已完成',
  cancelled: '已取消', interrupted: '已中断', saved: '已落库', disconnected: '连接已断开',
  unavailable: '暂不可用', provider_error: '上游错误', unsupported: '上游不支持', mismatch: '与请求不一致',
  unknown: '未知状态',
};

const reviewStages = new Map([
  ['review.check', '审核项'], ['review.result', '审核结论'], ['reply.review', '回复审核'],
]);

const TRACE_SUCCESS_TONES = new Set(['approved', 'confirmed', 'http_response', 'sent']);
const TRACE_WARN_TONES = new Set([
  'blocked', 'unconfirmed', 'not_authorized', 'not_eligible', 'authorization_changed', 'needs_knowledge', 'duplicate',
]);
const TRACE_ERROR_TONES = new Set(['prepare_failed', 'attempt_failed']);

function traceStatusTone(key, { delivery = false } = {}) {
  if (typeof key !== 'string' || !key) return 'neutral';
  if (delivery && key === 'rejected') return 'error';
  const accounted = accountingTone(key);
  if (accounted !== 'neutral') return accounted;
  if (Object.hasOwn(ATTEMPT_STATUS_TONES, key)) return ATTEMPT_STATUS_TONES[key];
  if (TRACE_SUCCESS_TONES.has(key)) return 'success';
  if (TRACE_ERROR_TONES.has(key)) return 'error';
  if (TRACE_WARN_TONES.has(key)) return 'warn';
  return 'neutral';
}

function eventStatusLabel(event) {
  if (event.stage.startsWith('review.')) {
    if (isConfigSkipped(event)) return '按配置跳过';
    return reviewStatuses.get(event.status) ?? '未知判定';
  }
  if (event.stage === 'audit') return knownLabel(AUDIT_VERDICT_LABELS, event.status, '未知判定');
  if (isReviewEvent(event)) return knownLabel(statuses, event.status, '未知状态');
  if (event.stage === 'mcp.attempt') {
    if (event.status === 'timeout' && event.detail?.mcp?.queueTimeout === true) return '本地排队超时';
    return label(MCP_STATUS_LABELS, event.status);
  }
  if (event.stage === 'tool.result') return label(TOOL_STATUS_LABELS, event.status);
  if (['knowledge.retrieval', 'knowledge.retrieval.timing', 'knowledge.validation'].includes(event.stage)) {
    return label(KNOWLEDGE_STATUS_LABELS, event.status);
  }
  return label(statuses, event.status);
}
const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' });
const label = (labels, key) => Object.hasOwn(labels, key) ? labels[key] : key;
const link = (text, params) => {
  const node = el('a', text);
  node.href = '#traces?' + params;
  return node;
};

function filterField(name, text, placeholder, query) {
  const field = el('label', text);
  const input = el('input');
  Object.assign(input, { name, value: query.get(name) ?? '', placeholder, maxLength: 80 });
  field.append(input);
  return field;
}

function filterForm(query) {
  const form = el('form', null, 'panel trace-filters');
  const platform = el('select');
  platform.name = 'platform';
  for (const [value, text] of [['', '全部来源'], ...Object.entries(platforms)]) {
    const option = el('option', text);
    option.value = value;
    platform.append(option);
  }
  platform.value = query.get('platform') ?? '';
  const platformLabel = el('label', '来源');
  platformLabel.append(enhanceSelect(platform, { guardStationaryPointer: true }));
  form.append(platformLabel, filterField('slot', '实例', 'web', query));

  const advanced = el('div', null, 'trace-advanced');
  advanced.id = 'trace-advanced-filters';
  const secondaryKeys = ['id', 'stage', 'status', 'tool', 'since'];
  const hasSecondary = secondaryKeys.some(key => Boolean(query.get(key)));
  form.dataset.collapsed = String(!hasSecondary);
  for (const [name, text, placeholder] of [['id', '追踪编号', '完整编号'], ['stage', '阶段代码', 'delivery'],
    ['status', '事件状态代码', 'unconfirmed'], ['tool', '工具', 'create_reminder']]) {
    advanced.append(filterField(name, text, placeholder, query));
  }
  const time = el('label', '开始时间');
  const since = el('input');
  since.type = 'datetime-local';
  const start = Number(query.get('since'));
  if (start > 0 && start <= 9999999999999) {
    since.value = new Date(start - new Date(start).getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  }
  time.append(since);
  advanced.append(time);

  const more = button(hasSecondary ? '收起筛选' : '更多筛选', () => {
    const collapsed = form.dataset.collapsed === 'true';
    form.dataset.collapsed = String(!collapsed);
    more.textContent = collapsed ? '收起筛选' : '更多筛选';
    more.setAttribute('aria-expanded', String(collapsed));
  }, 'quiet trace-more-toggle');
  more.setAttribute('aria-expanded', String(hasSecondary));
  more.setAttribute('aria-controls', advanced.id);

  const clear = link('清除筛选', '');
  clear.className = 'trace-clear';
  const actions = el('footer', null, 'actions form-actions');
  actions.append(more, clear, el('button', '筛选请求', 'primary'));
  form.append(advanced, actions);
  form.onsubmit = event => {
    event.preventDefault();
    const params = new URLSearchParams();
    for (const [key, value] of new FormData(form)) if (value.trim()) params.set(key, value.trim());
    if (since.value) params.set('since', String(new Date(since.value).valueOf()));
    location.hash = 'traces?' + params;
  };
  return form;
}

function traceTable(rows, query) {
  const table = el('table');
  const head = el('tr');
  for (const title of ['开始时间', '来源 / 实例', '结果', '追踪编号']) {
    const th = el('th', title);
    th.scope = 'col';
    head.append(th);
  }
  table.append(el('thead'));
  table.tHead.append(head);
  const body = table.createTBody();
  for (const row of rows) {
    const tr = body.insertRow();
    const params = new URLSearchParams(query);
    params.set('trace', row.id);
    const outcomeCell = el('td');
    const badge = el('span', knownLabel(statuses, row.outcome, '未知状态'), 'exec-badge');
    badge.dataset.tone = traceStatusTone(row.outcome, { delivery: true });
    outcomeCell.append(badge);
    tr.append(
      el('td', date.format(row.started)),
      el('td', [label(platforms, row.platform), row.slot].filter(Boolean).join(' · ')),
      outcomeCell,
    );
    tr.insertCell().append(link(row.id, params));
  }
  const content = scrollRegion('请求追踪结果', 'panel trace-results');
  content.append(table);
  return content;
}

const bodyStates = {
  not_captured: '该事件未保存正文。',
  over_limit: '正文超出存储限制。',
  expired: '正文已过期。',
  cleared: '正文已清除。',
  unreadable: '正文格式无法读取。',
  write_failed: '正文写入失败。',
};

function eventBody(traceId, event, fresh) {
  if (event.bodyStatus !== 'stored') return el('small', bodyStates[event.bodyStatus] ?? bodyStates.not_captured);
  const section = el('div', null, 'trace-body');
  const content = el('div');
  content.id = 'trace-body-' + event.id;
  content.hidden = true;
  const status = el('small');
  status.setAttribute('role', 'status');
  content.append(status);
  let retry = false;
  let pending;
  const toggle = button('查看正文', async () => {
    if (!content.hidden && !retry) {
      pending = undefined;
      content.hidden = true;
      content.replaceChildren(status);
      toggle.textContent = '查看正文';
      toggle.setAttribute('aria-expanded', 'false');
      return;
    }
    retry = false;
    content.hidden = false;
    toggle.textContent = '收起正文';
    toggle.setAttribute('aria-expanded', 'true');
    status.textContent = '正在加载正文…';
    const request = api(`traces/${traceId}/events/${event.id}/body`);
    pending = request;
    try {
      const result = await request;
      if (!fresh() || pending !== request) return;
      if (result.bodyStatus !== 'stored') {
        status.textContent = bodyStates[result.bodyStatus] ?? bodyStates.not_captured;
        return;
      }
      status.textContent = '';
      const reader = scrollRegion(`${event.stage} 正文`, 'trace-body-reader');
      reader.append(el('pre', JSON.stringify(result.body, null, 2)));
      content.append(reader);
    } catch (error) {
      if (!fresh() || pending !== request) return;
      if (error.status === 401 || error.status === 403) {
        status.textContent = error.status === 401 ? '登录已失效，请重新登录后查看正文。' : '你没有权限查看正文。';
      } else if (error.status === 404) {
        status.textContent = '该事件已不可用，请刷新请求详情。';
      } else {
        status.textContent = '正文暂时无法加载。';
        retry = true;
        toggle.textContent = '重试加载正文';
      }
    }
  }, 'quiet');
  toggle.setAttribute('aria-expanded', 'false');
  toggle.setAttribute('aria-controls', content.id);
  section.append(toggle, content);
  return section;
}

async function timeline({ view, fresh, isDemoAdmin = false, dockRefresh }, query, id) {
  const back = new URLSearchParams(query);
  back.delete('trace');
  const backLink = link('返回请求列表', back);
  backLink.className = 'back-link';
  backLink.prepend(icon('M10 3.5L5.5 8 10 12.5', 'back-chevron', 15));
  const detailBar = el('div', null, 'trace-detail-bar');
  detailBar.append(backLink);
  dockRefresh?.(detailBar, { describedBy: 'title' });
  const loading = el('p', '正在加载请求时间线…');
  loading.setAttribute('role', 'status');
  view.append(detailBar, loading);
  const request = await api('traces/' + encodeURIComponent(id));
  if (!fresh()) return;
  loading.remove();
  const panel = el('section', null, 'panel trace-results trace-detail');
  const head = el('header', null, 'trace-detail-head');
  const heading = el('h2', knownLabel(statuses, request.outcome, '未知状态'));
  heading.dataset.tone = traceStatusTone(request.outcome, { delivery: true });
  const metaText = [date.format(request.started), label(platforms, request.platform), request.slot].filter(Boolean).join(' · ');
  head.append(heading, el('p', request.id, 'mono'), el('p', metaText, 'trace-detail-meta'));
  panel.append(head);
  if (isDemoAdmin) {
    panel.append(el('p', '演示管理员仅可查看本人追踪记录与执行汇总，原始请求与响应正文已隐藏。', 'demo-trace-note'));
  }
  panel.append(renderTraceExecution(request));
  const events = el('ol', null, 'trace-events');
  for (const event of request.events) {
    const row = el('li');
    const statusText = eventStatusLabel(event);
    const stage = isGenerationCheckEvent(event)
      ? (event.stage === 'review.check' ? '核对项' : '核对结论')
      : (reviewStages.get(event.stage) ?? (event.stage.startsWith('review.') ? '审核' : event.stage));
    const title = el('strong');
    if (isReviewEvent(event)) {
      row.className = 'trace-event-review';
      const statusNode = el('span', statusText, 'trace-event-status');
      statusNode.dataset.tone = traceStatusTone(event.status);
      title.append(stage + ' · ', statusNode);
    } else {
      title.textContent = stage + ' · ' + statusText;
    }
    row.append(el('time', date.format(event.at)), title);
    const details = formatTraceEventDetails(event);
    events.append(row);
    if (isReviewEvent(event)) {
      const meta = el('small', null, 'trace-review-details');
      const items = isConfigSkipped(event) ? details.filter(text => text !== statusText) : details;
      for (const text of items) meta.append(el('span', text));
      if (items.length) row.append(meta);
      continue;
    }
    if (details.length) row.append(el('small', details.join(' · ')));
    if (isDemoAdmin) {
      if (event.bodyStatus === 'stored') row.append(el('small', '演示管理员不可查看原始正文。'));
    } else if (event.bodyStatus === 'stored' || ['model.request', 'model.response'].includes(event.stage)) {
      row.append(eventBody(id, event, fresh));
    }
  }
  if (request.events.length) {
    panel.append(el('h3', '事件时间线', 'trace-timeline-heading'));
    const contents = scrollRegion('请求阶段时间线', 'trace-timeline');
    contents.append(events);
    panel.append(contents);
  } else {
    panel.append(el('p', '该请求尚无阶段记录。'));
  }
  if (request.truncated) panel.append(el('p', '此处显示前 500 个阶段，上方执行汇总已统计全部计量事件。'));
  view.append(panel);
}

export async function traces(ui, query) {
  const { view, fresh, fail, isDemoAdmin = false } = ui;
  if (query.has('trace')) {
    try { await timeline(ui, query, query.get('trace')); }
    catch (error) {
      if (fresh()) {
        ui.undockRefresh?.({ hidden: true });
        view.querySelector('[role=status]')?.remove();
        fail(error);
      }
    }
    return;
  }
  if (isDemoAdmin) {
    view.append(el('p', '当前仅展示本人临时访问产生的请求追踪；候选标识与原始正文已脱敏隐藏。', 'demo-trace-note'));
  }
  view.append(filterForm(query));
  const statusBar = el('div', null, 'trace-status-bar');
  const state = el('p', '正在查询请求…');
  state.setAttribute('role', 'status');
  statusBar.append(state);
  ui.dockRefresh?.(statusBar, { describedBy: 'title' });
  view.append(statusBar);
  try {
    const { rows, next } = await api('traces?' + query);
    if (!fresh()) return;
    if (!rows.length) {
      state.textContent = '没有匹配的请求。可以清除筛选，或稍后刷新查看新请求。';
      return;
    }
    state.textContent = `本页 ${rows.length} 条请求`;
    view.append(traceTable(rows, query));
    const paging = el('div', null, 'actions');
    if (query.has('cursor')) {
      const first = new URLSearchParams(query);
      first.delete('cursor');
      paging.append(link('返回第一页', first));
    }
    if (next) {
      const params = new URLSearchParams(query);
      params.set('cursor', next);
      paging.append(link('下一页', params));
    }
    view.append(paging);
  } catch (error) {
    if (fresh()) {
      ui.undockRefresh?.({ hidden: true });
      statusBar.remove();
      fail(error);
    }
  }
}
