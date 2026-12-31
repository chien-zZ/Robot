import { button, renderRefreshLabel } from './ui.js';
import {
  createSessionGate, createSessionMonitor, fetchSession, isAdminPath, logoutSession, navigateExternal,
} from './auth.js';
import { createAccountController, EMPTY_PROFILE } from './account-controller.js';
import { mountAdminChrome } from './admin-chrome.jsx';
import { knowledge } from './knowledge.js';
import { clearLibraryClipboard } from './knowledge-selection.js';
import { modelSettings } from './model-pages.js';
import { mcp } from './mcp.js';
import { users } from './users.js';
import { smtp } from './smtp.js';
import { traces } from './traces.js';
import { demoOverview, renderDemoForbidden } from './demo-overview.js';
import {
  adminConsoleCrossEntry, authErrorReason, createTemporarySessionMonitor, isDemoAdmin, isRegularAdmin,
  isSameSessionIdentity, isTemporaryAccount, isTemporaryAuthError,
} from './temporary-access.js';

const $ = selector => document.querySelector(selector);
const pages = {
  demo: '演示概览',
  knowledge: '知识库',
  model: '模型设置', mcp: 'MCP 配置', users: '用户管理', smtp: '发信设置', traces: '请求追踪',
};
const demoPages = new Set(['demo', 'traces']);
let generation = 0, sessionEpoch = 0, currentAccount = null;
const navToggleRef = { current: null };

const chromeState = {
  sessionKey: 0,
  account: null,
  profile: { ...EMPTY_PROFILE },
  profileState: 'idle',
  profileError: '',
  activeModal: null,
  loggingOut: false,
  navOpen: false,
  showNavToggle: false,
  brandTag: '',
  tempNowMs: Date.now(),
  crossEntry: null,
};

let adminChrome;

function syncNavForAccount(account) {
  const demo = isDemoAdmin(account);
  for (const link of document.querySelectorAll('#masthead-drawer nav a')) {
    const key = link.hash.slice(1);
    link.hidden = demo ? !demoPages.has(key) : key === 'demo';
  }
}

function canUseAdminConsole(account) {
  return isRegularAdmin(account) || isDemoAdmin(account);
}

function syncChrome(patch = {}) {
  Object.assign(chromeState, patch);
  adminChrome?.render({ ...chromeState });
}

function setNavOpen(open, { restoreFocus = false } = {}) {
  const shell = $('#shell');
  const backdrop = $('#nav-backdrop');
  if (shell) shell.classList.toggle('nav-open', open);
  if (backdrop) backdrop.hidden = !open;
  syncChrome({ navOpen: open });
  if (open) $('#masthead-drawer nav a[aria-current]')?.focus();
  else if (restoreFocus) (navToggleRef.current || $('#nav-toggle'))?.focus();
}

function resetGate() {
  generation++;
  restoreRefreshButton();
  setNavOpen(false);
}

const tempMonitor = createTemporarySessionMonitor({
  getAccount: () => currentAccount,
  fetchSession,
  onRefresh: fresh => {
    currentAccount = fresh;
    syncChrome({ account: fresh, tempNowMs: Date.now() });
  },
  onIdentityChange: fresh => routeForAccount(fresh),
  onTick: nowMs => syncChrome({ tempNowMs: nowMs }),
  onExpired: err => login(authErrorReason(err), '', { mode: 'pass' }),
});

const sessionMonitor = createSessionMonitor({
  getAccount: () => currentAccount,
  fetchSession,
  onIdentityChange: fresh => routeForAccount(fresh),
  onExpired: err => login(authErrorReason(err), '', { mode: isTemporaryAuthError(err) ? 'pass' : 'login' }),
});

const accountCtrl = createAccountController({
  getEpoch: () => sessionEpoch,
  getAccount: () => currentAccount,
  getProfileState: () => chromeState.profileState,
  isLoggingOut: () => chromeState.loggingOut,
  onPatch: patch => {
    const next = { ...patch };
    delete next.status;
    delete next.error;
    if (Object.hasOwn(next, 'drawerOpen')) {
      const open = Boolean(next.drawerOpen);
      delete next.drawerOpen;
      if (!open && chromeState.navOpen) setNavOpen(false);
    }
    syncChrome(next);
  },
  onExpired: (error, err) => login(error, '', {
    mode: isTemporaryAccount(currentAccount) || isTemporaryAuthError(err) ? 'pass' : 'login',
  }),
  onLoggedOut: () => login('', '已退出登录。', {
    keepHash: false,
    mode: isTemporaryAccount(currentAccount) ? 'pass' : 'login',
  }),
  onPasswordChanged: email => login('', '密码已修改，请使用新密码重新登录。', { keepHash: false, email, focus: 'password' }),
  onLogoutError: error => fail(error),
});

