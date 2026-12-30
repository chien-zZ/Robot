import { button, element as el } from './ui.js';
import { bindPasswordToggle, passwordFieldHtml } from './password-field.js';
import { PASSWORD_RULE, validPassword } from './password-policy.js';

const EMAIL_LOCAL_RE = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/u;
const EMAIL_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

export function validAccountEmail(raw) {
  if (typeof raw !== 'string') return false;
  const email = raw.trim();
  if (!email || email.length > 254 || !/^[\x21-\x7e]+$/u.test(email)) return false;
  const [local, domain, ...extra] = email.toLowerCase().split('@');
  if (!domain || extra.length || local.length > 64 || !EMAIL_LOCAL_RE.test(local)) return false;
  const labels = domain.split('.');
  return labels.length >= 2 && labels.every(label => EMAIL_LABEL_RE.test(label));
}

function restoreDialogFocus(ui, opener, fallbackSelector) {
  if (opener?.isConnected && !opener.disabled) return opener.focus();
  if (fallbackSelector) ui.view.querySelector(fallbackSelector)?.focus();
}

export function createUserActionDialog(ui) {
  const dialog = el('dialog', null, 'confirmation user-action-dialog');
  const heading = el('h2');
  heading.id = 'user-action-heading';
  const details = el('div');
  details.id = 'user-action-details';
  const errorEl = el('p');
  errorEl.setAttribute('role', 'alert');
  dialog.setAttribute('aria-labelledby', heading.id);
  dialog.setAttribute('aria-describedby', details.id);

  let req = null;
  let busy = false;
  let opener = null;
  const cancel = button('取消', () => { if (!busy) dialog.close(); }, 'secondary');
  const confirm = button('确认', async () => {
    if (busy || !req) return;
    busy = true;
    cancel.disabled = confirm.disabled = true;
    confirm.textContent = req.busyText;
    errorEl.textContent = '';
    try {
      const result = await req.submit();
      dialog.close();
      if (ui.fresh()) await req.done(result);
    } catch (failure) {
      if (failure.status === 401 || failure.status === 403) {
        dialog.close();
        if (ui.fresh()) {
          await ui.fail(failure);
          if (ui.fresh()) req.onDenied?.(failure);
        }
      } else {
        errorEl.textContent = failure.message || '操作失败，请稍后重试。';
      }
    } finally {
      busy = false;
      cancel.disabled = confirm.disabled = false;
      if (req) confirm.textContent = req.confirmText;
    }
  }, 'primary');

  const actions = el('div', null, 'actions');
  actions.append(cancel, confirm);
  dialog.append(heading, details, errorEl, actions);

  dialog.addEventListener('click', event => { if (!busy && event.target === dialog) dialog.close(); });
  dialog.oncancel = event => { if (busy) event.preventDefault(); };
  dialog.addEventListener('close', () => restoreDialogFocus(ui, opener, req?.focusSelector));

  return {
    dialog,
    open(options) {
      req = options;
      opener = options.opener ?? null;
      heading.textContent = options.title;
      details.replaceChildren(...options.paragraphs.map(text => el('p', text)));
      confirm.className = options.tone === 'danger' ? 'danger' : 'primary';
      confirm.textContent = options.confirmText;
      errorEl.textContent = '';
      dialog.showModal();
      cancel.focus();
    },
  };
}

