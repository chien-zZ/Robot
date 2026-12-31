import { api } from './ui.js';
import { normalizeDisplayName, validateDisplayNameError } from './chat-api.js';
import { bindPasswordToggle, passwordFieldHtml } from './password-field.js';
import { PASSWORD_RULE, validPassword } from './password-policy.js';
import { mountRegistrationAltcha } from './registration-altcha.js';
import { validatePassCodeInput } from './temporary-access.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const CODE_RE = /^\d{6}$/u;
const PASSWORD_CONFIRM_MISMATCH = '两次输入的密码不一致';
const AUTH_MODES = ['login', 'register', 'pass'];

export const FORM_HTML = `
  <div class="auth-tabs" role="tablist" aria-label="账号操作">
    <button type="button" class="auth-tab" role="tab" data-mode="login" aria-controls="credentials">登录</button>
    <button type="button" class="auth-tab" role="tab" data-mode="register" aria-controls="credentials">注册</button>
    <button type="button" class="auth-tab" role="tab" data-mode="pass" aria-controls="credentials">临时通行证</button>
  </div>
  <form id="credentials" novalidate>
    <p id="auth-status" class="auth-status" role="status" aria-live="polite"></p>
    <p id="login-error" class="field-error" role="alert"></p>
    <div class="login-field" data-pass hidden>
      <label for="auth-pass-code">临时通行证</label>
      <input id="auth-pass-code" name="code" type="text" autocomplete="off" spellcheck="false" autocapitalize="characters"
        placeholder="输入 RP 开头的临时通行证" aria-describedby="auth-pass-code-hint auth-pass-code-error">
      <small id="auth-pass-code-hint" class="auth-hint">格式为 RP 开头加 32 位十六进制字符，不区分大小写，可省略连字符；重新登录可继续本人会话。</small>
      <p id="auth-pass-code-error" class="field-error" role="alert"></p>
    </div>
    <div class="login-field" data-account>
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
    <div class="login-field" data-account>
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

const fieldErr = (body, input, msg) => {
  body.querySelector('#' + input.id + '-error').textContent = msg;
  input.setAttribute('aria-invalid', msg ? 'true' : 'false');
};

const setAltchaError = (els, altcha, msg) => {
  els.altchaError.textContent = msg;
  altcha?.widget?.setAttribute('aria-invalid', msg ? 'true' : 'false');
};

function showSendCodeError(body, els, ctx, altcha, sync, err) {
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

async function requestRegisterCode(state, { body, els, ctx, altcha, sync, resetForEmailChange, addr, proof }) {
  const seq = ++state.sendSeq;
  state.sendingEmail = addr;
  state.altchaState.email = '';
  setAltchaError(els, altcha, '');
  fieldErr(body, els.code, '');
  els.send.disabled = true;
  els.send.textContent = '发送中…';
  try {
    await api('register/code', { email: addr, altcha: proof });
    if (seq !== state.sendSeq || !state.isActiveForm()) return;
    if (els.email.value.trim() !== addr) return resetForEmailChange({ resetCooldown: true });
    state.sendingEmail = '';
    state.verifiedEmail = addr;
    altcha.markCodeSent();
    setAltchaError(els, altcha, '');
    els.status.textContent = '验证码已发送，10 分钟内有效。';
    ctx.resendUntil = Date.now() + 60000;
    ctx.startTimer(sync);
    els.code.focus();
  } catch (err) {
    if (seq !== state.sendSeq || !state.isActiveForm()) return;
    if (els.email.value.trim() !== addr) return resetForEmailChange({ resetCooldown: true });
    state.sendingEmail = '';
    state.verifiedEmail = '';
    showSendCodeError(body, els, ctx, altcha, sync, err);
  }
}

function bindSendCode(body, els, ctx, altcha, formSeq, altchaState) {
  const state = {
    sendSeq: 0,
    verifiedEmail: '',
    sendingEmail: '',
    altchaState,
    isActiveForm: () => formSeq === ctx.authFormSeq && els.send.isConnected && !ctx.loginEl?.hidden,
  };
  const sync = () => {
    if (!state.isActiveForm()) return ctx.stopTimer();
    const left = Math.ceil((ctx.resendUntil - Date.now()) / 1000);
    els.send.disabled = left > 0;
    els.send.textContent = left > 0 ? `${left} 秒后重发` : (ctx.resendUntil ? '重新发送' : '发送验证码');
    if (left <= 0) ctx.stopTimer();
  };
  const resetForEmailChange = ({ resetCooldown = false } = {}) => {
    state.sendSeq++;
    state.verifiedEmail = '';
    state.sendingEmail = '';
    altchaState.email = '';
    altcha.reset();
    setAltchaError(els, altcha, '');
    if (resetCooldown) {
      els.status.textContent = '';
      ctx.resendUntil = 0;
      ctx.stopTimer();
      sync();
    }
  };
  const onEmailChange = () => {
    const current = els.email.value.trim();
    if ((state.sendingEmail && current !== state.sendingEmail) || (state.verifiedEmail && current !== state.verifiedEmail)) {
      resetForEmailChange({ resetCooldown: true });
    } else if (altchaState.email && current !== altchaState.email) {
      resetForEmailChange();
    }
  };
  if (ctx.resendUntil > Date.now()) ctx.startTimer(sync);
  els.email.addEventListener('input', onEmailChange);
  els.email.addEventListener('change', onEmailChange);
  els.send.addEventListener('click', () => {
    els.formError.textContent = '';
    els.status.textContent = '';
    const addr = els.email.value.trim();
    if (!EMAIL_RE.test(addr)) {
      fieldErr(body, els.email, '请输入有效的电子邮箱地址');
      return els.email.focus();
    }
    if (altcha?.isCodeSent() || (altchaState.email && addr !== altchaState.email)) {
      state.verifiedEmail = '';
      altchaState.email = '';
      altcha.reset();
      setAltchaError(els, altcha, '请先重新完成人机验证');
      return altcha.focus();
    }
    const proof = altcha?.consumePayload();
    if (!proof) {
      setAltchaError(els, altcha, '请先完成人机验证');
      return altcha?.focus();
    }
    requestRegisterCode(state, { body, els, ctx, altcha, sync, resetForEmailChange, addr, proof });
  });
}

function mountRegisterVerification(body, els, ctx, formSeq) {
  const altchaState = { email: '' };
  const altcha = mountRegistrationAltcha(els.altchaSlot, {
    onChange({ state, error: altchaErr }) {
      if (altchaErr) {
        altchaState.email = '';
        setAltchaError(els, altcha, altchaErr);
      } else if (state === 'verified') {
        altchaState.email = els.email.value.trim();
        setAltchaError(els, altcha, '');
      } else if (state === 'verifying') {
        setAltchaError(els, altcha, '');
      } else {
        altchaState.email = '';
      }
    },
  });
  bindSendCode(body, els, ctx, altcha, formSeq, altchaState);
}

async function submitPassForm(body, els, ctx) {
  const code = els.passCode.value.trim();
  const codeMsg = validatePassCodeInput(code);
  fieldErr(body, els.passCode, codeMsg);
  if (codeMsg) return els.passCode.focus();
  els.submit.disabled = true;
  els.submit.textContent = '正在验证…';
  try {
    const account = await api('login', { code });
    els.passCode.value = '';
    await ctx.onAuthenticated(account);
  } catch (err) {
    els.status.textContent = '';
    els.formError.textContent = err.message;
    els.submit.disabled = false;
    els.submit.textContent = '使用通行证登录';
    els.passCode.focus();
  }
}

async function submitAccountForm(body, isReg, els, toggles, ctx, fillCard) {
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
      return renderAuthForm(ctx, fillCard, {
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

function queryAuthEls(body) {
  const q = sel => body.querySelector(sel);
  return {
    passCode: q('#auth-pass-code'),
    email: q('#auth-email'), displayName: q('#auth-display-name'), code: q('#auth-code'), password: q('#auth-password'),
    passwordToggle: q('#auth-password-toggle'), confirmPassword: q('#auth-password-confirm'),
    confirmPasswordToggle: q('#auth-password-confirm-toggle'),
    send: q('#send-code'), submit: q('#auth-submit'), status: q('#auth-status'),
    formError: q('#login-error'), altchaSlot: q('.auth-altcha-slot'), altchaError: q('#auth-altcha-error'),
  };
}

function cardCopyForMode(mode) {
  if (mode === 'register') {
    return { heading: '注册账号', subtitle: '填写邮箱、昵称与六位验证码创建账号，完成后自动登录。' };
  }
  if (mode === 'pass') {
    return { heading: '临时通行证登录', subtitle: '手动输入管理员提供的临时通行证，无需注册或密码。' };
  }
  return { heading: '登录回声', subtitle: '使用邮箱与密码登录网页对话。' };
}

function bindAuthTabs(body, mode, els, ctx, fillCard) {
  const isReg = mode === 'register';
  const switchTo = nextMode => {
    if (nextMode === mode) return;
    if (isReg) ctx.draftDisplayName = els.displayName.value;
    renderAuthForm(ctx, fillCard, {
      mode: nextMode,
      email: els.email.value.trim(),
      displayName: ctx.draftDisplayName,
    });
  };
  for (const tab of body.querySelectorAll('.auth-tab')) {
    const selected = tab.dataset.mode === mode;
    tab.setAttribute('aria-selected', String(selected));
    tab.addEventListener('click', () => switchTo(tab.dataset.mode));
    tab.addEventListener('keydown', event => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      const idx = AUTH_MODES.indexOf(mode);
      const step = event.key === 'ArrowRight' ? 1 : -1;
      const next = AUTH_MODES[(idx + step + AUTH_MODES.length) % AUTH_MODES.length];
      switchTo(next);
      ctx.loginEl.querySelector('.auth-tab[aria-selected="true"]')?.focus();
    });
  }
}

export function renderAuthForm(ctx, fillCard, {
  mode = 'login', email = '', displayName = '', notice = '', error = '', focus = 'email',
} = {}) {
  const formSeq = (ctx.authFormSeq ?? 0) + 1;
  ctx.authFormSeq = formSeq;
  const safeMode = AUTH_MODES.includes(mode) ? mode : 'login';
  const isReg = safeMode === 'register';
  const isPass = safeMode === 'pass';
  const formHost = ctx.ensureHoloFormShell();
  const body = fillCard(formHost, cardCopyForMode(safeMode));
  body.innerHTML = FORM_HTML;
  const els = queryAuthEls(body);
  const toggles = [
    bindPasswordToggle(els.password, els.passwordToggle, isReg
      ? { showLabel: '显示设置的密码', hideLabel: '隐藏设置的密码' }
      : { showLabel: '显示密码', hideLabel: '隐藏密码' }),
    bindPasswordToggle(els.confirmPassword, els.confirmPasswordToggle, {
      showLabel: '显示再次输入的密码',
      hideLabel: '隐藏再次输入的密码',
    }),
  ];
  for (const input of [els.passCode, els.email, els.displayName, els.code, els.confirmPassword]) {
    input.addEventListener('input', () => fieldErr(body, input, ''));
  }
  els.password.addEventListener('input', () => {
    fieldErr(body, els.password, '');
    if (!isReg) return;
    const confirmError = body.querySelector('#auth-password-confirm-error').textContent;
    if (confirmError === PASSWORD_CONFIRM_MISMATCH || (confirmError && els.confirmPassword.value)) {
      fieldErr(body, els.confirmPassword, '');
    }
  });
  for (const node of body.querySelectorAll('[data-reg]')) node.hidden = !isReg;
  for (const node of body.querySelectorAll('[data-account]')) node.hidden = isPass;
  for (const node of body.querySelectorAll('[data-pass]')) node.hidden = !isPass;
  body.querySelector('#auth-password-label').textContent = isReg ? '设置密码' : '密码';
  els.password.autocomplete = isReg ? 'new-password' : 'current-password';
  els.password.placeholder = isReg ? '8–20 位，含字母、数字和英文标点' : '请输入密码';
  els.password.setAttribute('aria-describedby', isReg ? 'auth-password-hint auth-password-error' : 'auth-password-error');
  els.submit.textContent = isPass ? '使用通行证登录' : (isReg ? '注册并登录' : '登录');
  els.email.value = email;
  els.displayName.value = displayName || ctx.draftDisplayName || '';
  els.status.textContent = notice;
  els.formError.textContent = error;

  bindAuthTabs(body, safeMode, els, ctx, fillCard);
  if (isReg) mountRegisterVerification(body, els, ctx, formSeq);
  body.querySelector('#credentials').addEventListener('submit', event => {
    event.preventDefault();
    els.formError.textContent = '';
    els.status.textContent = '';
    if (isPass) submitPassForm(body, els, ctx);
    else submitAccountForm(body, isReg, els, toggles, ctx, fillCard);
  });
  if (!ctx.loginEl?.ownerDocument?.querySelector('dialog.showcase-dialog[open]')) {
    (isPass ? els.passCode : (focus === 'password' ? els.password : els.email)).focus();
  }
}