adminChrome = mountAdminChrome({
  bridgeEl: $('#admin-chrome-bridge'),
  headerEl: $('#site-header-root'),
  overlayEl: $('#showcase-root'),
  modalEl: $('#account-modal-root'),
  navToggleRef,
  onToggleNav: () => setNavOpen(!chromeState.navOpen),
  onAccountAction: key => {
    if (key === 'cross-entry' && chromeState.crossEntry?.href) return navigateExternal(chromeState.crossEntry.href);
    return accountCtrl.handleAction(key);
  },
  onRetryProfile: () => accountCtrl.loadProfile(sessionEpoch),
  onSaveProfile: displayName => accountCtrl.saveProfile(displayName),
  onUploadAvatar: file => accountCtrl.saveAvatar(file),
  onChangePassword: (curr, next) => accountCtrl.savePassword(curr, next),
  onCloseModal: () => syncChrome({ activeModal: null }),
});

function clearAccountSession() {
  sessionEpoch += 1;
  clearLibraryClipboard();
  tempMonitor.stop();
  sessionMonitor.stop();
  accountCtrl.abort();
  currentAccount = null;
  syncChrome({
    sessionKey: sessionEpoch,
    account: null,
    profile: { ...EMPTY_PROFILE },
    profileState: 'idle',
    profileError: '',
    activeModal: null,
    loggingOut: false,
    showNavToggle: false,
    brandTag: '',
    crossEntry: null,
    navOpen: false,
  });
}

function login(message = '', notice = '', { keepHash = true, email = '', focus = 'email', mode = 'login' } = {}) {
  resetGate();
  clearAccountSession();
  if (isAdminPath()) window.history?.replaceState(null, '', keepHash ? '/' + location.hash : '/');
  authGate.showLogin({ error: message, notice, email, focus, mode });
}

function showPasswordChangeGate(account) {
  resetGate();
  clearAccountSession();
  currentAccount = account;
  return authGate.showPasswordChange({
    account,
    onSuccess: email => login('', '密码已修改，请使用新密码重新登录。', { keepHash: false, email, focus: 'password' }),
    onExpired: message => login(message),
  });
}

function resetAccountViewState() {
  resetGate();
  sessionEpoch += 1;
  clearLibraryClipboard();
  tempMonitor.stop();
  sessionMonitor.stop();
  accountCtrl.abort();
  $('#view')?.replaceChildren();
  const notice = $('#notice');
  if (notice) {
    notice.textContent = '';
    delete notice.dataset.tone;
  }
}

function syncSignedInNoticeChrome(account, sameAccount, crossEntry) {
  syncChrome({
    sessionKey: sessionEpoch,
    account,
    ...(sameAccount ? {} : { profile: { ...EMPTY_PROFILE }, profileState: 'idle', profileError: '' }),
    activeModal: null,
    loggingOut: false,
    showNavToggle: false,
    brandTag: '',
    tempNowMs: Date.now(),
    crossEntry,
  });
  if (isTemporaryAccount(account)) tempMonitor.start();
  else sessionMonitor.start();
  if (!sameAccount || chromeState.profileState === 'idle') accountCtrl.loadProfile(sessionEpoch);
}

function landInChatOrNotice(account, config = authGate.getConfig()) {
  if (account?.mustChangePassword) return showPasswordChangeGate(account);
  resetGate();
  if (config.chatUrl) {
    clearAccountSession();
    return navigateExternal(config.chatUrl);
  }
  const sameAccount = isSameSessionIdentity(currentAccount, account);
  if (!sameAccount) resetAccountViewState();
  currentAccount = account;
  syncSignedInNoticeChrome(account, sameAccount, adminConsoleCrossEntry(account, config));
  return authGate.showNotice({
    eyebrow: '已登录', heading: '当前账号已登录', account,
    subtitle: '当前站点未提供网页对话跳转地址，请直接打开网页对话地址，或退出后切换账号。',
  });
}

async function routeForAccount(account, config = authGate.getConfig()) {
  if (account?.mustChangePassword) return showPasswordChangeGate(account);
  if (!isAdminPath()) return landInChatOrNotice(account, config);
  const sameAccount = isSameSessionIdentity(currentAccount, account);
  if (!sameAccount) resetAccountViewState();
  currentAccount = account;
  if (canUseAdminConsole(account)) {
    const demo = isDemoAdmin(account);
    syncNavForAccount(account);
    syncChrome({
      sessionKey: sessionEpoch,
      account,
      ...(sameAccount ? {} : { profile: { ...EMPTY_PROFILE }, profileState: 'idle', profileError: '' }),
      activeModal: null,
      loggingOut: false,
      showNavToggle: true,
      brandTag: demo ? '演示管理台' : '管理台',
      tempNowMs: Date.now(),
      crossEntry: demo && config.chatUrl ? { label: '前往网页对话', href: config.chatUrl } : null,
    });
    if (demo) tempMonitor.start();
    else sessionMonitor.start();
    if (!sameAccount || chromeState.profileState === 'idle') accountCtrl.loadProfile(sessionEpoch);
    return load();
  }
  resetGate();
  syncSignedInNoticeChrome(account, sameAccount, null);
  return authGate.showNotice({
    eyebrow: '权限受限', heading: '无权访问管理台', account, chatUrl: config.chatUrl, allowRecheck: true,
    subtitle: '管理台仅限管理员账号或演示管理员通行证访问。你可以前往网页对话，或退出后切换身份登录。',
  });
}

