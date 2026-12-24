import { changePassword } from './chat-api.js';
import { bindPasswordToggle, passwordFieldHtml } from './password-field.js';
import { PASSWORD_RULE, validPassword } from './password-policy.js';

const MISMATCH_MSG = '两次输入的新密码不一致';
const SAME_AS_TEMP_MSG = '新密码不能与临时密码相同。';

const FORCE_FORM_HTML = `
  <form id="credentials" class="force-password-form" novalidate>
    <p id="auth-status" class="auth-status" role="status" aria-live="polite"></p>
    <p id="login-error" class="field-error" role="alert"></p>
    <div class="login-field">
      <label for="auth-temp-password">临时密码</label>
      ${passwordFieldHtml({
        id: 'auth-temp-password',
        name: 'currentPassword',
        autocomplete: 'current-password',
        placeholder: '请输入管理员提供的临时密码',
        describedBy: 'auth-temp-password-error',
        toggleId: 'auth-temp-password-toggle',
      })}
      <p id="auth-temp-password-error" class="field-error" role="alert"></p>
    </div>
    <div class="login-field">
      <label for="auth-new-password">新密码</label>
      ${passwordFieldHtml({
        id: 'auth-new-password',
        name: 'newPassword',
        autocomplete: 'new-password',
        placeholder: '8–20 位，含字母、数字和英文标点',
        describedBy: 'auth-new-password-hint auth-new-password-error',
        toggleId: 'auth-new-password-toggle',
      })}
      <small id="auth-new-password-hint" class="auth-hint">8–20 位，须包含英文字母、数字和英文标点，不能含空格，且不能与临时密码相同；支持粘贴与密码管理器。</small>
      <p id="auth-new-password-error" class="field-error" role="alert"></p>
    </div>
    <div class="login-field">
      <label for="auth-confirm-password">再次输入新密码</label>
      ${passwordFieldHtml({
        id: 'auth-confirm-password',
        autocomplete: 'new-password',
        placeholder: '请再次输入新密码',
        describedBy: 'auth-confirm-password-error',
        toggleId: 'auth-confirm-password-toggle',
      })}
      <p id="auth-confirm-password-error" class="field-error" role="alert"></p>
    </div>
    <div class="force-password-actions">
      <button class="primary" type="submit" id="auth-password-submit">保存新密码并重新登录</button>
      <button class="secondary" type="button" id="auth-password-logout">退出登录</button>
    </div>
  </form>`;

function setFieldErr(body, input, msg) {
  body.querySelector('#' + input.id + '-error').textContent = msg;
  input.setAttribute('aria-invalid', msg ? 'true' : 'false');
}

function clearSecrets(els, toggles) {
  els.current.value = '';
  els.next.value = '';
  els.confirm.value = '';
  toggles.forEach(toggle => toggle.reset());
}

function validateFields(body, els) {
  const current = els.current.value;
  const next = els.next.value;
  const confirm = els.confirm.value;
  const nextMsg = !next
    ? '请设置新密码'
    : (!validPassword(next) ? PASSWORD_RULE : (next === current ? SAME_AS_TEMP_MSG : ''));
  const confirmMsg = !confirm ? '请再次输入新密码' : (confirm !== next ? MISMATCH_MSG : '');
  const checks = [
    [!current, els.current, '请输入临时密码'],
    [Boolean(nextMsg), els.next, nextMsg],
    [Boolean(confirmMsg), els.confirm, confirmMsg],
  ];
  let firstInvalid = null;
  for (const [bad, input, msg] of checks) {
    setFieldErr(body, input, bad ? msg : '');
    if (bad && !firstInvalid) firstInvalid = input;
  }
  if (firstInvalid) {
    firstInvalid.focus();
    return null;
  }
  return { current, next };
}

function bindForceActions(body, els, toggles, { account, isActive, onSuccess, onExpired, onLogout }) {
  let busy = false;
  els.logout.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    els.formError.textContent = '';
    els.submit.disabled = els.logout.disabled = true;
    els.logout.textContent = '正在退出…';
    clearSecrets(els, toggles);
    try {
      await onLogout();
    } catch (err) {
      if (!isActive()) return;
      els.formError.textContent = err.message || '退出登录失败，请稍后重试。';
      els.submit.disabled = els.logout.disabled = false;
      els.logout.textContent = '退出登录';
      busy = false;
    }
  });

  els.form.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy) return;
    els.formError.textContent = '';
    const values = validateFields(body, els);
    if (!values) return;
    busy = true;
    els.submit.disabled = els.logout.disabled = true;
    els.submit.textContent = '正在保存…';
    try {
      await changePassword(values.current, values.next);
      clearSecrets(els, toggles);
      if (isActive()) onSuccess(account?.email || '');
    } catch (err) {
      if (!isActive()) return;
      if (err.status === 401) {
        clearSecrets(els, toggles);
        return onExpired(err.message || '登录会话已过期，请重新登录。');
      }
      if (err.status === 422 && err.field === 'currentPassword') {
        setFieldErr(body, els.current, err.message);
        els.current.focus();
      } else if (err.status === 422 && err.field === 'newPassword') {
        setFieldErr(body, els.next, err.message);
        els.next.focus();
      } else {
        els.formError.textContent = err.message || '修改密码失败，请稍后重试。';
      }
      els.submit.disabled = els.logout.disabled = false;
      els.submit.textContent = '保存新密码并重新登录';
      busy = false;
    }
  });
}

export function mountForcePasswordChange(body, callbacks) {
  body.innerHTML = FORCE_FORM_HTML;
  const q = sel => body.querySelector(sel);
  const els = {
    form: q('#credentials'),
    formError: q('#login-error'),
    current: q('#auth-temp-password'),
    next: q('#auth-new-password'),
    confirm: q('#auth-confirm-password'),
    submit: q('#auth-password-submit'),
    logout: q('#auth-password-logout'),
  };
  const toggles = [
    bindPasswordToggle(els.current, q('#auth-temp-password-toggle'), {
      showLabel: '显示临时密码', hideLabel: '隐藏临时密码',
    }),
    bindPasswordToggle(els.next, q('#auth-new-password-toggle'), {
      showLabel: '显示新密码', hideLabel: '隐藏新密码',
    }),
    bindPasswordToggle(els.confirm, q('#auth-confirm-password-toggle'), {
      showLabel: '显示再次输入的新密码', hideLabel: '隐藏再次输入的新密码',
    }),
  ];

  els.current.addEventListener('input', () => {
    setFieldErr(body, els.current, '');
    if (q('#auth-new-password-error').textContent === SAME_AS_TEMP_MSG) setFieldErr(body, els.next, '');
  });
  els.next.addEventListener('input', () => {
    setFieldErr(body, els.next, '');
    if (q('#auth-confirm-password-error').textContent === MISMATCH_MSG) setFieldErr(body, els.confirm, '');
  });
  els.confirm.addEventListener('input', () => setFieldErr(body, els.confirm, ''));

  bindForceActions(body, els, toggles, callbacks);
  if (!body.ownerDocument?.querySelector('dialog.showcase-dialog[open]')) {
    els.current.focus();
  }
}
