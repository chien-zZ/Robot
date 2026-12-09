import { api, button } from './ui.js';
import { normalizeDisplayName, validateDisplayNameError } from './chat-api.js';
import { mountHoloCard } from './holo-card.js';
import { bindPasswordToggle, passwordFieldHtml } from './password-field.js';
import { mountRegistrationAltcha } from './registration-altcha.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const CODE_RE = /^\d{6}$/u;
export const PASSWORD_RULE = '密码须为 8–20 位，包含英文字母、数字和英文标点，不能含空格。';
const PASSWORD_CONFIRM_MISMATCH = '两次输入的密码不一致';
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
const FORM_HTML = `
  <div class="auth-tabs" role="tablist" aria-label="账号操作">
    <button type="button" class="auth-tab" role="tab" data-mode="login" aria-controls="credentials">登录</button>
    <button type="button" class="auth-tab" role="tab" data-mode="register" aria-controls="credentials">注册</button>
  </div>
  <form id="credentials" novalidate>
    <p id="auth-status" class="auth-status" role="status" aria-live="polite"></p>
    <p id="login-error" class="field-error" role="alert"></p>
    <div class="login-field">
      <label for="auth-email">电子邮箱</label>
      <input id="auth-email" name="email" type="email" autocomplete="email" placeholder="name@example.com"
        aria-describedby="auth-email-error">
      <p id="auth-email-error" class="field-error" role="alert"></p>
    </div>
    <div class="login-field" data-reg hidden>
      <label for="auth-display-name">昵称</label>
      <input id="auth-display-name" name="displayName" type="text" autocomplete="nickname"
        placeholder="请输入昵称（1–60 个字符）" aria-describedby="auth-display-name-error">
      <p id="auth-display-name-error" class="field-error" role="alert"></p>
    </div>
    <div class="login-field" data-reg hidden>
      <span class="login-field-label" id="auth-altcha-label">人机验证</span>
      <div class="auth-altcha-slot" role="group" aria-labelledby="auth-altcha-label" aria-describedby="auth-altcha-error"></div>
      <p id="auth-altcha-error" class="field-error" role="alert"></p>
    </div>
    <div class="login-field" data-reg hidden>
      <label for="auth-code">六位验证码</label>
      <div class="auth-code-row">
        <input id="auth-code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6"
          placeholder="请输入 6 位数字" aria-describedby="auth-code-error">
        <button type="button" class="secondary auth-send-btn" id="send-code">发送验证码</button>
      </div>
      <p id="auth-code-error" class="field-error" role="alert"></p>
    </div>
    <div class="login-field">
      <label for="auth-password" id="auth-password-label">密码</label>
      ${passwordFieldHtml({
        id: 'auth-password',
        name: 'password',
        autocomplete: 'current-password',
        placeholder: '请输入密码',
        describedBy: 'auth-password-error',
        toggleId: 'auth-password-toggle',
      })}
      <small id="auth-password-hint" class="auth-hint" data-reg hidden>8–20 位，须包含英文字母、数字和英文标点，不能含空格、中文或表情；支持粘贴与密码管理器。</small>
      <p id="auth-password-error" class="field-error" role="alert"></p>
    </div>
    <div class="login-field" data-reg hidden>
      <label for="auth-password-confirm" id="auth-password-confirm-label">再次输入密码</label>
      ${passwordFieldHtml({
        id: 'auth-password-confirm',
        autocomplete: 'new-password',
        placeholder: '请再次输入密码',
        describedBy: 'auth-password-confirm-error',
        toggleId: 'auth-password-confirm-toggle',
      })}
      <p id="auth-password-confirm-error" class="field-error" role="alert"></p>
    </div>
    <button class="primary" type="submit" id="auth-submit">登录</button>
  </form>`;

function safeUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    const parsed = new URL(value, location.href);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : '';
  } catch {
    return '';
  }
}

export async function fetchAuthConfig() {
  try {
    const res = await fetch('/api/auth/config', { headers: { Accept: 'application/json' } });
    if (!res.ok) return {};
    const data = await res.json();
    return { chatUrl: safeUrl(data?.chatUrl), adminUrl: safeUrl(data?.adminUrl) };
  } catch {
    return {};
  }
}

export const fetchSession = () => api('me');
export const logoutSession = () => api('logout', {});
export const isAdminPath = (pathname = location.pathname) => pathname === '/admin' || pathname === '/admin/';
export const navigateExternal = url => (globalThis.__echoNavigate ?? (href => location.assign(href)))(url);

