import { api, button, element as el } from './ui.js';
import { createSessionGate, fetchSession, isAdminPath, logoutSession, navigateExternal } from './auth.js';
import { createAccountController, EMPTY_PROFILE } from './account-controller.js';
import { mountAdminChrome } from './admin-chrome.jsx';
import { robots } from './robots.js';
import { directory } from './directory.js';
import { knowledge } from './knowledge.js';
import { clearLibraryClipboard } from './knowledge-selection.js';
import { modelSettings } from './model-pages.js';
import { mcp } from './mcp.js';
import { users } from './users.js';
import { smtp } from './smtp.js';
import { traces } from './traces.js';
import { demoOverview, renderDemoForbidden } from './demo-overview.js';
import {
  authErrorReason, createTemporarySessionMonitor, isDemoAdmin, isRegularAdmin,
  isSameSessionIdentity, isTemporaryAccount, isTemporaryAuthError,
} from './temporary-access.js';

const $ = selector => document.querySelector(selector);
const pages = {
  demo: '演示概览',
  robots: '机器人', directory: '回复名单', knowledge: '知识库',
  model: '模型设置', mcp: 'MCP 配置', users: '用户管理', smtp: '发信设置', traces: '请求追踪',
};
const demoPages = new Set(['demo', 'traces']);
const noBots = new Set(['demo', 'traces', 'knowledge', 'users', 'smtp', 'mcp', 'model']);
let selectedId, generation = 0, sessionEpoch = 0, timer, currentAccount = null;
const filter = { kind: 'friends', term: '' };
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
  clearTimeout(timer);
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

