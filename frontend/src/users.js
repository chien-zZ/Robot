import { button, element as el } from './ui.js';
import {
  createAdminUser, fetchAdminUsers, patchAdminUser, resetAdminUserPassword, signOutAdminUser,
} from './admin-users-api.js';
import {
  createCreateUserDialog, createResetPasswordDialog, createUserActionDialog,
} from './users-dialogs.js';
import {
  buildAccountsPagination, buildAccountsTable, createAccountsFilterBar,
  createRowMenuController, hasActiveFilters, roleText,
} from './users-table.js';
import { createHistoryDrawer } from './users-drawer.js';
import { createSessionPolicySection } from './users-session-policy.js';
import { passesWorkspace } from './admin-passes.js';

const LOADING_HTML = `
  <h2></h2>
  <p class="model-loading-status" role="status"></p>
  <div class="model-loading-skeleton" aria-hidden="true">
    <div class="model-skeleton-bar model-skeleton-short"></div>
    <div class="model-skeleton-bar model-skeleton-input"></div>
    <div class="model-skeleton-card"></div>
  </div>`;

const DEFAULT_QUERY = () => ({
  q: '', role: '', status: '', login: '', from: '', to: '',
  page: 1, pageSize: 20, sort: 'lastLoginAt', order: 'desc',
});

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