export function validPassword(value) {
  return typeof value === 'string' && value.length >= 8 && value.length <= 20
    && !/[^\x21-\x7e]/u.test(value)
    && /[A-Za-z]/u.test(value) && /[0-9]/u.test(value) && /[^A-Za-z0-9]/u.test(value);
}
const fieldErr = (body, input, msg) => {
  body.querySelector('#' + input.id + '-error').textContent = msg;
  input.setAttribute('aria-invalid', msg ? 'true' : 'false');
};
const setAltchaError = (els, altcha, msg) => {
  els.altchaError.textContent = msg;
  altcha?.widget?.setAttribute('aria-invalid', msg ? 'true' : 'false');
};

function bindSendCode(body, els, ctx, altcha) {
  const sync = () => {
    const left = Math.ceil((ctx.resendUntil - Date.now()) / 1000);
    els.send.disabled = left > 0;
    els.send.textContent = left > 0 ? `${left} 秒后重发` : (ctx.resendUntil ? '重新发送' : '发送验证码');
    if (left <= 0) ctx.stopTimer();
  };
  if (ctx.resendUntil > Date.now()) ctx.startTimer(sync);
  els.send.addEventListener('click', async () => {
    els.formError.textContent = '';
    els.status.textContent = '';
    const addr = els.email.value.trim();
    if (!EMAIL_RE.test(addr)) {
      fieldErr(body, els.email, '请输入有效的电子邮箱地址');
      return els.email.focus();
    }
    const proof = altcha?.getPayload();
    if (!proof) {
      setAltchaError(els, altcha, '请先完成人机验证');
      return altcha?.focus();
    }
    setAltchaError(els, altcha, '');
    fieldErr(body, els.code, '');
    els.send.disabled = true;
    els.send.textContent = '发送中…';
    try {
      await api('register/code', { email: addr, altcha: proof });
      altcha.reset();
      els.status.textContent = '验证码已发送，10 分钟内有效。';
      ctx.resendUntil = Date.now() + 60000;
      ctx.startTimer(sync);
      els.code.focus();
    } catch (err) {
      altcha.reset();
      if (err.field === 'altcha') {
        setAltchaError(els, altcha, err.message);
        altcha.focus();
      } else if (err.message.includes('邮箱')) {
        fieldErr(body, els.email, err.message);
        els.email.focus();
      } else {
        fieldErr(body, els.code, err.message);
      }
      if (ctx.resendUntil > Date.now()) ctx.startTimer(sync);
      else {
        els.send.disabled = false;
        els.send.textContent = ctx.resendUntil ? '重新发送' : '发送验证码';
      }
    }
  });
}

function fillCard(container, { eyebrow = 'Echo', heading, account, subtitle = '' }) {
  container.querySelector('.eyebrow').textContent = eyebrow;
  container.querySelector('#login-title').textContent = heading;
  const pill = container.querySelector('.auth-account-pill');
  pill.hidden = !account;
  if (account) pill.textContent = `当前账号：${account.email}`;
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
  for (const node of body.querySelectorAll('[data-reg]')) node.hidden = true;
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
  const email = Object.assign(document.createElement('span'), {
    className: 'chat-account-email', textContent: account.email, title: account.email,
  });
  bar.append(email, pendingBtn('退出登录', '正在退出…', 'quiet chat-logout-btn', onLogout, onError));
  host.replaceChildren(bar);
}