async function handleLogout() {
  const mode = isTemporaryAccount(currentAccount) ? 'pass' : 'login';
  await logoutSession();
  login('', '已退出登录。', { keepHash: false, mode });
}

const authGate = createSessionGate({
  loginEl: $('#login'),
  appEl: $('#shell'),
  onSession: routeForAccount,
  onAuthenticated: landInChatOrNotice,
  onUnauthenticated: (notice, _cfg, reason) => {
    if (isTemporaryAuthError(reason)) return login(reason.message, '', { mode: 'pass' });
    return login('', notice || (isAdminPath() ? '请先登录；管理员登录后可从右上角个人菜单进入管理后台。' : ''));
  },
  onLogout: handleLogout,
});

async function fail(error, token = generation) {
  if (token !== generation) return;
  if (error.status === 401) {
    const temp = isTemporaryAccount(currentAccount) || isTemporaryAuthError(error);
    const fallback = $('#shell').hidden ? '' : '登录会话已过期，请重新登录。如有未保存的修改，请登录后重新提交。';
    const message = temp ? authErrorReason(error, fallback) : fallback;
    return login(message, '', { mode: temp ? 'pass' : 'login' });
  }
  if (error.status === 403) {
    try {
      const account = await fetchSession();
      if (token !== generation) return;
      if (account.mustChangePassword || !canUseAdminConsole(account)) return routeForAccount(account);
    } catch (meError) {
      if (token !== generation) return;
      if (meError.status === 401) {
        const temp = isTemporaryAccount(currentAccount) || isTemporaryAuthError(meError);
        return login(authErrorReason(meError), '', { mode: temp ? 'pass' : 'login' });
      }
    }
    const notice = $('#notice');
    notice.dataset.tone = 'error';
    notice.textContent = '当前会话无权访问此页面。';
    return;
  }
  const notice = $('#notice');
  notice.dataset.tone = 'error';
  notice.textContent = error.message;
  notice.append(' ', button('重试', load));
}

const refreshBtn = $('#refresh');
renderRefreshLabel(refreshBtn);
let activeRefreshHandler = null;

function setRefreshDescribedBy(id) {
  if (!refreshBtn) return;
  if (id) refreshBtn.setAttribute('aria-describedby', id);
  else refreshBtn.removeAttribute('aria-describedby');
}

function restoreRefreshButton() {
  const bar = $('#page-bar');
  const tools = $('#page-bar-tools');
  activeRefreshHandler = null;
  document.documentElement?.style.removeProperty('--model-sticky-clearance');
  if (refreshBtn && tools) {
    refreshBtn.hidden = false;
    refreshBtn.disabled = false;
    refreshBtn.type = 'button';
    refreshBtn.classList.remove('is-docked');
    setRefreshDescribedBy('title');
    if (refreshBtn.parentElement !== tools) tools.prepend(refreshBtn);
  }
  if (bar) delete bar.dataset.refreshDocked;
}

function pageContext({ view, pageActions, pageNav, fresh, token, demo }) {
  const failForToken = error => fail(error, token);
  const dockRefresh = (target, { prepend = false, describedBy = '' } = {}) => {
    if (!fresh() || !refreshBtn || !target) return;
    const bar = $('#page-bar');
    refreshBtn.hidden = false;
    refreshBtn.type = 'button';
    refreshBtn.classList.add('is-docked');
    setRefreshDescribedBy(describedBy);
    if (prepend) target.prepend(refreshBtn);
    else target.append(refreshBtn);
    if (bar) bar.dataset.refreshDocked = 'true';
  };
  const setRefreshHidden = hidden => {
    if (!fresh() || !refreshBtn) return;
    refreshBtn.hidden = Boolean(hidden);
  };
  const setRefreshHandler = handler => {
    if (!fresh()) return;
    activeRefreshHandler = typeof handler === 'function' ? handler : null;
  };
  const setRefreshBusy = busy => {
    if (!fresh() || !refreshBtn) return;
    refreshBtn.disabled = Boolean(busy);
  };
  const undockRefresh = ({ hidden = false } = {}) => {
    if (!fresh()) return;
    const tools = $('#page-bar-tools');
    const bar = $('#page-bar');
    if (refreshBtn && tools) {
      refreshBtn.hidden = hidden;
      refreshBtn.disabled = false;
      refreshBtn.classList.remove('is-docked');
      setRefreshDescribedBy('title');
      if (refreshBtn.parentElement !== tools) tools.prepend(refreshBtn);
    }
    if (bar) delete bar.dataset.refreshDocked;
  };
  return {
    view, pageActions, pageNav, fresh, reload: load, fail: failForToken,
    dockRefresh, setRefreshHidden, setRefreshHandler, setRefreshBusy, undockRefresh,
    account: currentAccount,
    isDemoAdmin: demo,
    chatUrl: authGate.getConfig().chatUrl || '',
    adminUrl: authGate.getConfig().adminUrl || '',
  };
}

