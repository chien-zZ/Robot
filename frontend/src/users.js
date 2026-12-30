import { button, element as el, refreshButton, scrollRegion } from './ui.js';
import {
  fetchAdminUserEvents, fetchAdminUsers, patchAdminUser, resetAdminUserPassword,
} from './admin-users-api.js';
import { createResetPasswordDialog, createUserActionDialog } from './users-dialogs.js';
import { passesWorkspace } from './admin-passes.js';

const ROLE_LABELS = { admin: '管理员', user: '普通用户' };
const STATUS_LABELS = { active: '已启用', disabled: '已停用' };
const EVENT_META = {
  login_success: { label: '登录成功', tone: 'success' },
  login_failed: { label: '登录失败', tone: 'danger' },
  role_changed: { label: '角色已变更', tone: 'info' },
  account_disabled: { label: '账号已停用', tone: 'danger' },
  account_enabled: { label: '账号已启用', tone: 'success' },
  password_reset: { label: '已重置密码', tone: 'warning' },
};
const DATE_FMT = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});

let lastSelectedUserId = null;

const LOADING_HTML = `
  <h2></h2>
  <p class="model-loading-status" role="status"></p>
  <div class="model-loading-skeleton" aria-hidden="true">
    <div class="model-skeleton-bar model-skeleton-short"></div>
    <div class="model-skeleton-bar model-skeleton-input"></div>
    <div class="model-skeleton-card"></div>
  </div>`;

const roleText = role => (Object.hasOwn(ROLE_LABELS, role) ? ROLE_LABELS[role] : (role || '未知'));
const statusText = status => (Object.hasOwn(STATUS_LABELS, status) ? STATUS_LABELS[status] : (status || '未知'));

function formatDateTime(iso, emptyText = '暂无登录记录') {
  if (!iso) return emptyText;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.valueOf())) return iso;
  return DATE_FMT.format(parsed);
}

export function renderAdminLoading(heading, message) {
  const panel = el('section', null, 'panel model-loading admin-state-panel');
  panel.setAttribute('aria-busy', 'true');
  panel.innerHTML = LOADING_HTML;
  panel.querySelector('h2').textContent = heading;
  panel.querySelector('[role=status]').textContent = message;
  return panel;
}

export async function handleAdminLoadError(ui, error, { heading, forbiddenHeading }) {
  if (!ui.fresh()) return;
  if (error.status === 401) return ui.fail(error);
  if (error.status === 403) {
    await ui.fail(error);
    if (!ui.fresh()) return;
    const notice = document.querySelector('#notice');
    if (notice) notice.textContent = '';
  }
  ui.undockRefresh?.({ hidden: true });
  const panel = el('section', null, 'panel empty-state admin-state-panel');
  const detail = el('p', error.message, 'admin-state-error');
  detail.setAttribute('role', 'alert');
  panel.append(
    el('h2', error.status === 403 ? forbiddenHeading : heading),
    detail,
    button('重试', () => ui.reload(), 'primary'),
  );
  ui.view.replaceChildren(panel);
}

function buildStatusTag(status) {
  return el('span', statusText(status), status === 'disabled' ? 'tag tag-disabled' : 'tag active');
}

function buildUsersSummary(list) {
  const admins = list.filter(item => item.role === 'admin').length;
  const disabled = list.filter(item => item.status === 'disabled').length;
  const base = `管理员 ${admins} · 普通用户 ${list.length - admins}`;
  return disabled ? `${base} · 已停用 ${disabled}` : base;
}

function buildUsersTable(list, selectedId, onSelect) {
  const table = el('table', null, 'users-table');
  table.setAttribute('aria-labelledby', 'users-list-title');
  table.innerHTML = '<thead><tr><th scope="col">电子邮箱</th><th scope="col">角色</th>'
    + '<th scope="col">状态</th><th scope="col">最近登录</th></tr></thead>';
  const tbody = table.createTBody();
  for (const item of list) {
    const tr = tbody.insertRow();
    tr.dataset.userId = item.id;
    const choose = button('', () => onSelect(item.id), 'user-select');
    choose.dataset.userId = item.id;
    choose.setAttribute('aria-pressed', String(item.id === selectedId));
    choose.append(el('strong', item.email || '—', 'user-email'));
    const emailCell = el('td');
    emailCell.append(choose);

    const roleCell = el('td', roleText(item.role), item.role === 'admin' ? 'user-role is-admin' : 'user-role');
    const statusCell = el('td');
    statusCell.append(buildStatusTag(item.status));

    const loginCell = el('td', null, 'user-login-cell');
    const loginNode = item.lastLoginAt
      ? el('time', formatDateTime(item.lastLoginAt), 'user-last-login')
      : el('span', '暂无登录记录', 'user-last-login is-empty');
    if (item.lastLoginAt) loginNode.dateTime = item.lastLoginAt;
    loginCell.append(loginNode);
    tr.append(emailCell, roleCell, statusCell, loginCell);
  }
  return table;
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
  const timeEl = el('time', formatDateTime(item.occurredAt, '时间未知'), 'user-event-time');
  if (item.occurredAt) timeEl.dateTime = item.occurredAt;
  row.append(titleWrap, timeEl);
  li.append(row);
  if (item.actorEmail) li.append(el('small', `操作人：${item.actorEmail}`, 'user-event-actor'));
  return li;
}

