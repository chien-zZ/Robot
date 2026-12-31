import { button, element as el, refreshButton } from './ui.js';
import { enhanceSelect } from './select.js';
import { fetchAdminUserEvents } from './admin-users-api.js';
import { buildPresenceSummary, buildStatusTag, formatBeijingTimestamp, roleText, validIsoDate } from './users-table.js';

const EVENT_GROUPS = [
  ['changes', '变更记录'],
  ['login', '登录记录'],
  ['all', '全部记录'],
];

const CHANGE_KINDS = [
  ['account_created', '创建账号'],
  ['role_changed', '角色变更'],
  ['account_disabled', '停用账号'],
  ['account_enabled', '启用账号'],
  ['password_reset', '重置密码'],
  ['sessions_revoked', '强制退出会话'],
];

const LOGIN_KINDS = [
  ['login_success', '登录成功'],
  ['login_failed', '登录失败'],
];

const GROUP_KIND_OPTIONS = {
  changes: [['', '全部变更'], ...CHANGE_KINDS],
  login: [['', '全部登录'], ...LOGIN_KINDS],
  all: [['', '全部类型'], ...CHANGE_KINDS, ...LOGIN_KINDS],
};

const EVENT_META = {
  account_created: { label: '创建账号', tone: 'success' },
  role_changed: { label: '角色已变更', tone: 'info' },
  account_disabled: { label: '账号已停用', tone: 'danger' },
  account_enabled: { label: '账号已启用', tone: 'success' },
  password_reset: { label: '已重置密码', tone: 'warning' },
  sessions_revoked: { label: '已强制退出全部会话', tone: 'warning' },
  login_success: { label: '登录成功', tone: 'success' },
  login_failed: { label: '登录失败', tone: 'danger' },
};

function describeEventTransition(item) {
  if (item.kind === 'account_created') {
    return item.toRole ? `初始角色：${roleText(item.toRole)}` : '初始角色：历史未记录';
  }
  if (item.kind === 'role_changed') {
    if (item.fromRole && item.toRole) return `角色变更：${roleText(item.fromRole)} → ${roleText(item.toRole)}`;
    return '角色明细未记录（历史事件）';
  }
  return '';
}

function buildEventRow(item) {
  const meta = Object.hasOwn(EVENT_META, item.kind)
    ? EVENT_META[item.kind]
    : { label: item.kind || '账号事件', tone: 'info' };
  const li = el('li', null, `user-event-item tone-${meta.tone}`);
  const row = el('div', null, 'user-event-row');
  const titleWrap = el('span', null, 'user-event-title');
  const dot = el('span', null, 'user-event-dot');
  dot.setAttribute('aria-hidden', 'true');
  titleWrap.append(dot, el('strong', meta.label, 'user-event-kind'));
  const timeFmt = formatBeijingTimestamp(item.occurredAt, { emptyText: '时间未知' });
  const timeEl = el('time', timeFmt.text, 'user-event-time');
  if (item.occurredAt) {
    timeEl.dateTime = item.occurredAt;
    timeEl.title = timeFmt.tooltip;
  }
  row.append(titleWrap, timeEl);
  li.append(row);
  const transition = describeEventTransition(item);
  if (transition) li.append(el('small', transition, 'user-event-transition'));
  if (item.actorEmail) li.append(el('small', `操作人：${item.actorEmail}`, 'user-event-actor'));
  return li;
}

function finishDrawerBody(body, nodes, preserveScroll) {
  const { scrollTop, scrollLeft } = body;
  const focusInFooter = Boolean(body.querySelector('.user-events-footer')?.contains(document.activeElement));
  body.replaceChildren(...nodes);
  if (preserveScroll) {
    body.scrollTop = scrollTop;
    body.scrollLeft = scrollLeft;
  } else if (typeof body.scrollTo === 'function') {
    body.scrollTo({ top: 0, left: 0, behavior: 'instant' });
  } else {
    body.scrollTop = 0;
    body.scrollLeft = 0;
  }
  if (preserveScroll && focusInFooter) {
    (body.querySelector('.user-events-footer button:not(:disabled)') || body).focus({ preventScroll: true });
  }
}