const CREATE_FORM_HTML = `
  <h2 id="user-create-heading">创建正式账号</h2>
  <p id="user-create-desc" class="user-reset-desc">账号创建后立即启用。请通过私下渠道告知用户临时密码（系统不发送邮件），用户首次登录时须先修改密码后方可使用业务功能。</p>
  <p id="user-create-error" class="field-error" role="alert"></p>
  <div class="user-reset-field">
    <label for="create-user-email">电子邮箱</label>
    <input id="create-user-email" name="email" type="email" autocomplete="off"
      placeholder="例如：zhangsan@example.com" aria-describedby="create-user-email-error">
    <p id="create-user-email-error" class="field-error" role="alert"></p>
  </div>
  <fieldset class="pass-radio-group user-create-roles">
    <legend>账号角色</legend>
    <div class="pass-radio-grid">
      <label class="radio-choice pass-choice">
        <input type="radio" name="role" value="user" checked>
        <span class="pass-choice-copy">
          <strong>普通用户</strong>
          <small>使用网页对话、个人工具与知识库问答</small>
        </span>
      </label>
      <label class="radio-choice pass-choice">
        <input type="radio" name="role" value="admin">
        <span class="pass-choice-copy">
          <strong>管理员</strong>
          <small>可进入管理台并管理账号、模型与知识库</small>
        </span>
      </label>
    </div>
    <p id="create-user-role-error" class="field-error" role="alert"></p>
  </fieldset>
  <div class="user-reset-field">
    <label for="create-temp-password">临时密码</label>
    ${passwordFieldHtml({
      id: 'create-temp-password',
      name: 'temporaryPassword',
      autocomplete: 'new-password',
      placeholder: '8–20 位，含字母、数字和英文标点',
      describedBy: 'create-temp-password-hint create-temp-password-error',
      toggleId: 'create-temp-password-toggle',
    })}
    <small id="create-temp-password-hint" class="auth-hint">8–20 位，须包含英文字母、数字和英文标点，不能含空格；支持粘贴，关闭后自动清空。</small>
    <p id="create-temp-password-error" class="field-error" role="alert"></p>
  </div>`;

function setInputError(input, errEl, message) {
  errEl.textContent = message;
  if (message) input.setAttribute('aria-invalid', 'true');
  else input.removeAttribute('aria-invalid');
}

function validateCreateFields({ emailInput, emailErr, passwordInput, passwordErr, roleRadios }) {
  const email = emailInput.value.trim();
  const temporaryPassword = passwordInput.value;
  const role = roleRadios.find(radio => radio.checked)?.value === 'admin' ? 'admin' : 'user';
  let firstInvalid = null;
  const emailMsg = !email ? '请输入电子邮箱地址' : (!validAccountEmail(email) ? '请输入有效的电子邮箱地址。' : '');
  setInputError(emailInput, emailErr, emailMsg);
  if (emailMsg) firstInvalid = emailInput;

  const pwdMsg = !temporaryPassword ? '请输入临时密码' : (!validPassword(temporaryPassword) ? PASSWORD_RULE : '');
  setInputError(passwordInput, passwordErr, pwdMsg);
  if (pwdMsg && !firstInvalid) firstInvalid = passwordInput;

  if (firstInvalid) {
    firstInvalid.focus();
    return null;
  }
  return { email, role, temporaryPassword };
}

function bindCreateSubmit(ctx) {
  const { ui, dialog, form, emailInput, emailErr, roleErr, passwordInput, passwordErr, formErr, roleRadios, cancel, submit, state, clearForm } = ctx;
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (state.busy || !state.req) return;
    formErr.textContent = '';
    roleErr.textContent = '';
    const payload = validateCreateFields({ emailInput, emailErr, passwordInput, passwordErr, roleRadios });
    if (!payload) return;
    state.busy = true;
    cancel.disabled = submit.disabled = true;
    submit.textContent = '正在创建…';
    try {
      const created = await state.req.submit(payload);
      clearForm();
      dialog.close();
      if (ui.fresh()) await state.req.done(created);
    } catch (failure) {
      if (failure.status === 401 || failure.status === 403) {
        clearForm();
        dialog.close();
        if (ui.fresh()) {
          await ui.fail(failure);
          if (ui.fresh()) state.req.onDenied?.(failure);
        }
      } else if (failure.status === 409 && failure.code === 'ACCOUNT_EMAIL_EXISTS') {
        setInputError(emailInput, emailErr, failure.message || '此邮箱已注册。');
        emailInput.focus();
      } else if (failure.status === 422 && failure.field === 'email') {
        setInputError(emailInput, emailErr, failure.message);
        emailInput.focus();
      } else if (failure.status === 422 && failure.field === 'temporaryPassword') {
        setInputError(passwordInput, passwordErr, failure.message);
        passwordInput.focus();
      } else if (failure.status === 422 && failure.field === 'role') {
        roleErr.textContent = failure.message;
      } else {
        formErr.textContent = failure.message || '创建账号失败，请稍后重试。';
      }
    } finally {
      state.busy = false;
      cancel.disabled = submit.disabled = false;
      submit.textContent = '确认创建';
    }
  });
}