function renderEventsBody(container, state, { onRetry, onLoadMore, preserveScroll = false }) {
  const { scrollTop, scrollLeft } = container;
  const finish = (...nodes) => {
    const focusInFooter = Boolean(container.querySelector('.user-events-footer')?.contains(document.activeElement));
    container.replaceChildren(...nodes);
    if (preserveScroll) {
      container.scrollTop = scrollTop;
      container.scrollLeft = scrollLeft;
    } else if (typeof container.scrollTo === 'function') {
      container.scrollTo({ top: 0, left: 0, behavior: 'instant' });
    } else {
      container.scrollTop = 0;
      container.scrollLeft = 0;
    }
    if (preserveScroll && focusInFooter) {
      (container.querySelector('.user-events-footer button:not(:disabled)') || container).focus({ preventScroll: true });
    }
  };
  if (state.status === 'loading') {
    container.setAttribute('aria-busy', 'true');
    const wrap = el('div', null, 'user-events-loading');
    const status = el('p', '正在加载登录与变更记录…', 'user-events-status');
    status.setAttribute('role', 'status');
    const skel = el('div', null, 'model-loading-skeleton');
    skel.setAttribute('aria-hidden', 'true');
    skel.innerHTML = '<div class="model-skeleton-bar model-skeleton-input"></div>'
      + '<div class="model-skeleton-bar model-skeleton-short"></div>';
    wrap.append(status, skel);
    return finish(wrap);
  }
  container.removeAttribute('aria-busy');
  if (state.status === 'error' || state.status === 'forbidden') {
    const box = el('div', null, `user-events-state is-${state.status}`);
    const alert = el('p', state.error, 'admin-state-error');
    alert.setAttribute('role', 'alert');
    box.append(alert);
    if (state.status === 'error') box.append(button('重试', onRetry, 'secondary'));
    return finish(box);
  }
  if (!state.items.length) {
    const empty = el('div', null, 'user-events-state is-empty');
    empty.append(
      el('p', '暂无登录或管理记录'),
      el('small', '该账号产生登录尝试或管理员操作后，记录会按时间倒序显示在这里。'),
    );
    return finish(empty);
  }
  const listEl = el('ol', null, 'user-events-list');
  for (const item of state.items) listEl.append(buildEventRow(item));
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
  finish(listEl, footer);
}

function buildActionRow(title, desc, btn) {
  const row = el('div', null, 'user-action-row');
  const copy = el('div', null, 'user-action-copy');
  copy.append(el('strong', title), el('small', desc));
  row.append(copy, btn);
  return row;
}

