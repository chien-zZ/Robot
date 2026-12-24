import { button, element as el } from './ui.js';
import { PASS_PRESET_HOURS } from './temporary-access.js';

const CTRL_RE = /[\p{Cc}\p{Zl}\p{Zp}]/u;

function restoreFocus(ui, opener, fallbackSelector) {
  if (opener?.isConnected && !opener.disabled) return opener.focus();
  if (fallbackSelector) ui.view.querySelector(fallbackSelector)?.focus();
}

export function validatePassText(value, max, { required = false, label = '内容' } = {}) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (required && !trimmed) return `请输入${label}`;
  if (!trimmed) return '';
  if ([...trimmed].length > max || CTRL_RE.test(trimmed)) {
    return `${label}须为 1–${max} 个字符，且不能包含控制字符或换行符。`;
  }
  return '';
}

export function parseCustomHours(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : String(raw ?? '').trim();
  if (!trimmed) return { ok: false, error: '请选择或输入有效时长（正整数小时）。' };
  if (!/^\d+$/u.test(trimmed)) return { ok: false, error: '时长必须为正整数小时。' };
  const hours = Number(trimmed);
  if (!Number.isSafeInteger(hours) || hours < 1 || hours > 87600) {
    return { ok: false, error: '请输入 1 至 87600 之间的正整数小时。' };
  }
  return { ok: true, hours };
}

function buildHoursPicker(idPrefix, defaultHours = 24) {
  const wrap = el('div', null, 'pass-hours-picker');
  const presets = el('div', null, 'pass-preset-grid');
  presets.setAttribute('role', 'group');
  presets.setAttribute('aria-label', '常用有效时长');
  const presetBtns = new Map();

  const customRow = el('div', null, 'pass-custom-hours');
  const customLabel = el('label', '自定义小时');
  customLabel.htmlFor = `${idPrefix}-hours`;
  const inputWrap = el('div', null, 'pass-hours-input-wrap');
  const input = el('input');
  input.id = `${idPrefix}-hours`;
  input.name = 'hours';
  input.type = 'number';
  input.min = '1';
  input.step = '1';
  input.inputMode = 'numeric';
  input.placeholder = '输入正整数小时';
  input.value = String(defaultHours);
  const errorEl = el('p', '', 'field-error');
  errorEl.id = `${idPrefix}-hours-error`;
  errorEl.setAttribute('role', 'alert');
  input.setAttribute('aria-describedby', errorEl.id);
  inputWrap.append(input, el('span', '小时', 'pass-hours-unit'));
  customRow.append(customLabel, inputWrap, errorEl);

  const syncPresets = () => {
    const num = Number(input.value.trim());
    for (const [h, btn] of presetBtns) {
      btn.setAttribute('aria-pressed', String(Number.isSafeInteger(num) && num === h));
    }
  };
  const setError = msg => {
    errorEl.textContent = msg;
    input.setAttribute('aria-invalid', msg ? 'true' : 'false');
  };
  for (const h of PASS_PRESET_HOURS) {
    const label = h >= 24 && h % 24 === 0 ? `${h} 小时（${h / 24} 天）` : `${h} 小时`;
    const btn = button(label, () => {
      input.value = String(h);
      setError('');
      syncPresets();
    }, 'segment pass-preset-btn');
    btn.dataset.hours = String(h);
    presetBtns.set(h, btn);
    presets.append(btn);
  }
  input.addEventListener('input', () => {
    setError('');
    syncPresets();
  });
  syncPresets();
  wrap.append(presets, customRow);
  return {
    node: wrap,
    input,
    setError,
    reset(hours = defaultHours) {
      input.value = String(hours);
      setError('');
      syncPresets();
    },
    read() {
      const parsed = parseCustomHours(input.value);
      setError(parsed.ok ? '' : parsed.error);
      return parsed;
    },
  };
}

function buildRadioGroup({ name, legend, options, defaultValue }) {
  const fieldset = el('fieldset', null, 'pass-radio-group');
  fieldset.append(el('legend', legend));
  const grid = el('div', null, 'pass-radio-grid');
  const inputs = [];
  for (const opt of options) {
    const label = el('label', null, 'platform-choice pass-choice');
    const radio = el('input');
    radio.type = 'radio';
    radio.name = name;
    radio.value = opt.value;
    radio.checked = opt.value === defaultValue;
    const copy = el('span', null, 'pass-choice-copy');
    copy.append(el('strong', opt.title), el('small', opt.desc));
    label.append(radio, copy);
    grid.append(label);
    inputs.push(radio);
  }
  fieldset.append(grid);
  return {
    node: fieldset,
    value: () => inputs.find(r => r.checked)?.value ?? defaultValue,
    reset: () => { for (const r of inputs) r.checked = r.value === defaultValue; },
  };
}