export function createCreateUserDialog(ui) {
  const dialog = el('dialog', null, 'confirmation user-create-dialog');
  const form = el('form', null, 'user-reset-form');
  form.noValidate = true;
  form.innerHTML = CREATE_FORM_HTML;
  dialog.setAttribute('aria-labelledby', 'user-create-heading');
  dialog.setAttribute('aria-describedby', 'user-create-desc');

  const q = sel => form.querySelector(sel);
  const formErr = q('#user-create-error');
  const emailInput = q('#create-user-email');
  const emailErr = q('#create-user-email-error');
  const roleErr = q('#create-user-role-error');
  const roleRadios = [...form.querySelectorAll('input[name="role"]')];
  const passwordInput = q('#create-temp-password');
  const passwordErr = q('#create-temp-password-error');
  const toggle = bindPasswordToggle(passwordInput, q('#create-temp-password-toggle'), {
    showLabel: '显示临时密码', hideLabel: '隐藏临时密码',
  });
  const state = { req: null, busy: false, opener: null };

  const clearForm = () => {
    emailInput.value = '';
    passwordInput.value = '';
    for (const radio of roleRadios) radio.checked = radio.value === 'user';
    setInputError(emailInput, emailErr, '');
    setInputError(passwordInput, passwordErr, '');
    roleErr.textContent = '';
    formErr.textContent = '';
    toggle.reset();
  };

  const cancel = button('取消', () => { if (!state.busy) dialog.close(); }, 'secondary');
  const submit = el('button', '确认创建', 'primary');
  submit.type = 'submit';
  const actions = el('div', null, 'actions');
  actions.append(cancel, submit);
  form.append(actions);
  dialog.append(form);

  emailInput.addEventListener('input', () => { setInputError(emailInput, emailErr, ''); formErr.textContent = ''; });
  passwordInput.addEventListener('input', () => { setInputError(passwordInput, passwordErr, ''); formErr.textContent = ''; });
  for (const radio of roleRadios) radio.addEventListener('change', () => { roleErr.textContent = ''; formErr.textContent = ''; });
  dialog.addEventListener('click', event => { if (!state.busy && event.target === dialog) dialog.close(); });
  dialog.oncancel = event => { if (state.busy) event.preventDefault(); };
  dialog.addEventListener('close', () => {
    clearForm();
    restoreDialogFocus(ui, state.opener, state.req?.focusSelector);
  });
  bindCreateSubmit({
    ui, dialog, form, emailInput, emailErr, roleErr, passwordInput, passwordErr, formErr, roleRadios, cancel, submit, state, clearForm,
  });

  return {
    dialog,
    open(options) {
      state.req = options;
      state.opener = options.opener ?? null;
      clearForm();
      dialog.showModal();
      emailInput.focus();
    },
  };
}

const RESET_FORM_HTML = `
  <h2 id="user-reset-heading">重置账号密码</h2>
  <p class="user-reset-target" id="user-reset-target"></p>
  <p id="user-reset-desc" class="user-reset-desc">请设置临时密码，并通过私下渠道告知用户（系统不发送邮件）。提交后该账号现有会话将立即失效，下次登录时必须修改密码。</p>
  <p id="user-reset-error" class="field-error" role="alert"></p>
  <div class="user-reset-field">
    <label for="reset-temp-password">临时密码</label>
    ${passwordFieldHtml({
      id: 'reset-temp-password',
      name: 'temporaryPassword',
      autocomplete: 'new-password',
      placeholder: '8–20 位，含字母、数字和英文标点',
      describedBy: 'reset-temp-password-hint reset-temp-password-error',
      toggleId: 'reset-temp-password-toggle',
    })}
    <small id="reset-temp-password-hint" class="auth-hint">8–20 位，须包含英文字母、数字和英文标点，不能含空格；支持粘贴，关闭后自动清空。</small>
    <p id="reset-temp-password-error" class="field-error" role="alert"></p>
  </div>`;