function buildDetailParts(user, { feedback, eventsState, handlers }) {
  const frag = document.createDocumentFragment();
  const head = el('header', null, 'user-detail-head');
  const heading = el('h2', user.email || '—');
  heading.id = 'user-detail-title';
  heading.tabIndex = -1;
  const meta = el('p', `角色：${roleText(user.role)} · 最近登录：${formatDateTime(user.lastLoginAt)}`, 'user-detail-meta');
  head.append(el('span', user.id, 'mono user-detail-id'), heading, buildStatusTag(user.status), meta);
  frag.append(head);

  const feedbackEl = el('p', feedback.text, 'user-feedback');
  feedbackEl.setAttribute('role', feedback.tone === 'error' ? 'alert' : 'status');
  feedbackEl.setAttribute('aria-live', 'polite');
  if (feedback.tone) feedbackEl.dataset.tone = feedback.tone;
  frag.append(feedbackEl);

  const actionsCard = el('div', null, 'user-action-list');
  const isAdmin = user.role === 'admin';
  const isDisabled = user.status === 'disabled';
  const roleBtn = button(isAdmin ? '改为普通用户' : '设为管理员', e => handlers.onRole(user, e.currentTarget), 'secondary');
  roleBtn.dataset.action = 'role';
  const resetBtn = button('重置密码', e => handlers.onReset(user, e.currentTarget), 'secondary');
  resetBtn.dataset.action = 'reset-password';
  const statusBtn = button(
    isDisabled ? '启用账号' : '停用账号',
    e => handlers.onStatus(user, e.currentTarget),
    isDisabled ? 'primary' : 'quiet destructive',
  );
  statusBtn.dataset.action = 'status';
  actionsCard.append(
    buildActionRow('账号角色', `当前为${roleText(user.role)}；变更后该账号现有会话将立即失效。`, roleBtn),
    buildActionRow('密码管理', '由管理员设置临时密码并私下告知用户，原会话将失效。', resetBtn),
    buildActionRow(
      '账号状态',
      isDisabled ? '当前已停用，无法登录；重新启用后需重新登录。' : '当前已启用；停用后无法登录且现有会话将立即失效。',
      statusBtn,
    ),
  );
  frag.append(actionsCard);

  const eventsSection = el('section', null, 'user-events-section');
  const eventsHead = el('div', null, 'user-events-head');
  const eventsHeading = el('h3', '登录与变更记录');
  eventsHeading.id = 'user-events-title';
  const refreshBtn = refreshButton(handlers.onRefreshEvents, {
    className: 'quiet user-events-refresh',
    describedBy: eventsHeading.id,
  });
  refreshBtn.dataset.action = 'refresh-events';
  refreshBtn.disabled = eventsState.status === 'loading' || eventsState.loadingMore;
  eventsHead.append(eventsHeading, refreshBtn);
  const eventsBody = scrollRegion('登录与变更记录', 'user-events-body');
  renderEventsBody(eventsBody, eventsState, {
    onRetry: handlers.onRefreshEvents,
    onLoadMore: handlers.onLoadMoreEvents,
  });
  eventsSection.append(eventsHead, eventsBody);
  frag.append(eventsSection);
  return { frag, eventsBody, refreshBtn };
}

function renderEmptyUsers(ui) {
  const panel = el('section', null, 'panel users-panel');
  const head = el('header', null, 'users-head');
  const copy = el('div', null, 'users-head-copy');
  const emptyHeading = el('h2', '全部账号 · 0');
  emptyHeading.id = 'users-list-title';
  copy.append(emptyHeading, el('small', '管理员 0 · 普通用户 0'));
  head.append(copy);
  ui.dockRefresh?.(head, { describedBy: emptyHeading.id });
  const empty = el('div', null, 'empty-state');
  empty.append(
    el('h3', '暂无账号记录'),
    el('p', '完成管理员初始化或启用注册发信后，新注册的账号会显示在这里。'),
    button('前往发信设置', () => { location.hash = 'smtp'; }, 'secondary'),
  );
  panel.append(head, empty);
  ui.view.replaceChildren(panel);
}

function createEventsController(ui, state, syncEventsUi) {
  let seq = 0;
  let controller = null;
  return async function loadEvents(targetId, { append = false } = {}) {
    if (append) {
      if (state.events.loadingMore || !state.events.nextCursor) return;
      state.events = { ...state.events, loadingMore: true, moreError: '' };
      syncEventsUi({ preserveScroll: true });
    } else {
      controller?.abort();
      seq += 1;
      state.events = { status: 'loading', items: [], nextCursor: null, error: '', loadingMore: false, moreError: '' };
      syncEventsUi({ preserveScroll: false });
    }
    const mySeq = seq;
    const reqCtrl = new AbortController();
    controller = reqCtrl;
    const cursor = append ? state.events.nextCursor : null;
    try {
      const page = await fetchAdminUserEvents(targetId, { before: cursor, signal: reqCtrl.signal });
      if (!ui.fresh() || mySeq !== seq || targetId !== state.selectedId) return;
      controller = null;
      state.events = {
        status: 'ready',
        items: append ? [...state.events.items, ...page.events] : page.events,
        nextCursor: page.nextCursor,
        error: '',
        loadingMore: false,
        moreError: '',
      };
      syncEventsUi({ preserveScroll: append });
    } catch (error) {
      if (reqCtrl.signal.aborted || !ui.fresh() || mySeq !== seq || targetId !== state.selectedId) return;
      controller = null;
      if (error.status === 401) return ui.fail(error);
      if (error.status === 403) {
        await ui.fail(error);
        if (!ui.fresh() || mySeq !== seq || targetId !== state.selectedId) return;
        state.events = { status: 'forbidden', items: [], nextCursor: null, error: error.message, loadingMore: false, moreError: '' };
        return syncEventsUi({ preserveScroll: false });
      }
      state.events = append
        ? { ...state.events, loadingMore: false, moreError: error.message || '加载更早记录失败，请重试。' }
        : { status: 'error', items: [], nextCursor: null, error: error.message || '无法加载账号记录。', loadingMore: false, moreError: '' };
      syncEventsUi({ preserveScroll: append });
    }
  };
}

