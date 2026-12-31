import { api, button } from './ui.js';
import { requestJson } from './http.js';
import { notifySessionChange, watchActiveSession } from './session-changes.js';
import { accountDisplayName } from './chat-api.js';
import { isSameSessionIdentity, isTemporaryAccount } from './temporary-access.js';
import { mountForcePasswordChange } from './force-password-change.js';
import { mountHoloCard } from './holo-card.js';
import { bindPasswordToggle } from './password-field.js';
import { PASSWORD_RULE, validPassword } from './password-policy.js';
import { FORM_HTML, renderAuthForm } from './auth-form.js';

export { PASSWORD_RULE, validPassword };

const LOGIN_CARD_HTML = `
  <div class="login-card">
    <p class="eyebrow"></p>
    <h1 id="login-title"></h1>
    <p class="auth-account-pill" hidden></p>
    <p class="login-subtitle" hidden></p>
    <div class="auth-body"></div>
  </div>`;
const CARD_HTML = `
  <div class="login-content">${LOGIN_CARD_HTML}</div>`;
const AUTH_SPLIT_HTML = `
  <div class="login-content has-holo">
    <div class="login-holo-col"></div>
    <div class="login-form-col">${LOGIN_CARD_HTML}</div>
  </div>`;

function safeUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    const parsed = new URL(value, location.href);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : '';
  } catch {
    return '';
  }
}

async function readAuthConfig() {
  try {
    const res = await fetch('/api/auth/config', { headers: { Accept: 'application/json' } });
    if (!res.ok) return { ok: false, chatUrl: '', adminUrl: '', travelDemo: false };
    const data = await res.json();
    return {
      ok: true,
      chatUrl: safeUrl(data?.chatUrl),
      adminUrl: safeUrl(data?.adminUrl),
      travelDemo: data?.travelDemo === true,
    };
  } catch {
    return { ok: false, chatUrl: '', adminUrl: '', travelDemo: false };
  }
}

function mergeAuthConfig(prev, fresh) {
  if (fresh?.ok) {
    return {
      chatUrl: fresh.chatUrl || '',
      adminUrl: fresh.adminUrl || '',
      travelDemo: fresh.travelDemo === true,
    };
  }
  return {
    chatUrl: prev?.chatUrl || '',
    adminUrl: prev?.adminUrl || '',
    travelDemo: false,
  };
}

export async function fetchAuthConfig() {
  const { chatUrl, adminUrl, travelDemo } = await readAuthConfig();
  return { chatUrl, adminUrl, travelDemo };
}

export const fetchSession = signal => requestJson('/api/me', { signal, cache: 'no-store' });
export async function logoutSession() {
  const result = await api('logout', {});
  notifySessionChange();
  return result;
}

export const SESSION_RECHECK_INTERVAL_MS = 60 * 1000;

const isRegularSession = account => Boolean(account && !isTemporaryAccount(account) && !account.mustChangePassword);

function bindSessionMonitorEvents(probe) {
  const handleVisibility = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') probe();
  };
  const handleFocus = () => {
    if (typeof document === 'undefined' || document.visibilityState !== 'hidden') probe();
  };
  const handlePageShow = event => {
    if (event?.persisted) probe();
  };
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', handleVisibility);
  if (typeof window !== 'undefined') {
    window.addEventListener('focus', handleFocus);
    window.addEventListener('pageshow', handlePageShow);
  }
  return () => {
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', handleVisibility);
    if (typeof window !== 'undefined') {
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('pageshow', handlePageShow);
    }
  };
}

export function createSessionMonitor({
  getAccount,
  fetchSession: checkSession = fetchSession,
  onIdentityChange,
  onExpired,
  refreshMs = SESSION_RECHECK_INTERVAL_MS,
}) {
  let refreshTimer = null;
  let unbindEvents = null;
  let controller = null;
  let running = false;
  let inflight = false;
  let epoch = 0;

  async function probe() {
    const expected = getAccount();
    if (!running || inflight || !isRegularSession(expected)) return;
    const myEpoch = epoch;
    const reqCtrl = new AbortController();
    controller = reqCtrl;
    inflight = true;
    try {
      const fresh = await checkSession(reqCtrl.signal);
      if (reqCtrl.signal.aborted || !running || myEpoch !== epoch) return;
      if (!isSameSessionIdentity(expected, fresh) || !isSameSessionIdentity(getAccount(), fresh)) {
        stop();
        onIdentityChange?.(fresh);
      }
    } catch (err) {
      if (reqCtrl.signal.aborted || !running || myEpoch !== epoch) return;
      if (err?.status === 401) {
        stop();
        onExpired?.(err);
      }
    } finally {
      if (controller === reqCtrl) controller = null;
      if (myEpoch === epoch) inflight = false;
    }
  }

  function stop() {
    running = false;
    inflight = false;
    epoch += 1;
    controller?.abort();
    controller = null;
    clearInterval(refreshTimer);
    refreshTimer = null;
    unbindEvents?.();
    unbindEvents = null;
  }

  function start() {
    stop();
    if (!isRegularSession(getAccount())) return;
    running = true;
    epoch += 1;
    refreshTimer = setInterval(probe, refreshMs);
    unbindEvents = bindSessionMonitorEvents(probe);
  }

  return { start, stop, probe };
}