function renderDrawerBody(body, state, { onRetry, onLoadMore, onResetFilters, preserveScroll = false }) {
  if (state.status === 'loading') {
    body.setAttribute('aria-busy', 'true');
    const wrap = el('div', null, 'user-events-loading');
    const status = el('p', '正在加载账号历史记录…', 'user-events-status');
    status.setAttribute('role', 'status');
    const skel = el('div', null, 'model-loading-skeleton');
    skel.setAttribute('aria-hidden', 'true');
    skel.innerHTML = '<div class="model-skeleton-bar model-skeleton-input"></div>'
      + '<div class="model-skeleton-bar model-skeleton-short"></div>';
    wrap.append(status, skel);
    return finishDrawerBody(body, [wrap], preserveScroll);
  }
  body.removeAttribute('aria-busy');
  if (state.status === 'error' || state.status === 'forbidden') {
    const box = el('div', null, `user-events-state is-${state.status}`);
    const alert = el('p', state.error, 'admin-state-error');
    alert.setAttribute('role', 'alert');
    box.append(alert);
    if (state.status === 'error') box.append(button('重试', onRetry, 'secondary'));
    return finishDrawerBody(body, [box], preserveScroll);
  }
  if (!state.items.length) {
    const filtered = Boolean(state.filters.kind || state.filters.from || state.filters.to);
    const empty = el('div', null, 'user-events-state is-empty');
    empty.append(
      el('p', filtered ? '没有符合条件的历史记录' : '当前分类暂无记录'),
      el('small', filtered
        ? '请尝试调整事件类型或日期范围，或切换其他记录分类。'
        : '该账号产生对应变更或登录尝试后，记录会按时间倒序显示在这里。'),
    );
    if (filtered) empty.append(button('清除记录筛选', onResetFilters, 'secondary'));
    return finishDrawerBody(body, [empty], preserveScroll);
  }
  const ol = el('ol', null, 'user-events-list');
  for (const item of state.items) ol.append(buildEventRow(item));
  const footer = el('div', null, 'user-events-footer');
  if (state.moreError) {
    const alert = el('p', state.moreError, 'admin-state-error');
    alert.setAttribute('role', 'alert');
    footer.append(alert, button('重试加载', onLoadMore, 'secondary'));
  } else if (state.nextCursor) {
    const moreBtn = button(state.loadingMore ? '正在加载…' : '加载更早记录', onLoadMore, 'secondary');
    moreBtn.disabled = state.loadingMore;
    moreBtn.dataset.action = 'load-more-events';
    footer.append(moreBtn);
  } else {
    footer.append(el('small', '已显示全部记录', 'user-events-end'));
  }
  finishDrawerBody(body, [ol, footer], preserveScroll);
}

function populateKindOptions(select, group, currentKind) {
  const options = GROUP_KIND_OPTIONS[group] || GROUP_KIND_OPTIONS.changes;
  select.replaceChildren();
  for (const [val, text] of options) {
    const opt = el('option', text);
    opt.value = val;
    select.append(opt);
  }
  const allowed = options.some(([val]) => val === currentKind);
  select.value = allowed ? currentKind : '';
  const valNode = select.parentElement?.querySelector('.select-value');
  const selected = select.selectedOptions[0] ?? select.options[0];
  if (valNode && selected) valNode.textContent = selected.textContent;
  return select.value;
}

function buildDrawerChrome({ onRefresh, onClose, onSwitchGroup }) {
  const head = el('header', null, 'history-drawer-head');
  const headCopy = el('div', null, 'history-drawer-copy');
  const title = el('h2', '账号历史记录');
  title.id = 'history-drawer-title';
  title.tabIndex = -1;
  const metaRow = el('div', null, 'history-drawer-meta');
  headCopy.append(title, metaRow);

  const headActions = el('div', null, 'history-drawer-head-actions');
  const refreshBtn = refreshButton(onRefresh, {
    className: 'quiet history-drawer-refresh',
    describedBy: title.id,
  });
  refreshBtn.dataset.action = 'refresh-events';
  const closeBtn = button('关闭', onClose, 'quiet history-drawer-close');
  closeBtn.dataset.action = 'close-history';
  closeBtn.setAttribute('aria-label', '关闭历史记录');
  headActions.append(refreshBtn, closeBtn);
  head.append(headCopy, headActions);

  const tabsBar = el('div', null, 'history-drawer-tabs');
  tabsBar.setAttribute('role', 'tablist');
  tabsBar.setAttribute('aria-label', '历史记录分类');
  const tabBtns = new Map();
  for (const [group, label] of EVENT_GROUPS) {
    const btn = button(label, () => onSwitchGroup(group), 'history-drawer-tab');
    btn.setAttribute('role', 'tab');
    btn.dataset.eventGroup = group;
    btn.setAttribute('aria-selected', String(group === 'changes'));
    btn.addEventListener('keydown', event => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      const idx = EVENT_GROUPS.findIndex(([key]) => key === group);
      const next = EVENT_GROUPS[(idx + (event.key === 'ArrowRight' ? 1 : -1) + EVENT_GROUPS.length) % EVENT_GROUPS.length][0];
      onSwitchGroup(next);
      tabBtns.get(next)?.focus();
    });
    tabBtns.set(group, btn);
    tabsBar.append(btn);
  }
  return { head, title, metaRow, refreshBtn, closeBtn, tabsBar, tabBtns };
}