function createUserHandlers({ state, actionDialog, resetDialog, applyUpdatedUser, setFeedback, loadEvents }) {
  return {
    onRole(user, opener) {
      const nextRole = user.role === 'admin' ? 'user' : 'admin';
      const nextLabel = roleText(nextRole);
      actionDialog.open({
        opener,
        focusSelector: '[data-action="role"]',
        title: `将账号改为${nextLabel}？`,
        paragraphs: [
          `目标账号：${user.email}`,
          `角色将从「${roleText(user.role)}」变更为「${nextLabel}」。变更后该账号的现有登录会话将立即失效，需要重新登录。`,
        ],
        confirmText: `确认改为${nextLabel}`,
        busyText: '正在保存…',
        tone: nextRole === 'user' ? 'danger' : 'primary',
        submit: () => patchAdminUser(user.id, { role: nextRole }),
        done: updated => applyUpdatedUser(updated, `已将 ${updated.email} 变更为${nextLabel}。`),
        onDenied: err => setFeedback('error', err.message),
      });
    },
    onStatus(user, opener) {
      const disabling = user.status !== 'disabled';
      actionDialog.open({
        opener,
        focusSelector: '[data-action="status"]',
        title: disabling ? '停用此账号？' : '重新启用此账号？',
        paragraphs: disabling
          ? [`目标账号：${user.email}`, '停用后该账号将无法登录，已登录的会话将立即失效；后续可随时重新启用。']
          : [`目标账号：${user.email}`, '重新启用后该账号可使用密码登录，此前失效的旧会话不会恢复。'],
        confirmText: disabling ? '确认停用' : '确认启用',
        busyText: disabling ? '正在停用…' : '正在启用…',
        tone: disabling ? 'danger' : 'primary',
        submit: () => patchAdminUser(user.id, { status: disabling ? 'disabled' : 'active' }),
        done: updated => applyUpdatedUser(updated, disabling ? `已停用账号 ${updated.email}。` : `已启用账号 ${updated.email}。`),
        onDenied: err => setFeedback('error', err.message),
      });
    },
    onReset(user, opener) {
      resetDialog.open({
        opener,
        focusSelector: '[data-action="reset-password"]',
        email: user.email,
        submit: temporaryPassword => resetAdminUserPassword(user.id, temporaryPassword),
        done: () => {
          setFeedback('success', `已为 ${user.email} 重置密码，请私下告知临时密码。`);
          loadEvents(user.id);
        },
        onDenied: err => setFeedback('error', err.message),
      });
    },
    onRefreshEvents: () => loadEvents(state.selectedId),
    onLoadMoreEvents: () => loadEvents(state.selectedId, { append: true }),
  };
}

function syncUsersTable(tableWrap, list, selectedId, onSelect) {
  const { scrollTop, scrollLeft } = tableWrap;
  tableWrap.replaceChildren(buildUsersTable(list, selectedId, onSelect));
  tableWrap.scrollTop = scrollTop;
  tableWrap.scrollLeft = scrollLeft;
}

function createUsersWorkspace(ui) {
  const workspace = el('div', null, 'users-workspace');
  const listPanel = el('section', null, 'panel users-panel');
  const listHead = el('header', null, 'users-head');
  const listCopy = el('div', null, 'users-head-copy');
  const listHeading = el('h2');
  listHeading.id = 'users-list-title';
  const listSummary = el('small');
  listCopy.append(listHeading, listSummary);
  listHead.append(listCopy);
  ui.dockRefresh?.(listHead, { describedBy: listHeading.id });
  listPanel.setAttribute('aria-labelledby', listHeading.id);
  const tableWrap = scrollRegion('全部账号列表', 'users-table-wrap');
  listPanel.append(listHead, tableWrap);
  const detailPanel = el('section', null, 'panel user-detail');
  detailPanel.setAttribute('aria-labelledby', 'user-detail-title');

  const actionDialog = createUserActionDialog(ui);
  const resetDialog = createResetPasswordDialog(ui);
  workspace.append(listPanel, detailPanel);
  ui.view.replaceChildren(workspace, actionDialog.dialog, resetDialog.dialog);
  return { listHeading, listSummary, tableWrap, detailPanel, actionDialog, resetDialog };
}