export const isAdminPath = (pathname = location.pathname) => pathname === '/admin' || pathname === '/admin/';
export const navigateExternal = url => (globalThis.__echoNavigate ?? (href => location.assign(href)))(url);

function fillCard(container, { eyebrow = 'Echo', heading, account, subtitle = '' }) {
  container.querySelector('.eyebrow').textContent = eyebrow;
  container.querySelector('#login-title').textContent = heading;
  const pill = container.querySelector('.auth-account-pill');
  pill.hidden = !account;
  if (account) {
    const label = account.temporaryAccess ? `当前临时身份：${accountDisplayName(account)}` : `当前账号：${accountDisplayName(account)}`;
    pill.textContent = label;
  }
  const sub = container.querySelector('.login-subtitle');
  sub.hidden = !subtitle;
  sub.textContent = subtitle;
  return container.querySelector('.auth-body');
}

function setCard(container, opts) {
  container.innerHTML = CARD_HTML;
  return fillCard(container, opts);
}

export function mountLoginCardPreview(container) {
  container.innerHTML = LOGIN_CARD_HTML;
  const body = fillCard(container, {
    heading: '登录回声',
    subtitle: '使用邮箱与密码登录网页对话或管理台。',
  });
  body.innerHTML = FORM_HTML;
  for (const node of body.querySelectorAll('[data-reg], [data-pass]')) node.hidden = true;
  for (const tab of body.querySelectorAll('.auth-tab')) {
    tab.setAttribute('aria-selected', String(tab.dataset.mode === 'login'));
  }
  bindPasswordToggle(body.querySelector('#auth-password'), body.querySelector('#auth-password-toggle'), {
    showLabel: '显示密码',
    hideLabel: '隐藏密码',
  });
  body.inert = true;
  body.setAttribute('inert', '');
  for (const input of body.querySelectorAll('input')) {
    input.readOnly = true;
    input.tabIndex = -1;
  }
  for (const btn of body.querySelectorAll('button')) {
    btn.tabIndex = -1;
    btn.setAttribute('aria-disabled', 'true');
  }
  const block = event => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  body.addEventListener('click', block, true);
  body.querySelector('#credentials').addEventListener('submit', block, true);
  return container.querySelector('.login-card');
}

function pendingBtn(label, pending, cls, run, onError) {
  const btn = button(label, async () => {
    btn.disabled = true;
    btn.textContent = pending;
    onError('');
    try {
      await run();
    } catch (err) {
      onError(err.message);
      btn.disabled = false;
      btn.textContent = label;
    }
  }, cls);
  return btn;
}

export function mountAccountBar(host, account, onLogout, onError) {
  if (!host) return;
  const bar = Object.assign(document.createElement('div'), { className: 'chat-account' });
  const label = accountDisplayName(account);
  const email = Object.assign(document.createElement('span'), {
    className: 'chat-account-email', textContent: label, title: label,
  });
  bar.append(email, pendingBtn('退出登录', '正在退出…', 'quiet chat-logout-btn', onLogout, onError));
  host.replaceChildren(bar);
}

function createHoloShellManager(loginEl) {
  let holoMount = null;
  let holoHost = null;
  const unmountHolo = () => {
    holoMount?.unmount();
    holoMount = null;
    holoHost = null;
  };
  const Observer = loginEl?.ownerDocument?.defaultView?.MutationObserver ?? globalThis.MutationObserver;
  if (Observer && loginEl) {
    new Observer(() => {
      if (loginEl.hidden) unmountHolo();
    }).observe(loginEl, { attributes: true, attributeFilter: ['hidden'] });
  }
  const ensureHoloFormShell = () => {
    const existingCol = loginEl.querySelector('.login-form-col');
    if (holoMount && holoHost?.isConnected && existingCol?.querySelector('.login-card')) {
      return existingCol;
    }
    unmountHolo();
    loginEl.innerHTML = AUTH_SPLIT_HTML;
    holoHost = loginEl.querySelector('.login-holo-col');
    holoMount = mountHoloCard(holoHost);
    return loginEl.querySelector('.login-form-col');
  };
  return { unmountHolo, ensureHoloFormShell };
}

function renderGateCard(loginEl, appEl, { eyebrow, heading, account, subtitle, status = '', error = '', actions = [] }) {
  if (appEl) appEl.hidden = true;
  loginEl.hidden = false;
  const body = setCard(loginEl, { eyebrow, heading, account, subtitle });
  const statusEl = Object.assign(document.createElement('p'), { className: 'auth-status', textContent: status });
  statusEl.setAttribute('role', 'status');
  const errEl = Object.assign(document.createElement('p'), { className: 'field-error', textContent: error });
  errEl.setAttribute('role', 'alert');
  body.append(statusEl, errEl);
  if (actions.length) {
    const bar = Object.assign(document.createElement('div'), { className: 'actions auth-actions' });
    bar.append(...actions.map(build => build(msg => { errEl.textContent = msg; })));
    body.append(bar);
    if (!loginEl?.ownerDocument?.querySelector('dialog.showcase-dialog[open]')) {
      bar.querySelector('a, button')?.focus();
    }
  }
}