function bindResetSubmit({ ui, dialog, form, input, fieldErr, formErr, cancel, submit, state, clearInput }) {
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (state.busy || !state.req) return;
    formErr.textContent = '';
    const temporaryPassword = input.value;
    const msg = !temporaryPassword ? '请输入临时密码' : (!validPassword(temporaryPassword) ? PASSWORD_RULE : '');
    if (msg) {
      fieldErr.textContent = msg;
      input.setAttribute('aria-invalid', 'true');
      return input.focus();
    }
    state.busy = true;
    cancel.disabled = submit.disabled = true;
    submit.textContent = '正在重置…';
    try {
      await state.req.submit(temporaryPassword);
      clearInput();
      dialog.close();
      if (ui.fresh()) await state.req.done();
    } catch (failure) {
      if (failure.status === 401 || failure.status === 403) {
        clearInput();
        dialog.close();
        if (ui.fresh()) {
          await ui.fail(failure);
          if (ui.fresh()) state.req.onDenied?.(failure);
        }
      } else if (failure.status === 422 && failure.field === 'temporaryPassword') {
        fieldErr.textContent = failure.message;
        input.setAttribute('aria-invalid', 'true');
        input.focus();
      } else {
        formErr.textContent = failure.message || '重置密码失败，请稍后重试。';
      }
    } finally {
      state.busy = false;
      cancel.disabled = submit.disabled = false;
      submit.textContent = '确认重置';
    }
  });
}

export function createResetPasswordDialog(ui) {
  const dialog = el('dialog', null, 'confirmation user-reset-dialog');
  const form = el('form', null, 'user-reset-form');
  form.noValidate = true;
  form.innerHTML = RESET_FORM_HTML;
  dialog.setAttribute('aria-labelledby', 'user-reset-heading');
  dialog.setAttribute('aria-describedby', 'user-reset-desc');

  const q = sel => form.querySelector(sel);
  const targetEl = q('#user-reset-target');
  const formErr = q('#user-reset-error');
  const input = q('#reset-temp-password');
  const fieldErr = q('#reset-temp-password-error');
  const toggle = bindPasswordToggle(input, q('#reset-temp-password-toggle'), {
    showLabel: '显示临时密码', hideLabel: '隐藏临时密码',
  });
  const state = { req: null, busy: false, opener: null };
  const clearInput = () => {
    input.value = '';
    fieldErr.textContent = '';
    formErr.textContent = '';
    input.removeAttribute('aria-invalid');
    toggle.reset();
  };

  const cancel = button('取消', () => { if (!state.busy) dialog.close(); }, 'secondary');
  const submit = el('button', '确认重置', 'primary');
  submit.type = 'submit';
  const actions = el('div', null, 'actions');
  actions.append(cancel, submit);
  form.append(actions);
  dialog.append(form);

  input.addEventListener('input', () => {
    fieldErr.textContent = '';
    formErr.textContent = '';
    input.removeAttribute('aria-invalid');
  });
  dialog.addEventListener('click', event => { if (!state.busy && event.target === dialog) dialog.close(); });
  dialog.oncancel = event => { if (state.busy) event.preventDefault(); };
  dialog.addEventListener('close', () => {
    clearInput();
    restoreDialogFocus(ui, state.opener, state.req?.focusSelector);
  });
  bindResetSubmit({ ui, dialog, form, input, fieldErr, formErr, cancel, submit, state, clearInput });

  return {
    dialog,
    open(options) {
      state.req = options;
      state.opener = options.opener ?? null;
      clearInput();
      targetEl.textContent = `目标账号：${options.email}`;
      dialog.showModal();
      input.focus();
    },
  };
}
