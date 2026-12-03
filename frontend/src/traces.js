import { api, button, element as el, scrollRegion } from './ui.js';
import { enhanceSelect, icon } from './select.js';

const platforms = { qq: 'QQ', wechat: '微信', web: '网页', console: '管理台', knowledge: '知识库' };
const statuses = {
  confirmed: '平台已确认', rejected: '平台拒绝', unconfirmed: '送达未确认', accepted: '微信服务已受理',
  queued: '已进入发送队列', submitting: '正在提交发送', http_response: '已返回网页响应',
  authorization_changed: '授权已变更', not_authorized: '未获回复授权', not_eligible: '不符合触发条件',
  duplicate: '重复事件', blocked: '审核未通过', invalid_verdict: '审核判定无效', ROLE_CHANGE: '角色变更',
  POLICY_VIOLATION: '违反回复规则', ALLOW: '审核通过', timeout: '模型超时', network_error: '模型网络错误',
  http_error: 'HTTP 请求失败', invalid_json: '模型响应格式错误', running: '处理中', ended: '处理结束',
  failed: '处理失败', sent: '提醒已发送', revoked: '已撤销', prepare_failed: '发送准备失败',
  attempt_failed: '候选尝试失败', switched: '已切换备选模型',
};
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
  for (const [value, text] of [['', '全部平台'], ...Object.entries(platforms)]) {
    const option = el('option', text);
    option.value = value;
    platform.append(option);
  }
  platform.value = query.get('platform') ?? '';
  const platformLabel = el('label', '平台');
  platformLabel.append(enhanceSelect(platform));
  form.append(platformLabel, filterField('slot', '实例', 'qq-01', query));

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
  for (const title of ['开始时间', '平台 / 实例', '结果', '追踪编号']) {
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
    tr.append(el('td', date.format(row.started)), el('td', [label(platforms, row.platform), row.slot].filter(Boolean).join(' · ')),
      el('td', label(statuses, row.outcome)));
    tr.insertCell().append(link(row.id, params));
  }
  const content = el('div', null, 'panel trace-results');
  content.setAttribute('role', 'region');
  content.setAttribute('aria-label', '请求追踪结果');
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

async function timeline({ view, fresh }, query, id) {
  const back = new URLSearchParams(query);
  back.delete('trace');
  const backLink = link('返回请求列表', back);
  backLink.className = 'back-link';
  backLink.prepend(icon('M10 3.5L5.5 8 10 12.5', 'back-chevron', 15));
  const loading = el('p', '正在加载请求时间线…');
  loading.setAttribute('role', 'status');
  view.append(backLink, loading);
  const request = await api('traces/' + encodeURIComponent(id));
  if (!fresh()) return;
  loading.remove();
  const panel = el('section', null, 'panel trace-results trace-detail');
  panel.append(el('h2', label(statuses, request.outcome)), el('p', request.id, 'mono'),
    el('p', [date.format(request.started), label(platforms, request.platform), request.slot].filter(Boolean).join(' · ')));
  const events = el('ol', null, 'trace-events');
  for (const event of request.events) {
    const row = el('li');
    row.append(el('time', date.format(event.at)), el('strong', event.stage + ' · ' + label(statuses, event.status)));
    const details = Object.entries(event.detail).map(([key, value]) => `${key} ${value}`);
    if (event.tool) details.unshift(event.tool);
    if (details.length) row.append(el('small', details.join(' · ')));
    if (event.bodyStatus === 'stored' || ['model.request', 'model.response'].includes(event.stage)) {
      row.append(eventBody(id, event, fresh));
    }
    events.append(row);
  }
  if (request.events.length) {
    const contents = el('div', null, 'trace-timeline');
    contents.setAttribute('role', 'region');
    contents.setAttribute('aria-label', '请求阶段时间线');
    contents.append(events);
    panel.append(contents);
  } else {
    panel.append(el('p', '该请求尚无阶段记录。'));
  }
  if (request.truncated) panel.append(el('p', '此处显示前 500 个阶段。'));
  view.append(panel);
}

export async function traces(ui, query) {
  const { view, fresh, fail } = ui;
  if (query.has('trace')) {
    try { await timeline(ui, query, query.get('trace')); }
    catch (error) { if (fresh()) { view.querySelector('[role=status]')?.remove(); fail(error); } }
    return;
  }
  view.append(filterForm(query));
  const state = el('p', '正在查询请求…');
  state.setAttribute('role', 'status');
  view.append(state);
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
  } catch (error) { if (fresh()) { state.remove(); fail(error); } }
}