function mountUsersModeTabs(pageActions, activeTab) {
  if (!pageActions) return;
  const bar = el('div', null, 'users-mode-tabs');
  bar.setAttribute('role', 'tablist');
  bar.setAttribute('aria-label', '用户与通行证视图');
  const tabs = [
    ['accounts', '正式账号', '#users'],
    ['passes', '临时通行证', '#users?tab=passes'],
  ];
  for (const [key, label, hash] of tabs) {
    const btn = button(label, () => {
      if (key === activeTab) return;
      location.hash = hash;
    }, 'users-mode-tab');
    btn.setAttribute('role', 'tab');
    btn.dataset.usersTab = key;
    btn.setAttribute('aria-selected', String(key === activeTab));
    btn.addEventListener('keydown', event => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      location.hash = key === 'accounts' ? '#users?tab=passes' : '#users';
    });
    bar.append(btn);
  }
  pageActions.replaceChildren(bar);
}

export async function users(ui, query = new URLSearchParams()) {
  const activeTab = query?.get('tab') === 'passes' ? 'passes' : 'accounts';
  mountUsersModeTabs(ui.pageActions, activeTab);
  ui.setRefreshHidden?.(true);
  if (activeTab === 'passes') return passesWorkspace(ui);
  ui.view.replaceChildren(renderAdminLoading('账号列表', '正在加载用户列表…'));
  let list;
  try {
    list = await fetchAdminUsers();
  } catch (error) {
    return handleAdminLoadError(ui, error, { heading: '无法加载用户列表', forbiddenHeading: '无权查看用户列表' });
  }
  if (!ui.fresh()) return;
  if (!list.length) return renderEmptyUsers(ui);

  const selectedId = list.some(item => item.id === lastSelectedUserId) ? lastSelectedUserId : list[0].id;
  lastSelectedUserId = selectedId;
  const state = {
    list,
    selectedId,
    feedback: { tone: '', text: '' },
    events: { status: 'loading', items: [], nextCursor: null, error: '', loadingMore: false, moreError: '' },
  };
  const { listHeading, listSummary, tableWrap, detailPanel, actionDialog, resetDialog } = createUsersWorkspace(ui);

  let detailParts = null;
  const currentUser = () => state.list.find(item => item.id === state.selectedId) ?? state.list[0];
  const syncEventsUi = ({ preserveScroll = false } = {}) => {
    if (!detailParts) return renderDetail();
    detailParts.refreshBtn.disabled = state.events.status === 'loading' || state.events.loadingMore;
    renderEventsBody(detailParts.eventsBody, state.events, {
      onRetry: handlers.onRefreshEvents,
      onLoadMore: handlers.onLoadMoreEvents,
      preserveScroll,
    });
  };
  const loadEvents = createEventsController(ui, state, syncEventsUi);

  function renderList() {
    listHeading.textContent = `全部账号 · ${state.list.length}`;
    listSummary.textContent = buildUsersSummary(state.list);
    syncUsersTable(tableWrap, state.list, state.selectedId, selectUser);
  }

  function renderDetail() {
    detailParts = buildDetailParts(currentUser(), { feedback: state.feedback, eventsState: state.events, handlers });
    detailPanel.replaceChildren(detailParts.frag);
  }

  function selectUser(id) {
    if (id === state.selectedId) return;
    state.selectedId = id;
    lastSelectedUserId = id;
    state.feedback = { tone: '', text: '' };
    for (const btn of tableWrap.querySelectorAll('.user-select')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.userId === id));
    }
    renderDetail();
    loadEvents(id);
  }

  const handlers = createUserHandlers({
    state,
    actionDialog,
    resetDialog,
    loadEvents,
    setFeedback(tone, text) {
      state.feedback = { tone, text };
      renderDetail();
    },
    applyUpdatedUser(updated, message) {
      state.list = state.list.map(item => (item.id === updated.id ? updated : item));
      state.feedback = { tone: 'success', text: message };
      renderList();
      renderDetail();
      loadEvents(updated.id);
    },
  });

  renderList();
  renderDetail();
  await loadEvents(state.selectedId);
}