function buildTextField({ id, name, label, maxLength, placeholder, rows = 0 }) {
  const field = el('div', null, 'pass-field');
  const labelEl = el('label', label);
  labelEl.htmlFor = id;
  const input = el(rows > 0 ? 'textarea' : 'input');
  input.id = id;
  input.name = name;
  input.maxLength = maxLength;
  input.placeholder = placeholder;
  if (rows > 0) input.rows = rows;
  const errorEl = el('p', '', 'field-error');
  errorEl.id = `${id}-error`;
  errorEl.setAttribute('role', 'alert');
  input.setAttribute('aria-describedby', errorEl.id);
  const setError = msg => {
    errorEl.textContent = msg;
    if (msg) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  };
  input.addEventListener('input', () => setError(''));
  field.append(labelEl, input, errorEl);
  return { node: field, input, setError };
}

function buildIssueFormFields() {
  const nameField = buildTextField({
    id: 'pass-issue-name', name: 'name', label: '访客名称', maxLength: 60, placeholder: '例如：张明（前端面试）',
  });
  const noteField = buildTextField({
    id: 'pass-issue-note', name: 'note', label: '备注（选填）', maxLength: 500,
    placeholder: '记录面试场次、岗位或交接说明（最多 500 字）', rows: 2,
  });
  const roleGroup = buildRadioGroup({
    name: 'role', legend: '访客角色', defaultValue: 'user',
    options: [
      { value: 'user', title: '普通访客', desc: '仅限私有网页对话、偏好、提醒与演示资料问答。' },
      { value: 'demo_admin', title: '演示管理员', desc: '另可进入管理台查看脱敏配置与本人请求追踪。' },
    ],
  });
  const hoursWrap = el('div', null, 'pass-field');
  hoursWrap.append(el('span', '有效时长', 'pass-field-label'));
  const hoursPicker = buildHoursPicker('pass-issue', 24);
  hoursWrap.append(hoursPicker.node);
  const activationGroup = buildRadioGroup({
    name: 'activation', legend: '生效方式', defaultValue: 'first_login',
    options: [
      { value: 'first_login', title: '首次登录生效（默认）', desc: '签发后 7 天内首次登录时开始计算有效时长。' },
      { value: 'immediate', title: '签发后立即生效', desc: '从签发时刻直接开始计时，适用于现场发放。' },
    ],
  });
  return { nameField, noteField, roleGroup, hoursWrap, hoursPicker, activationGroup };
}

function mapIssueError(err, { formErr, nameField, noteField, hoursPicker }) {
  if (err.status === 422 && err.field === 'name') {
    nameField.setError(err.message);
    return nameField.input.focus();
  }
  if (err.status === 422 && err.field === 'note') {
    noteField.setError(err.message);
    return noteField.input.focus();
  }
  if (err.status === 422 && err.field === 'hours') {
    hoursPicker.setError(err.message);
    return hoursPicker.input.focus();
  }
  formErr.textContent = err.message || '签发失败，请稍后重试。';
}

function bindIssueSubmit({ ui, dialog, form, formErr, fields, cancel, submit, state }) {
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (state.busy || !state.req) return;
    formErr.textContent = '';
    const { nameField, noteField, roleGroup, hoursPicker, activationGroup } = fields;
    const nErr = validatePassText(nameField.input.value, 60, { required: true, label: '访客名称' });
    const ntErr = validatePassText(noteField.input.value, 500, { required: false, label: '备注' });
    const parsedHours = hoursPicker.read();
    nameField.setError(nErr);
    noteField.setError(ntErr);
    if (nErr) return nameField.input.focus();
    if (ntErr) return noteField.input.focus();
    if (!parsedHours.ok) return hoursPicker.input.focus();

    state.busy = true;
    cancel.disabled = submit.disabled = true;
    submit.textContent = '正在签发…';
    try {
      const created = await state.req.submit({
        name: nameField.input.value.trim(),
        note: noteField.input.value.trim(),
        role: roleGroup.value(),
        hours: parsedHours.hours,
        activation: activationGroup.value(),
      });
      dialog.close();
      if (ui.fresh()) await state.req.done(created);
    } catch (err) {
      if (err.status === 401 || err.status === 403) {
        dialog.close();
        if (ui.fresh()) await ui.fail(err);
      } else {
        mapIssueError(err, { formErr, nameField, noteField, hoursPicker });
      }
    } finally {
      state.busy = false;
      cancel.disabled = submit.disabled = false;
      submit.textContent = '确认签发';
    }
  });
}