function buildNoticeActions(chatUrl, allowRecheck, onLogout, onRecheck) {
  const actions = [];
  if (chatUrl) {
    actions.push(() => Object.assign(document.createElement('a'), {
      className: 'primary auth-link-btn', textContent: '前往网页对话', href: chatUrl,
    }));
  }
  actions.push(onErr => pendingBtn('退出登录', '正在退出…', chatUrl ? 'secondary' : 'primary', onLogout, onErr));
  if (allowRecheck) actions.push(onErr => pendingBtn('重新检查权限', '正在检查…', 'quiet', onRecheck, onErr));
  return actions;
}

function renderPasswordChangeCard(loginEl, appEl, { account, isActive, onSuccess, onExpired, onLogout }) {
  if (appEl) appEl.hidden = true;
  loginEl.hidden = false;
  const body = setCard(loginEl, {
    eyebrow: '安全校验',
    heading: '请先更改临时密码',
    account,
    subtitle: '管理员已为你重置密码。在访问系统前，请使用临时密码设置新密码；修改成功后需重新登录。',
  });
  mountForcePasswordChange(body, { account, isActive, onSuccess, onExpired, onLogout });
}

function createResendTimer() {
  let handle;
  const stopTimer = () => {
    clearInterval(handle);
    handle = undefined;
  };
  const startTimer = fn => {
    stopTimer();
    fn();
    handle = setInterval(fn, 1000);
  };
  return { stopTimer, startTimer };
}

function confirmActiveSession() {
  return new Promise(resolve => {
    let controller;
    const stop = watchActiveSession(() => controller?.abort(), async () => {
      controller = new AbortController();
      const { signal } = controller;
      const [me] = await Promise.allSettled([fetchSession(signal)]);
      if (signal.aborted) return;
      stop();
      resolve(me);
    });
  });
}

export function createSessionGate({ loginEl, appEl, onSession, onUnauthenticated, onAuthenticated, onLogout, confirmSession }) {
  let config = { chatUrl: '', adminUrl: '', travelDemo: false };
  let checkSeq = 0;
  const { unmountHolo, ensureHoloFormShell } = createHoloShellManager(loginEl);
  const { stopTimer, startTimer } = createResendTimer();
  const ctx = {
    loginEl,
    resendUntil: 0,
    ensureHoloFormShell,
    unmountHolo,
    stopTimer,
    startTimer,
    onAuthenticated: async account => {
      notifySessionChange();
      const seq = ++checkSeq;
      const fresh = await readAuthConfig();
      if (seq !== checkSeq) return;
      config = mergeAuthConfig(config, fresh);
      await onAuthenticated(account, config);
    },
  };
  const showCard = opts => {
    ctx.stopTimer();
    unmountHolo();
    renderGateCard(loginEl, appEl, opts);
  };
  async function check({ notice = '' } = {}) {
    const seq = ++checkSeq;
    showCard({ heading: '正在检查登录状态', status: '请稍候，正在确认当前会话…' });
    const [snapshot, cfg] = await Promise.allSettled([fetchSession(), readAuthConfig()]);
    if (seq !== checkSeq) return;
    const me = confirmSession?.() ? await confirmActiveSession() : snapshot;
    if (seq !== checkSeq) return;
    config = mergeAuthConfig(config, cfg.status === 'fulfilled' ? cfg.value : null);
    if (me.status === 'rejected') {
      if (me.reason.status === 401) return onUnauthenticated(notice, config, me.reason);
      return showCard({
        heading: '无法验证登录状态', error: me.reason.message,
        actions: [onErr => pendingBtn('重试', '正在重试…', 'primary', () => check(), onErr)],
      });
    }
    await onSession(me.value, config);
  }
  return {
    getConfig: () => config,
    check,
    showApp() {
      checkSeq++;
      ctx.stopTimer();
      ctx.draftDisplayName = '';
      unmountHolo();
      loginEl.hidden = true;
      if (appEl) appEl.hidden = false;
    },
    showLogin(opts = {}) {
      checkSeq++;
      config = { ...config, travelDemo: false };
      if (appEl) appEl.hidden = true;
      loginEl.hidden = false;
      renderAuthForm(ctx, fillCard, opts);
    },
    showNotice({ eyebrow, heading, account, subtitle, chatUrl, allowRecheck = false }) {
      checkSeq++;
      const actions = buildNoticeActions(chatUrl, allowRecheck, onLogout, () => check());
      showCard({ eyebrow, heading, account, subtitle, actions });
    },
    showPasswordChange({ account, onSuccess, onExpired }) {
      const seq = ++checkSeq;
      ctx.stopTimer();
      unmountHolo();
      renderPasswordChangeCard(loginEl, appEl, {
        account, isActive: () => seq === checkSeq, onSuccess, onExpired, onLogout,
      });
    },
  };
}