async function copyText(text) {
  if (!navigator.clipboard?.writeText) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function buildAccountsShell({ onCreate }) {
  const panel = el('section', null, 'panel users-panel accounts-workspace');
  const head = el('header', null, 'users-head accounts-head');
  const copy = el('div', null, 'users-head-copy');
  const heading = el('h2', '正式账号');
  heading.id = 'users-list-title';
  const summary = el('small', '按邮箱、角色、状态或登录时间查找与管理正式账号');
  copy.append(heading, summary);

  const headActions = el('div', null, 'actions accounts-head-actions');
  const createBtn = button('创建账号', event => onCreate(event.currentTarget), 'primary accounts-create-btn');
  createBtn.dataset.action = 'create-account';
  headActions.append(createBtn);
  head.append(copy, headActions);
  panel.setAttribute('aria-labelledby', heading.id);

  const feedbackEl = el('p', '', 'user-feedback accounts-feedback');
  feedbackEl.setAttribute('role', 'status');
  feedbackEl.setAttribute('aria-live', 'polite');

  const body = el('div', null, 'accounts-body');
  panel.append(head, feedbackEl, body);
  return { panel, headActions, heading, summary, createBtn, feedbackEl, body };
}

function renderAccountsStatePanel(body, state, handlers) {
  if (state.status === 'loading' && !state.loadedOnce) {
    body.setAttribute('aria-busy', 'true');
    const wrap = el('div', null, 'user-events-loading accounts-loading-initial');
    const msg = el('p', '正在加载用户列表…', 'user-events-status');
    msg.setAttribute('role', 'status');
    const skel = el('div', null, 'model-loading-skeleton');
    skel.setAttribute('aria-hidden', 'true');
    skel.innerHTML = '<div class="model-skeleton-bar model-skeleton-short"></div>'
      + '<div class="model-skeleton-bar model-skeleton-input"></div>'
      + '<div class="model-skeleton-card"></div>';
    wrap.append(msg, skel);
    body.replaceChildren(wrap);
    return true;
  }
  if (state.status === 'error' || state.status === 'forbidden') {
    body.removeAttribute('aria-busy');
    const box = el('div', null, 'empty-state accounts-state');
    const alert = el('p', state.error, 'admin-state-error');
    alert.setAttribute('role', 'alert');
    box.append(
      el('h3', state.status === 'forbidden' ? '无权查看用户列表' : '无法加载用户列表'),
      alert,
      ...(state.status === 'error' ? [button('重试', handlers.onRefresh, 'primary')] : []),
    );
    body.replaceChildren(box);
    return true;
  }
  if (!state.list.length && state.status === 'ready') {
    body.removeAttribute('aria-busy');
    const filtered = hasActiveFilters(state.query);
    const empty = el('div', null, 'empty-state accounts-state');
    empty.append(
      el('h3', filtered ? '没有符合条件的正式账号' : '暂无正式账号'),
      el('p', filtered
        ? '请尝试调整邮箱关键词、角色、状态或登录时间条件，或重置筛选查看全部账号。'
        : '直接创建正式账号，或在启用发信设置后开放用户自主注册。'),
    );
    const actions = el('div', null, 'actions');
    if (filtered) {
      const resetBtn = button('重置筛选', handlers.onResetFilters, 'primary');
      resetBtn.dataset.action = 'empty-reset-filters';
      actions.append(resetBtn);
    } else {
      const createBtn = button('创建账号', event => handlers.onCreate(event.currentTarget), 'primary');
      createBtn.dataset.action = 'empty-create-account';
      actions.append(createBtn, button('前往发信设置', () => { location.hash = 'smtp'; }, 'secondary'));
    }
    empty.append(actions);
    body.replaceChildren(empty);
    return true;
  }
  return false;
}

function renderAccountsBody(body, state, { currentAccountId, handlers, menuCtrl }) {
  menuCtrl.close();
  if (renderAccountsStatePanel(body, state, handlers)) return;

  const loading = state.status === 'loading';
  body.setAttribute('aria-busy', String(loading));
  const tableWrap = el('div', null, loading ? 'accounts-table-wrap is-updating' : 'accounts-table-wrap');
  if (loading) {
    const busyMsg = el('p', '正在更新账号列表…', 'sr-only');
    busyMsg.setAttribute('role', 'status');
    tableWrap.append(busyMsg);
  }
  tableWrap.append(buildAccountsTable({
    list: state.list,
    currentAccountId,
    sort: state.query.sort,
    order: state.query.order,
    copiedId: state.copiedId,
    disabled: loading,
    handlers,
    menuCtrl,
  }));
  const pagination = buildAccountsPagination({
    page: state.query.page,
    pageSize: state.query.pageSize,
    total: state.total,
    loading,
    onPage: handlers.onPage,
    onPageSize: handlers.onPageSize,
  });
  body.replaceChildren(tableWrap, pagination);
}

function createListLoader(ui, state, { render, filterBar }) {
  let seq = 0;
  let ctrl = null;
  async function load({ keepFeedback = false, preserveScroll = false, forceReset = false } = {}) {
    ctrl?.abort();
    seq += 1;
    const mySeq = seq;
    const reqCtrl = new AbortController();
    ctrl = reqCtrl;
    const savedScrollY = preserveScroll ? (window.scrollY || 0) : null;
    state.status = 'loading';
    state.error = '';
    if (!keepFeedback) state.feedback = { tone: '', text: '' };
    filterBar.syncValuesSilently(state.query, { forceReset });
    render();
    try {
      const result = await fetchAdminUsers(state.query, { signal: reqCtrl.signal });
      if (!ui.fresh() || mySeq !== seq) return;
      ctrl = null;
      if (!result.users.length && result.total > 0 && state.query.page > 1) {
        const clamped = Math.max(1, Math.ceil(result.total / state.query.pageSize));
        if (clamped !== state.query.page) {
          state.query = { ...state.query, page: clamped };
          return load({ keepFeedback, preserveScroll });
        }
      }
      state.loadedOnce = true;
      state.status = 'ready';
      state.list = result.users;
      state.total = result.total;
      state.query = { ...state.query, page: result.page, pageSize: result.pageSize };
      render();
      if (savedScrollY !== null && typeof window.scrollTo === 'function') {
        try { window.scrollTo(0, savedScrollY); } catch {}
      }
    } catch (error) {
      if (reqCtrl.signal.aborted || !ui.fresh() || mySeq !== seq) return;
      ctrl = null;
      if (error.status === 401) return ui.fail(error);
      if (error.status === 403) {
        await ui.fail(error);
        if (!ui.fresh() || mySeq !== seq) return;
        state.status = 'forbidden';
        state.error = error.message || '无权查看用户列表。';
        return render();
      }
      state.status = 'error';
      state.error = error.message || '无法加载用户列表，请稍后重试。';
      render();
    }
  }
  return { load, abort: () => { ctrl?.abort(); ctrl = null; seq += 1; } };
}

function openAccessMutation({
  dialogs, drawer, loadList, setFeedback, user, opener, focusSelector,
  title, paragraphs, confirmText, busyText, tone, change, successText,
}) {
  dialogs.action.open({
    opener, focusSelector, title, paragraphs, confirmText, busyText, tone,
    submit: () => patchAdminUser(user.id, change),
    done: async updated => {
      setFeedback('success', successText(updated));
      drawer.syncUser(updated);
      await loadList({ keepFeedback: true, preserveScroll: true });
    },
    onDenied: err => setFeedback('error', err.message),
  });
}

function openSignOutMutation({ dialogs, drawer, loadList, setFeedback, user, opener }) {
  dialogs.action.open({
    opener,
    focusSelector: `[data-action="more"][data-user-id="${user.id}"]`,
    title: '强制退出此账号的全部会话？',
    paragraphs: [
      `目标账号：${user.email}`,
      `当前共有 ${user.sessionCount} 个有效网页会话。确认后将立即使全部网页会话失效并结束进行中的对话流，该用户须重新登录。`,
      '此操作不会断开该账号已授权的外部应用（个人 OAuth）连接。',
    ],
    confirmText: '确认强制退出',
    busyText: '正在退出…',
    tone: 'danger',
    submit: () => signOutAdminUser(user.id),
    done: async () => {
      setFeedback('success', `已强制退出 ${user.email} 的全部网页会话。`);
      drawer.syncUser({ ...user, sessionCount: 0, online: false, lastActiveAt: null });
      await loadList({ keepFeedback: true, preserveScroll: true });
    },
    onDenied: err => setFeedback('error', err.message),
  });
}

function createMutationHandlers({ state, dialogs, drawer, menuCtrl, loadList, setFeedback, currentAccountId }) {
  const selfNote = user => (currentAccountId && user.id === currentAccountId
    ? ['注意：这是你当前登录的账号，变更生效后当前会话将立即失效。'] : []);
  const shared = { dialogs, drawer, loadList, setFeedback };
  return {
    onCreate(opener) {
      menuCtrl.close();
      dialogs.create.open({
        opener,
        focusSelector: '[data-action="create-account"]',
        submit: payload => createAdminUser(payload),
        done: async created => {
          setFeedback('success', `已创建账号 ${created.email}，请私下告知临时密码（首次登录须修改密码）。`);
          await loadList({ keepFeedback: true, preserveScroll: true });
        },
        onDenied: err => setFeedback('error', err.message),
      });
    },
    onRole(user, opener) {
      if (state.status === 'loading') return;
      menuCtrl.close();
      const nextRole = user.role === 'admin' ? 'user' : 'admin';
      const nextLabel = roleText(nextRole);
      openAccessMutation({
        ...shared, user, opener,
        focusSelector: `[data-action="role"][data-user-id="${user.id}"]`,
        title: `将账号改为${nextLabel}？`,
        paragraphs: [
          `目标账号：${user.email}`,
          `角色将从「${roleText(user.role)}」变更为「${nextLabel}」。变更后该账号的现有登录会话将立即失效，需要重新登录。`,
          ...selfNote(user),
        ],
        confirmText: `确认改为${nextLabel}`, busyText: '正在保存…',
        tone: nextRole === 'user' ? 'danger' : 'primary',
        change: { role: nextRole },
        successText: updated => `已将 ${updated.email} 变更为${nextLabel}。`,
      });
    },
    onStatus(user, opener) {
      if (state.status === 'loading') return;
      const disabling = user.status !== 'disabled';
      openAccessMutation({
        ...shared, user, opener,
        focusSelector: `[data-action="more"][data-user-id="${user.id}"]`,
        title: disabling ? '停用此账号？' : '重新启用此账号？',
        paragraphs: [
          `目标账号：${user.email}`,
          disabling
            ? '停用后该账号将无法登录，已登录的会话将立即失效；后续可随时重新启用。'
            : '重新启用后该账号可使用密码登录，此前失效的旧会话不会恢复。',
          ...(disabling ? selfNote(user) : []),
        ],
        confirmText: disabling ? '确认停用' : '确认启用', busyText: disabling ? '正在停用…' : '正在启用…',
        tone: disabling ? 'danger' : 'primary',
        change: { status: disabling ? 'disabled' : 'active' },
        successText: updated => (disabling ? `已停用账号 ${updated.email}。` : `已启用账号 ${updated.email}。`),
      });
    },
    onSignOut(user, opener) {
      if (state.status === 'loading') return;
      if (currentAccountId && user.id === currentAccountId) return;
      openSignOutMutation({ ...shared, user, opener });
    },
    onReset(user, opener) {
      if (state.status === 'loading') return;
      dialogs.reset.open({
        opener,
        focusSelector: `[data-action="more"][data-user-id="${user.id}"]`,
        email: user.email,
        submit: temporaryPassword => resetAdminUserPassword(user.id, temporaryPassword),
        done: async () => {
          setFeedback('success', `已为 ${user.email} 重置密码，请私下告知临时密码。`);
          drawer.syncUser(user);
          await loadList({ keepFeedback: true, preserveScroll: true });
        },
        onDenied: err => setFeedback('error', err.message),
      });
    },
  };
}

function createNavigationHandlers({ ui, state, drawer, menuCtrl, loadList, loadPolicy, setFeedback, render }) {
  let copyTimer = null;
  return {
    onHistory(user, opener) {
      if (state.status === 'loading') return;
      menuCtrl.close();
      drawer.open(user, opener);
    },
    async onCopyEmail(user) {
      if (state.status === 'loading') return;
      const ok = await copyText(user.email);
      if (!ui.fresh()) return;
      clearTimeout(copyTimer);
      if (ok) {
        state.copiedId = user.id;
        setFeedback('success', `已复制邮箱 ${user.email}`);
        render();
        copyTimer = setTimeout(() => {
          if (!ui.fresh()) return;
          state.copiedId = null;
          render();
        }, 2000);
      } else {
        setFeedback('error', `无法访问剪贴板，请手动复制邮箱：${user.email}`);
      }
    },
    onSort(key) {
      if (state.status === 'loading') return;
      const same = state.query.sort === key;
      const defaultOrder = key === 'lastLoginAt' ? 'desc' : 'asc';
      const order = same ? (state.query.order === 'asc' ? 'desc' : 'asc') : defaultOrder;
      state.query = { ...state.query, sort: key, order, page: 1 };
      loadList();
    },
    onSortSelect(sort, order) {
      if (state.query.sort === sort && state.query.order === order) return;
      state.query = { ...state.query, sort, order, page: 1 };
      loadList();
    },
    onPage(nextPage) {
      if (state.status === 'loading') return;
      const totalPages = Math.max(1, Math.ceil(state.total / state.query.pageSize));
      const clamped = Math.min(totalPages, Math.max(1, nextPage));
      if (clamped === state.query.page) return;
      state.query = { ...state.query, page: clamped };
      loadList();
    },
    onPageSize(pageSize) {
      if (state.status === 'loading' || pageSize === state.query.pageSize) return;
      state.query = { ...state.query, pageSize, page: 1 };
      loadList();
    },
    onRefresh() {
      loadList({ keepFeedback: false, preserveScroll: true });
      loadPolicy?.({ preserveDraft: true });
    },
    onResetFilters() {
      state.query = { ...state.query, q: '', role: '', status: '', login: '', from: '', to: '', page: 1 };
      loadList({ forceReset: true });
    },
  };
}

function renderAccountsHeader(shell, state, ui, filterBar) {
  const filtered = hasActiveFilters(state.query);
  const hasCount = state.loadedOnce && state.status !== 'error' && state.status !== 'forbidden';
  shell.heading.textContent = hasCount ? `正式账号 · ${state.total}` : '正式账号';
  if (state.status === 'forbidden') shell.summary.textContent = '当前会话无权查看正式账号';
  else if (state.status === 'error') shell.summary.textContent = '列表加载失败，请稍后重试';
  else if (hasCount) {
    shell.summary.textContent = filtered
      ? `当前筛选共匹配 ${state.total} 个正式账号`
      : `共 ${state.total} 个正式账号，默认按最近登录倒序排列`;
  } else {
    shell.summary.textContent = '按邮箱、角色、状态或登录时间查找与管理正式账号';
  }
  ui.setRefreshBusy?.(state.status === 'loading');
  ui.setRefreshHidden?.(state.status === 'forbidden' || state.status === 'error');
  shell.createBtn.hidden = state.status === 'forbidden';
  filterBar.node.hidden = state.status === 'forbidden';
}

export async function users(ui, query = new URLSearchParams()) {
  const activeTab = query?.get('tab') === 'passes' ? 'passes' : 'accounts';
  mountUsersModeTabs(ui.pageActions, activeTab);
  ui.setRefreshHidden?.(true);
  if (activeTab === 'passes') return passesWorkspace(ui);

  const currentAccountId = ui.account?.id || null;
  const state = {
    query: DEFAULT_QUERY(), status: 'loading', loadedOnce: false,
    list: [], total: 0, error: '', copiedId: null, feedback: { tone: '', text: '' },
  };
  let handlers;
  const menuCtrl = createRowMenuController(ui);
  const dialogs = {
    create: createCreateUserDialog(ui),
    action: createUserActionDialog(ui),
    reset: createResetPasswordDialog(ui),
  };
  const drawer = createHistoryDrawer(ui, { getCurrentAccountId: () => currentAccountId });
  const policySection = createSessionPolicySection(ui);
  const shell = buildAccountsShell({ onCreate: opener => handlers.onCreate(opener) });
  const filterBar = createAccountsFilterBar(state.query, {
    onChange(patch) {
      if (!ui.fresh()) return;
      state.query = { ...state.query, ...patch, page: 1 };
      loader.load();
    },
    onSortSelect: (sort, order) => { if (ui.fresh()) handlers.onSortSelect(sort, order); },
    onReset: () => { if (ui.fresh()) handlers.onResetFilters(); },
  });
  shell.panel.insertBefore(filterBar.node, shell.feedbackEl);

  const renderFeedback = () => {
    shell.feedbackEl.textContent = state.feedback.text;
    shell.feedbackEl.setAttribute('role', state.feedback.tone === 'error' ? 'alert' : 'status');
    if (state.feedback.tone) shell.feedbackEl.dataset.tone = state.feedback.tone;
    else delete shell.feedbackEl.dataset.tone;
  };
  const render = () => {
    renderAccountsHeader(shell, state, ui, filterBar);
    renderFeedback();
    renderAccountsBody(shell.body, state, { currentAccountId, handlers, menuCtrl });
  };
  const setFeedback = (tone, text) => { state.feedback = { tone, text }; renderFeedback(); };
  const loader = createListLoader(ui, state, { render, filterBar });
  handlers = {
    ...createMutationHandlers({ state, dialogs, drawer, menuCtrl, loadList: loader.load, setFeedback, currentAccountId }),
    ...createNavigationHandlers({ ui, state, drawer, menuCtrl, loadList: loader.load, loadPolicy: policySection.load, setFeedback, render }),
  };
  ui.dockRefresh?.(shell.headActions, { prepend: true, describedBy: shell.heading.id });
  ui.setRefreshHandler?.(handlers.onRefresh);

  const pageWrap = el('div', null, 'accounts-page');
  pageWrap.append(policySection.panel, shell.panel);
  ui.view.replaceChildren(
    pageWrap, dialogs.create.dialog, dialogs.action.dialog, dialogs.reset.dialog, drawer.dialog,
  );
  await Promise.all([loader.load(), policySection.load()]);
}