async function load() {
  const [route, query] = location.hash.slice(1).split('?');
  const demo = isDemoAdmin(currentAccount);
  const requestedValid = Object.hasOwn(pages, route);
  const page = requestedValid ? route : (demo ? 'demo' : 'knowledge');
  if (!demo && page === 'demo') {
    location.hash = 'knowledge';
    return;
  }
  const token = ++generation;
  const fresh = () => token === generation;
  const notice = $('#notice');
  notice.textContent = '';
  delete notice.dataset.tone;
  const pageNav = $('#page-subnav');
  pageNav?.replaceChildren();
  const pageActions = $('#context-actions');
  pageActions.replaceChildren();
  restoreRefreshButton();
  const view = $('#view');
  if (demo && !demoPages.has(page)) {
    authGate.showApp();
    $('#title').textContent = pages[page];
    document.title = `${pages[page]} · 回声管理台`;
    if (refreshBtn) refreshBtn.hidden = true;
    for (const link of document.querySelectorAll('#masthead-drawer nav a')) link.removeAttribute('aria-current');
    renderDemoForbidden({ view }, pages[page]);
    return fresh();
  }
  view.removeAttribute('aria-busy');
  view.textContent = '正在加载…';
  try {
    if (!fresh()) return;
    authGate.showApp();
    $('#title').textContent = pages[page];
    document.title = `${pages[page]} · 回声管理台`;
    for (const link of document.querySelectorAll('#masthead-drawer nav a')) {
      if (link.hash === '#' + page) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    const ui = pageContext({ view, pageActions, pageNav, fresh, token, demo });
    view.replaceChildren();
    if (page === 'demo') await demoOverview(ui);
    else if (page === 'knowledge') await knowledge(ui, new URLSearchParams(query));
    else if (page === 'model') await modelSettings(ui, new URLSearchParams(query).get('view'));
    else if (page === 'mcp') await mcp(ui);
    else if (page === 'users') await users(ui, new URLSearchParams(query));
    else if (page === 'smtp') await smtp(ui);
    else await traces(ui, new URLSearchParams(query));
    return fresh();
  } catch (error) {
    if (fresh()) {
      const keepInlineRefresh = error.status === 403 && page === 'model' && pageNav?.contains(refreshBtn);
      if (!keepInlineRefresh) {
        restoreRefreshButton();
        if (refreshBtn) refreshBtn.hidden = true;
      }
      if (view.textContent === '正在加载…') view.replaceChildren();
      if ($('#shell').hidden && error.status !== 401 && error.status !== 403) {
        authGate.showApp();
      }
      fail(error, token);
    }
  }
}

$('#refresh').onclick = () => {
  if (refreshBtn?.disabled) return;
  if (activeRefreshHandler) return activeRefreshHandler();
  return load();
};
$('#nav-close')?.addEventListener('click', () => setNavOpen(false, { restoreFocus: true }));
$('#nav-backdrop')?.addEventListener('click', () => setNavOpen(false, { restoreFocus: true }));
for (const link of document.querySelectorAll('#masthead-drawer nav a')) {
  link.addEventListener('click', () => setNavOpen(false));
}
window.addEventListener('keydown', event => {
  if (event.key === 'Escape' && $('#shell')?.classList.contains('nav-open')) {
    setNavOpen(false, { restoreFocus: true });
  }
});
window.addEventListener('popstate', () => {
  if (canUseAdminConsole(currentAccount) && !currentAccount?.mustChangePassword && isAdminPath() && !$('#shell').hidden) return;
  if (currentAccount) routeForAccount(currentAccount);
  else authGate.check();
});
window.onhashchange = () => {
  if (!canUseAdminConsole(currentAccount) || currentAccount?.mustChangePassword || !isAdminPath()) return;
  setNavOpen(false);
  load();
};
syncChrome();
authGate.check();