async function submitForm(body, isReg, els, toggles, ctx) {
  const email = els.email.value.trim();
  const displayName = normalizeDisplayName(els.displayName.value);
  const displayNameMsg = isReg ? validateDisplayNameError(els.displayName.value, { emptyMessage: '请输入昵称（1–60 个字符）' }) : '';
  const code = els.code.value.trim();
  const password = els.password.value;
  const confirmPassword = els.confirmPassword.value;
  const passwordMsg = !password
    ? (isReg ? '请设置密码' : '请输入密码')
    : (isReg && !validPassword(password) ? PASSWORD_RULE : '');
  const confirmMsg = !isReg
    ? ''
    : (!confirmPassword ? '请再次输入密码' : (confirmPassword !== password ? PASSWORD_CONFIRM_MISMATCH : ''));
  const checks = [
    [!EMAIL_RE.test(email), els.email, '请输入有效的电子邮箱地址'],
    ...(isReg ? [[Boolean(displayNameMsg), els.displayName, displayNameMsg]] : []),
    ...(isReg ? [[!CODE_RE.test(code), els.code, '请输入 6 位数字验证码']] : []),
    [Boolean(passwordMsg), els.password, passwordMsg],
    ...(isReg ? [[Boolean(confirmMsg), els.confirmPassword, confirmMsg]] : []),
  ];
  let firstInvalid;
  for (const [bad, input, msg] of checks) {
    fieldErr(body, input, bad ? msg : '');
    if (bad) firstInvalid ||= input;
  }
  if (firstInvalid) return firstInvalid.focus();

  els.submit.disabled = true;
  els.submit.textContent = isReg ? '正在注册…' : '正在登录…';
  if (isReg) {
    try {
      await api('register', { email, displayName, code, password });
    } catch (err) {
      if (err.status === 409) {
        fieldErr(body, els.email, err.message);
        els.email.focus();
      } else if (err.field === 'displayName' || err.message.includes('名称') || err.message.includes('昵称')) {
        fieldErr(body, els.displayName, err.message);
        els.displayName.focus();
      } else if (err.message.includes('验证码')) {
        fieldErr(body, els.code, err.message);
        els.code.focus();
      } else if (err.message.includes('密码')) {
        fieldErr(body, els.password, err.message);
        els.password.focus();
      } else {
        els.formError.textContent = err.message;
      }
      els.submit.disabled = false;
      els.submit.textContent = '注册并登录';
      return;
    }
    els.submit.textContent = '正在登录…';
  }
  try {
    const account = await api('login', { email, password });
    els.password.value = '';
    els.confirmPassword.value = '';
    toggles.forEach(toggle => toggle.reset());
    await ctx.onAuthenticated(account);
  } catch (err) {
    if (isReg) {
      return renderForm(ctx, {
        mode: 'login', email, focus: 'password',
        error: `账号已注册，自动登录失败（${err.message}），请重新输入密码登录。`,
      });
    }
    els.status.textContent = '';
    els.formError.textContent = err.message;
    els.submit.disabled = false;
    els.submit.textContent = '登录';
  }
}

function renderForm(ctx, { mode = 'login', email = '', displayName = '', notice = '', error = '', focus = 'email' } = {}) {
  const isReg = mode === 'register';
  const formHost = ctx.ensureHoloFormShell();
  const body = fillCard(formHost, {
    heading: isReg ? '注册账号' : '登录回声',
    subtitle: isReg ? '填写邮箱、昵称与六位验证码创建账号，完成后自动登录。' : '使用邮箱与密码登录网页对话或管理台。',
  });
  body.innerHTML = FORM_HTML;
  const q = sel => body.querySelector(sel);
  const els = {
    email: q('#auth-email'), displayName: q('#auth-display-name'), code: q('#auth-code'), password: q('#auth-password'),
    passwordToggle: q('#auth-password-toggle'), confirmPassword: q('#auth-password-confirm'),
    confirmPasswordToggle: q('#auth-password-confirm-toggle'),
    send: q('#send-code'), submit: q('#auth-submit'), status: q('#auth-status'),
    formError: q('#login-error'), altchaSlot: q('.auth-altcha-slot'), altchaError: q('#auth-altcha-error'),
  };
  const toggles = [
    bindPasswordToggle(els.password, els.passwordToggle, isReg
      ? { showLabel: '显示设置的密码', hideLabel: '隐藏设置的密码' }
      : { showLabel: '显示密码', hideLabel: '隐藏密码' }),
    bindPasswordToggle(els.confirmPassword, els.confirmPasswordToggle, {
      showLabel: '显示再次输入的密码',
      hideLabel: '隐藏再次输入的密码',
    }),
  ];
  for (const input of [els.email, els.displayName, els.code, els.confirmPassword]) {
    input.addEventListener('input', () => fieldErr(body, input, ''));
  }
  els.password.addEventListener('input', () => {
    fieldErr(body, els.password, '');
    if (!isReg) return;
    const confirmError = q('#auth-password-confirm-error').textContent;
    if (confirmError === PASSWORD_CONFIRM_MISMATCH || (confirmError && els.confirmPassword.value)) {
      fieldErr(body, els.confirmPassword, '');
    }
  });
  for (const node of body.querySelectorAll('[data-reg]')) node.hidden = !isReg;
  q('#auth-password-label').textContent = isReg ? '设置密码' : '密码';
  els.password.autocomplete = isReg ? 'new-password' : 'current-password';
  els.password.placeholder = isReg ? '8–20 位，含字母、数字和英文标点' : '请输入密码';
  els.password.setAttribute('aria-describedby', isReg ? 'auth-password-hint auth-password-error' : 'auth-password-error');
  els.submit.textContent = isReg ? '注册并登录' : '登录';
  els.email.value = email;
  els.displayName.value = displayName || ctx.draftDisplayName || '';
  els.status.textContent = notice;
  els.formError.textContent = error;

  for (const tab of body.querySelectorAll('.auth-tab')) {
    const selected = tab.dataset.mode === mode;
    tab.setAttribute('aria-selected', String(selected));
    tab.addEventListener('click', () => {
      if (selected) return;
      if (isReg) ctx.draftDisplayName = els.displayName.value;
      renderForm(ctx, { mode: tab.dataset.mode, email: els.email.value.trim(), displayName: ctx.draftDisplayName });
    });
    tab.addEventListener('keydown', event => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      if (isReg) ctx.draftDisplayName = els.displayName.value;
      renderForm(ctx, { mode: isReg ? 'login' : 'register', email: els.email.value.trim(), displayName: ctx.draftDisplayName });
      ctx.loginEl.querySelector('.auth-tab[aria-selected="true"]')?.focus();
    });
  }

  if (isReg) {
    const altcha = mountRegistrationAltcha(els.altchaSlot, {
      onChange({ state, error: altchaErr }) {
        if (altchaErr) setAltchaError(els, altcha, altchaErr);
        else if (state === 'verified' || state === 'verifying') setAltchaError(els, altcha, '');
      },
    });
    bindSendCode(body, els, ctx, altcha);
  }
  q('#credentials').addEventListener('submit', event => {
    event.preventDefault();
    els.formError.textContent = '';
    els.status.textContent = '';
    submitForm(body, isReg, els, toggles, ctx);
  });
  if (!ctx.loginEl?.ownerDocument?.querySelector('dialog.showcase-dialog[open]')) {
    (focus === 'password' ? els.password : els.email).focus();
  }
}

