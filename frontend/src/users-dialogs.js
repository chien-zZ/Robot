import { button, element as el } from './ui.js';
import { bindPasswordToggle, passwordFieldHtml } from './password-field.js';
import { PASSWORD_RULE, validPassword } from './password-policy.js';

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