function buildDrawerFilters({ onKindChange, onDateApply, onReset }) {
  const form = el('form', null, 'history-drawer-filters');
  form.noValidate = true;
  const kindSelect = el('select');
  kindSelect.name = 'kind';
  kindSelect.setAttribute('aria-label', '按事件类型筛选');
  populateKindOptions(kindSelect, 'changes', '');
  const kindBox = enhanceSelect(kindSelect);

  const fromInput = el('input');
  Object.assign(fromInput, { type: 'date', name: 'from' });
  fromInput.setAttribute('aria-label', '历史开始日期');
  const toInput = el('input');
  Object.assign(toInput, { type: 'date', name: 'to' });
  toInput.setAttribute('aria-label', '历史结束日期');
  const fromField = el('label', '开始日期', 'history-date-field');
  fromField.append(fromInput);
  const toField = el('label', '结束日期', 'history-date-field');
  toField.append(toInput);
  const resetBtn = button('重置', onReset, 'quiet history-filter-reset');
  resetBtn.dataset.action = 'reset-event-filters';
  resetBtn.hidden = true;
  const dateErr = el('p', '', 'field-error history-date-error');
  dateErr.setAttribute('role', 'alert');

  kindSelect.addEventListener('change', () => onKindChange(kindSelect.value));
  fromInput.addEventListener('change', onDateApply);
  toInput.addEventListener('change', onDateApply);
  form.addEventListener('submit', event => { event.preventDefault(); onDateApply(); });
  form.append(kindBox, fromField, toField, resetBtn, dateErr);
  return { form, kindSelect, fromInput, toInput, resetBtn, dateErr };
}

function createDrawerLoader(ui, dialog, state, syncBody) {
  let seq = 0;
  let ctrl = null;
  const abort = () => {
    ctrl?.abort();
    ctrl = null;
    seq += 1;
  };
  async function load({ append = false } = {}) {
    if (!state.open || !state.user) return;
    const targetId = state.user.id;
    if (append) {
      if (state.loadingMore || !state.nextCursor) return;
      state.loadingMore = true;
      state.moreError = '';
      syncBody({ preserveScroll: true });
    } else {
      abort();
      Object.assign(state, { status: 'loading', items: [], nextCursor: null, error: '', loadingMore: false, moreError: '' });
      syncBody({ preserveScroll: false });
    }
    const mySeq = seq;
    const reqCtrl = new AbortController();
    ctrl = reqCtrl;
    const isCurrent = () => !reqCtrl.signal.aborted && ui.fresh() && state.open && mySeq === seq && state.user?.id === targetId;
    try {
      const page = await fetchAdminUserEvents(targetId, {
        ...state.filters, before: append ? state.nextCursor : null, signal: reqCtrl.signal,
      });
      if (!isCurrent()) return;
      ctrl = null;
      Object.assign(state, {
        status: 'ready',
        items: append ? [...state.items, ...page.events] : page.events,
        nextCursor: page.nextCursor, error: '', loadingMore: false, moreError: '',
      });
      syncBody({ preserveScroll: append });
    } catch (error) {
      if (!isCurrent()) return;
      ctrl = null;
      if (error.status === 401) {
        dialog.close();
        return ui.fail(error);
      }
      if (error.status === 403) {
        await ui.fail(error);
        if (!isCurrent()) return;
        Object.assign(state, { status: 'forbidden', items: [], nextCursor: null, error: error.message, loadingMore: false, moreError: '' });
        return syncBody({ preserveScroll: false });
      }
      if (append) Object.assign(state, { loadingMore: false, moreError: error.message || '加载更早记录失败，请重试。' });
      else Object.assign(state, { status: 'error', items: [], nextCursor: null, error: error.message || '无法加载账号历史记录。' });
      syncBody({ preserveScroll: append });
    }
  }
  return { load, abort };
}