export function createIssuePassDialog(ui) {
  const dialog = el('dialog', null, 'confirmation pass-issue-dialog');
  const form = el('form', null, 'pass-form');
  form.noValidate = true;
  const heading = el('h2', '签发临时通行证');
  heading.id = 'pass-issue-heading';
  dialog.setAttribute('aria-labelledby', heading.id);

  const formErr = el('p', '', 'field-error');
  formErr.setAttribute('role', 'alert');
  const fields = buildIssueFormFields();
  const state = { req: null, busy: false, opener: null };
  const cancel = button('取消', () => { if (!state.busy) dialog.close(); }, 'secondary');
  const submit = el('button', '确认签发', 'primary');
  submit.type = 'submit';
  const actions = el('div', null, 'actions');
  actions.append(cancel, submit);
  form.append(
    heading, formErr, fields.nameField.node, fields.noteField.node,
    fields.roleGroup.node, fields.hoursWrap, fields.activationGroup.node, actions,
  );
  dialog.append(form);

  const resetForm = () => {
    fields.nameField.input.value = '';
    fields.noteField.input.value = '';
    fields.roleGroup.reset();
    fields.hoursPicker.reset(24);
    fields.activationGroup.reset();
    formErr.textContent = '';
    fields.nameField.setError('');
    fields.noteField.setError('');
  };
  bindIssueSubmit({ ui, dialog, form, formErr, fields, cancel, submit, state });
  dialog.addEventListener('click', event => { if (!state.busy && event.target === dialog) dialog.close(); });
  dialog.oncancel = event => { if (state.busy) event.preventDefault(); };
  dialog.addEventListener('close', () => {
    resetForm();
    restoreFocus(ui, state.opener, '[data-action="issue-pass"]');
  });
  return {
    dialog,
    open(options) {
      state.req = options;
      state.opener = options.opener ?? null;
      resetForm();
      dialog.showModal();
      fields.nameField.input.focus();
    },
  };
}

export function createDurationPassDialog(ui) {
  const dialog = el('dialog', null, 'confirmation pass-duration-dialog');
  const form = el('form', null, 'pass-form');
  form.noValidate = true;
  const heading = el('h2');
  heading.id = 'pass-duration-heading';
  const targetPill = el('p', '', 'user-reset-target');
  const desc = el('p', '', 'user-reset-desc');
  const formErr = el('p', '', 'field-error');
  formErr.setAttribute('role', 'alert');
  const hoursPicker = buildHoursPicker('pass-duration', 24);
  dialog.setAttribute('aria-labelledby', heading.id);

  const state = { req: null, busy: false, opener: null };
  const cancel = button('取消', () => { if (!state.busy) dialog.close(); }, 'secondary');
  const submit = el('button', '确认', 'primary');
  submit.type = 'submit';
  const actions = el('div', null, 'actions');
  actions.append(cancel, submit);
  form.append(heading, targetPill, desc, formErr, hoursPicker.node, actions);
  dialog.append(form);

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (state.busy || !state.req) return;
    formErr.textContent = '';
    const parsed = hoursPicker.read();
    if (!parsed.ok) return hoursPicker.input.focus();
    state.busy = true;
    cancel.disabled = submit.disabled = true;
    submit.textContent = state.req.busyText;
    try {
      const updated = await state.req.submit(parsed.hours);
      dialog.close();
      if (ui.fresh()) await state.req.done(updated);
    } catch (err) {
      if (err.status === 401 || err.status === 403) {
        dialog.close();
        if (ui.fresh()) await ui.fail(err);
      } else if (err.status === 409 && err.code === 'TEMPORARY_ACCESS_STALE') {
        dialog.close();
        if (ui.fresh()) await state.req.onStale?.(err);
      } else if (err.status === 422 && err.field === 'hours') {
        hoursPicker.setError(err.message);
        hoursPicker.input.focus();
      } else {
        formErr.textContent = err.message || '操作失败，请稍后重试。';
      }
    } finally {
      state.busy = false;
      cancel.disabled = submit.disabled = false;
      if (state.req) submit.textContent = state.req.confirmText;
    }
  });

  dialog.addEventListener('click', event => { if (!state.busy && event.target === dialog) dialog.close(); });
  dialog.oncancel = event => { if (state.busy) event.preventDefault(); };
  dialog.addEventListener('close', () => restoreFocus(ui, state.opener, state.req?.focusSelector));

  return {
    dialog,
    open(options) {
      state.req = options;
      state.opener = options.opener ?? null;
      heading.textContent = options.title;
      targetPill.textContent = options.targetText;
      desc.textContent = options.desc;
      submit.textContent = options.confirmText;
      formErr.textContent = '';
      hoursPicker.reset(options.defaultHours ?? 24);
      dialog.showModal();
      hoursPicker.input.focus();
    },
  };
}

export function createPassActionDialog(ui) {
  const dialog = el('dialog', null, 'confirmation pass-action-dialog');
  const heading = el('h2');
  heading.id = 'pass-action-heading';
  const details = el('div');
  details.id = 'pass-action-details';
  const errorEl = el('p', '', 'field-error');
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
    } catch (err) {
      if (err.status === 401 || err.status === 403) {
        dialog.close();
        if (ui.fresh()) await ui.fail(err);
      } else if (err.status === 409 && err.code === 'TEMPORARY_ACCESS_STALE') {
        dialog.close();
        if (ui.fresh()) await req.onStale?.(err);
      } else {
        errorEl.textContent = err.message || '操作失败，请稍后重试。';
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
  dialog.addEventListener('close', () => restoreFocus(ui, opener, req?.focusSelector));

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