export function createSessionGate({ loginEl, appEl, onSession, onUnauthenticated, onAuthenticated, onLogout }) {
  let config = {};
  let handle;
  let checkSeq = 0;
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
  const ctx = {
    loginEl,
    resendUntil: 0,
    ensureHoloFormShell,
    unmountHolo,
    stopTimer() {
      clearInterval(handle);
      handle = undefined;
    },
    startTimer(fn) {
      ctx.stopTimer();
      fn();
      handle = setInterval(fn, 1000);
    },
    onAuthenticated: async account => {
      const seq = ++checkSeq;
      if (!config.chatUrl && !config.adminUrl) config = await fetchAuthConfig();
      if (seq !== checkSeq) return;
      await onAuthenticated(account, config);
    },
  };
  const showCard = ({ eyebrow, heading, account, subtitle, status = '', error = '', actions = [] }) => {
    ctx.stopTimer();
    unmountHolo();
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
  };
  async function check({ notice = '' } = {}) {
    const seq = ++checkSeq;
    showCard({ heading: '正在检查登录状态', status: '请稍候，正在确认当前会话…' });
    const [me, cfg] = await Promise.allSettled([fetchSession(), fetchAuthConfig()]);
    if (seq !== checkSeq) return;
    config = cfg.status === 'fulfilled' ? cfg.value : {};
    if (me.status === 'rejected') {
      if (me.reason.status === 401) return onUnauthenticated(notice, config);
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
      if (appEl) appEl.hidden = true;
      loginEl.hidden = false;
      renderForm(ctx, opts);
    },
    showNotice({ eyebrow, heading, account, subtitle, chatUrl, allowRecheck = false }) {
      checkSeq++;
      const actions = [];
      if (chatUrl) {
        actions.push(() => Object.assign(document.createElement('a'), {
          className: 'primary auth-link-btn', textContent: '前往网页对话', href: chatUrl,
        }));
      }
      actions.push(onErr => pendingBtn('退出登录', '正在退出…', chatUrl ? 'secondary' : 'primary', onLogout, onErr));
      if (allowRecheck) actions.push(onErr => pendingBtn('重新检查权限', '正在检查…', 'quiet', () => check(), onErr));
      showCard({ eyebrow, heading, account, subtitle, actions });
    },
  };
}