function createDrawerActions({ state, chrome, filtersUi, loader, getCurrentAccountId }) {
  const syncTabs = () => {
    for (const [group, btn] of chrome.tabBtns) {
      btn.setAttribute('aria-selected', String(group === state.filters.group));
    }
    filtersUi.resetBtn.hidden = !(state.filters.kind || state.filters.from || state.filters.to);
  };
  const syncHeader = () => {
    if (!state.user) return;
    chrome.title.textContent = `${state.user.email} · 历史记录`;
    chrome.metaRow.replaceChildren();
    if (getCurrentAccountId?.() === state.user.id) chrome.metaRow.append(el('span', '当前账号', 'accounts-self-badge'));
    const loginFmt = formatBeijingTimestamp(state.user.lastLoginAt);
    const loginSmall = el('small', `最近登录：${loginFmt.text}`, 'history-drawer-login');
    if (loginFmt.tooltip) loginSmall.title = loginFmt.tooltip;
    const presence = buildPresenceSummary(state.user);
    chrome.metaRow.append(
      el('span', roleText(state.user.role), state.user.role === 'admin' ? 'user-role is-admin' : 'user-role'),
      buildStatusTag(state.user.status),
      presence.badge,
      presence.sessions,
      loginSmall,
    );
  };
  const switchGroup = group => {
    if (state.filters.group === group) return;
    const kind = populateKindOptions(filtersUi.kindSelect, group, state.filters.kind);
    state.filters = { ...state.filters, group, kind };
    syncTabs();
    loader.load();
  };
  const applyDates = () => {
    filtersUi.dateErr.textContent = '';
    const from = filtersUi.fromInput.value.trim();
    const to = filtersUi.toInput.value.trim();
    if (from && !validIsoDate(from)) { filtersUi.dateErr.textContent = '请选择有效的开始日期。'; return; }
    if (to && !validIsoDate(to)) { filtersUi.dateErr.textContent = '请选择有效的结束日期。'; return; }
    if (from && to && from > to) { filtersUi.dateErr.textContent = '开始日期不能晚于结束日期。'; return; }
    state.filters = { ...state.filters, from, to };
    syncTabs();
    loader.load();
  };
  const resetEventFilters = () => {
    filtersUi.dateErr.textContent = '';
    filtersUi.fromInput.value = '';
    filtersUi.toInput.value = '';
    populateKindOptions(filtersUi.kindSelect, state.filters.group, '');
    state.filters = { ...state.filters, kind: '', from: '', to: '' };
    syncTabs();
    loader.load();
  };
  return { syncTabs, syncHeader, switchGroup, applyDates, resetEventFilters };
}

export function createHistoryDrawer(ui, { getCurrentAccountId }) {
  const dialog = el('dialog', null, 'account-history-drawer');
  dialog.setAttribute('aria-labelledby', 'history-drawer-title');
  const shell = el('div', null, 'history-drawer-shell');
  const body = el('div', null, 'history-drawer-body');
  body.tabIndex = 0;
  body.setAttribute('role', 'region');
  body.setAttribute('aria-label', '账号历史事件列表');

  const state = {
    open: false, user: null, opener: null, status: 'idle', items: [], nextCursor: null,
    error: '', loadingMore: false, moreError: '',
    filters: { group: 'changes', kind: '', from: '', to: '' },
  };
  let actions;
  const loader = createDrawerLoader(ui, dialog, state, ({ preserveScroll = false } = {}) => {
    chrome.refreshBtn.disabled = state.status === 'loading' || state.loadingMore;
    renderDrawerBody(body, state, {
      onRetry: () => loader.load(),
      onLoadMore: () => loader.load({ append: true }),
      onResetFilters: () => actions.resetEventFilters(),
      preserveScroll,
    });
  });
  const chrome = buildDrawerChrome({
    onRefresh: () => loader.load(),
    onClose: () => dialog.close(),
    onSwitchGroup: group => actions.switchGroup(group),
  });
  const filtersUi = buildDrawerFilters({
    onKindChange: kind => { state.filters = { ...state.filters, kind }; actions.syncTabs(); loader.load(); },
    onDateApply: () => actions.applyDates(),
    onReset: () => actions.resetEventFilters(),
  });
  actions = createDrawerActions({ state, chrome, filtersUi, loader, getCurrentAccountId });

  shell.append(chrome.head, chrome.tabsBar, filtersUi.form, body);
  dialog.append(shell);
  dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
  dialog.addEventListener('close', () => {
    const prevUserId = state.user?.id;
    const prevOpener = state.opener;
    Object.assign(state, { open: false, user: null, opener: null });
    loader.abort();
    if (prevOpener?.isConnected && !prevOpener.disabled) return prevOpener.focus();
    if (prevUserId) ui.view.querySelector(`[data-action="history"][data-user-id="${prevUserId}"]`)?.focus();
  });

  return {
    dialog,
    open(user, opener) {
      Object.assign(state, { open: true, user, opener: opener ?? null, filters: { group: 'changes', kind: '', from: '', to: '' } });
      filtersUi.fromInput.value = '';
      filtersUi.toInput.value = '';
      filtersUi.dateErr.textContent = '';
      populateKindOptions(filtersUi.kindSelect, 'changes', '');
      actions.syncHeader();
      actions.syncTabs();
      if (!dialog.hasAttribute('open')) dialog.showModal();
      chrome.closeBtn.focus();
      loader.load();
    },
    syncUser(updated) {
      if (!state.open || !updated || state.user?.id !== updated.id) return;
      state.user = updated;
      actions.syncHeader();
      loader.load();
    },
    close() { if (dialog.hasAttribute('open')) dialog.close(); },
  };
}
