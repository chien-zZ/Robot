import { button, element as el } from './ui.js';
import { enhanceSelect } from './select.js';
import { fetchSessionPolicy, saveSessionPolicy } from './admin-users-api.js';

function buildPolicySelect(options, selectedHours, disabled, onChange) {
  const select = el('select');
  select.name = 'hours';
  select.id = 'admin-session-policy-hours';
  select.setAttribute('aria-label', '网页登录有效期');
  for (const opt of options) {
    const node = el('option', opt.label);
    node.value = String(opt.hours);
    select.append(node);
  }
  select.value = String(selectedHours);
  select.disabled = disabled;
  select.addEventListener('change', () => onChange(Number(select.value)));
  return { select, box: enhanceSelect(select) };
}

function renderPolicyBody(body, state, { onRetry, onSelect, onSubmit }) {
  if (state.status === 'loading') {
    body.setAttribute('aria-busy', 'true');
    const msg = el('p', '正在加载登录有效期设置…', 'session-policy-status');
    msg.setAttribute('role', 'status');
    body.replaceChildren(msg);
    return;
  }
  body.removeAttribute('aria-busy');
  if (state.status === 'error' || state.status === 'forbidden') {
    const box = el('div', null, `session-policy-state is-${state.status}`);
    const alert = el('p', state.error, 'admin-state-error');
    alert.setAttribute('role', 'alert');
    box.append(alert);
    if (state.status === 'error') {
      const retry = button('重试', onRetry, 'secondary');
      retry.dataset.action = 'retry-session-policy';
      box.append(retry);
    }
    body.replaceChildren(box);
    return;
  }
  const form = el('form', null, 'session-policy-form');
  form.noValidate = true;
  const controls = el('div', null, 'session-policy-controls');
  const { select, box } = buildPolicySelect(state.options, state.selectedHours, state.saving, onSelect);
  if (state.invalid) box.querySelector('.select-trigger')?.setAttribute('aria-invalid', 'true');
  const dirty = state.selectedHours !== state.hours;
  const saveBtn = el('button', state.saving ? '正在保存…' : '保存设置', dirty ? 'primary' : 'secondary');
  saveBtn.type = 'submit';
  saveBtn.dataset.action = 'save-session-policy';
  saveBtn.disabled = state.saving || !dirty;
  controls.append(box, saveBtn);
  form.append(controls);
  if (state.feedback.text) {
    const fb = el('p', state.feedback.text, 'session-policy-feedback');
    fb.dataset.tone = state.feedback.tone;
    fb.setAttribute('role', state.feedback.tone === 'error' ? 'alert' : 'status');
    form.append(fb);
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    onSubmit(select);
  });
  body.replaceChildren(form);
}

async function submitSessionPolicy(ui, state, body, render) {
  if (state.saving || state.status !== 'ready' || state.selectedHours === state.hours) return;
  state.saving = true;
  state.invalid = false;
  state.feedback = { tone: '', text: '' };
  render();
  try {
    const saved = await saveSessionPolicy(state.selectedHours);
    if (!ui.fresh()) return;
    state.hours = saved.hours;
    state.selectedHours = saved.hours;
    state.options = saved.options;
    const chosen = saved.options.find(opt => opt.hours === saved.hours);
    const label = chosen ? chosen.label : `${saved.hours} 小时`;
    state.feedback = { tone: 'success', text: `已更新为 ${label}，将应用于后续新登录。` };
  } catch (error) {
    if (!ui.fresh()) return;
    if (error.status === 401) return ui.fail(error);
    if (error.status === 403) {
      await ui.fail(error);
      if (!ui.fresh()) return;
    }
    state.invalid = error.status === 422;
    state.feedback = { tone: 'error', text: error.message || '保存网页登录有效期失败，请稍后重试。' };
  } finally {
    state.saving = false;
    if (ui.fresh()) {
      render();
      if (state.invalid) body.querySelector('.select-trigger')?.focus();
    }
  }
}

async function loadSessionPolicy(ui, state, request, render, { preserveDraft = false } = {}) {
  if (state.saving) return;
  if (preserveDraft && state.status === 'ready' && state.selectedHours !== state.hours) return;
  request.ctrl?.abort();
  const mySeq = ++request.seq;
  const reqCtrl = new AbortController();
  request.ctrl = reqCtrl;
  state.status = 'loading';
  state.error = '';
  state.invalid = false;
  if (!preserveDraft) state.feedback = { tone: '', text: '' };
  render();
  try {
    const policy = await fetchSessionPolicy(reqCtrl.signal);
    if (reqCtrl.signal.aborted || !ui.fresh() || mySeq !== request.seq) return;
    request.ctrl = null;
    state.status = 'ready';
    state.hours = policy.hours;
    state.selectedHours = policy.hours;
    state.options = policy.options;
    render();
  } catch (error) {
    if (reqCtrl.signal.aborted || !ui.fresh() || mySeq !== request.seq) return;
    request.ctrl = null;
    if (error.status === 401) return ui.fail(error);
    if (error.status === 403) {
      await ui.fail(error);
      if (!ui.fresh() || mySeq !== request.seq) return;
      state.status = 'forbidden';
      state.error = error.message || '当前会话无权查看网页登录有效期。';
      return render();
    }
    state.status = 'error';
    state.error = error.message || '无法加载网页登录有效期，请稍后重试。';
    render();
  }
}

export function createSessionPolicySection(ui) {
  const panel = el('section', null, 'panel accounts-policy-panel');
  const layout = el('div', null, 'session-policy-layout');
  const copy = el('div', null, 'session-policy-copy');
  const heading = el('h2', '网页登录有效期');
  heading.id = 'session-policy-title';
  copy.append(
    heading,
    el('small', '正式账号新登录的默认有效时长，修改仅对后续新登录生效，不影响已登录会话与临时通行证。'),
  );
  const body = el('div', null, 'session-policy-body');
  layout.append(copy, body);
  panel.append(layout);
  panel.setAttribute('aria-labelledby', heading.id);

  const state = {
    status: 'loading', hours: null, selectedHours: null, options: [],
    error: '', saving: false, invalid: false, feedback: { tone: '', text: '' },
  };
  const request = { seq: 0, ctrl: null };
  const load = opts => loadSessionPolicy(ui, state, request, render, opts);
  const onSelect = hours => {
    state.selectedHours = hours;
    state.invalid = false;
    state.feedback = { tone: '', text: '' };
    render();
  };
  const onSubmit = () => submitSessionPolicy(ui, state, body, render);
  const render = () => renderPolicyBody(body, state, { onRetry: () => load(), onSelect, onSubmit });

  return { panel, load };
}