async function routeForAccount(account, config = authGate.getConfig()) {
  if (account?.mustChangePassword) {
    resetGate();
    clearAccountSession();
    currentAccount = account;
    return authGate.showPasswordChange({
      account,
      onSuccess: email => login('', '密码已修改，请使用新密码重新登录。', { keepHash: false, email, focus: 'password' }),
      onExpired: message => login(message),
    });
  }
  const sameAccount = isSameSessionIdentity(currentAccount, account);
  if (!sameAccount) {
    resetGate();
    sessionEpoch += 1;
    clearLibraryClipboard();
    tempMonitor.stop();
    accountCtrl.abort();
    $('#view')?.replaceChildren();
    const notice = $('#notice');
    if (notice) {
      notice.textContent = '';
      delete notice.dataset.tone;
    }
  }
  currentAccount = account;
  if (canUseAdminConsole(account)) {
    const demo = isDemoAdmin(account);
    syncNavForAccount(account);
    if (!isAdminPath()) window.history?.pushState(null, '', '/admin' + location.hash);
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
    if (!sameAccount || chromeState.profileState === 'idle') accountCtrl.loadProfile(sessionEpoch);
    return load();
  }
  resetGate();
  if (!isAdminPath() && config.chatUrl) {
    clearAccountSession();
    return navigateExternal(config.chatUrl);
  }
  syncChrome({
    sessionKey: sessionEpoch,
    account,
    ...(sameAccount ? {} : { profile: { ...EMPTY_PROFILE }, profileState: 'idle', profileError: '' }),
    activeModal: null,
    loggingOut: false,
    showNavToggle: false,
    brandTag: '',
    tempNowMs: Date.now(),
    crossEntry: null,
  });
  if (isTemporaryAccount(account)) tempMonitor.start();
  if (!sameAccount || chromeState.profileState === 'idle') accountCtrl.loadProfile(sessionEpoch);
  if (isAdminPath()) {
    return authGate.showNotice({
      eyebrow: '权限受限', heading: '无权访问管理台', account, chatUrl: config.chatUrl, allowRecheck: true,
      subtitle: '管理台仅限管理员账号或演示管理员通行证访问。你可以前往网页对话，或退出后切换身份登录。',
    });
  }
  authGate.showNotice({
    eyebrow: '已登录', heading: '当前账号已登录', account,
    subtitle: '普通账号与访客通行证可使用网页对话。当前站点未提供对话跳转地址，请直接打开网页对话地址或退出切换账号。',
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
  onAuthenticated: routeForAccount,
  onUnauthenticated: (notice, _cfg, reason) => {
    if (isTemporaryAuthError(reason)) return login(reason.message, '', { mode: 'pass' });
    return login('', notice || (isAdminPath() ? '请先登录管理员账号以访问管理台。' : ''));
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

function pageContext({ page, bots, view, pageActions, fresh, token, demo }) {
  const failForToken = error => fail(error, token);
  return {
    selected: bots.find(b => b.slot === selectedId) ?? bots[0],
    bots, view, pageActions, fresh, reload: load, fail: failForToken,
    isDemoAdmin: demo,
    chatUrl: authGate.getConfig().chatUrl || '',
    adminUrl: authGate.getConfig().adminUrl || '',
    async select(id) {
      const keepRobotList = page === 'robots' && bots.some(bot => bot.slot === id);
      selectedId = id;
      filter.term = '';
      const loaded = await load({ keepRobotList });
      if (loaded && selectedId === id) view.querySelector('.robot-detail h2')?.focus();
    },
    async run(action) {
      try {
        await action();
      } catch (error) {
        if (fresh()) failForToken(error);
      }
    },
    poll(ms, action) {
      const tick = async () => {
        if (!fresh()) return;
        try { await action(); } catch (error) { if (fresh()) failForToken(error); }
        if (fresh()) timer = setTimeout(tick, ms);
      };
      timer = setTimeout(tick, ms);
    },
  };
}

async function load({ keepRobotList = false } = {}) {
  const [route, query] = location.hash.slice(1).split('?');
  const demo = isDemoAdmin(currentAccount);
  const requestedValid = Object.hasOwn(pages, route);
  const page = requestedValid ? route : (demo ? 'demo' : 'robots');
  if (!demo && page === 'demo') {
    location.hash = 'robots';
    return;
  }
  const token = ++generation;
  clearTimeout(timer);
  const fresh = () => token === generation;
  const notice = $('#notice');
  notice.textContent = '';
  delete notice.dataset.tone;
  const pageActions = $('#context-actions');
  pageActions.replaceChildren();
  const view = $('#view');
  const scrollTop = page === 'robots' ? view.querySelector('.account-rows')?.scrollTop : undefined;
  if (demo && !demoPages.has(page)) {
    authGate.showApp();
    $('#title').textContent = pages[page];
    for (const link of document.querySelectorAll('#masthead-drawer nav a')) link.removeAttribute('aria-current');
    renderDemoForbidden({ view }, pages[page]);
    return fresh();
  }
  if (keepRobotList) {
    view.querySelector('.robot-detail')?.setAttribute('inert', '');
    view.setAttribute('aria-busy', 'true');
  } else {
    view.removeAttribute('aria-busy');
    view.textContent = '正在加载…';
  }
  try {
    const bots = noBots.has(page) ? [] : await api('bots');
    if (!fresh()) return;
    authGate.showApp();
    $('#title').textContent = pages[page];
    for (const link of document.querySelectorAll('#masthead-drawer nav a')) {
      if (link.hash === '#' + page) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    const ui = pageContext({ page, bots, view, pageActions, fresh, token, demo });
    view.replaceChildren();
    if (!ui.selected && page === 'directory') {
      const empty = el('section', null, 'panel empty-state');
      empty.append(
        el('h2', '还没有可用的机器人实例'),
        el('p', '添加 QQ 或微信实例并登录后可查看回复名单。'),
        button('管理机器人', () => { location.hash = 'robots'; }, 'primary'),
      );
      view.append(empty);
      return;
    }
    if (page === 'demo') await demoOverview(ui);
    else if (page === 'robots') {
      robots(ui);
      const rows = view.querySelector('.account-rows');
      if (rows && scrollTop !== undefined) rows.scrollTop = scrollTop;
    }
    else if (page === 'directory') await directory(ui, filter);
    else if (page === 'knowledge') await knowledge(ui, new URLSearchParams(query));
    else if (page === 'model') await modelSettings(ui, new URLSearchParams(query).get('view'));
    else if (page === 'mcp') await mcp(ui);
    else if (page === 'users') await users(ui, new URLSearchParams(query));
    else if (page === 'smtp') await smtp(ui);
    else await traces(ui, new URLSearchParams(query));
    return fresh();
  } catch (error) {
    if (fresh()) {
      if (keepRobotList || view.textContent === '正在加载…') view.replaceChildren();
      if ($('#shell').hidden && error.status !== 401 && error.status !== 403) {
        authGate.showApp();
      }
      fail(error, token);
    }
  } finally {
    if (keepRobotList && fresh()) view.removeAttribute('aria-busy');
  }
}

$('#refresh').onclick = load;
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
