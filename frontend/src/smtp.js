import { api, button, element as el } from './ui.js';
import { confirmation } from './confirmation.js';
import { createModelFormHeader } from './model-header.js';
import { handleAdminLoadError, renderAdminLoading } from './users.js';

const HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu;
const LOCAL_RE = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/u;
const CTRL_RE = /[\r\n\0]/u;

const SMTP_FORM_HTML = `
  <div class="smtp-guide">
    <strong>邮箱授权码与密码说明</strong>
    <p>常见邮箱服务商或企业邮箱需先在邮箱网页端开启 SMTP 服务，并填写专用“授权码 / 应用专用密码”（非邮箱登录密码）。出于安全策略，后台不会回显已保存密码，每次启用或修改保存均需重新填写完整密码或授权码。</p>
  </div>
  <fieldset class="radio-choices smtp-security">
    <legend>安全连接方式</legend>
    <label class="radio-choice"><input type="radio" name="secure" value="tls">
      <span class="radio-choice-copy"><strong>隐式 TLS（SSL）</strong><small>连接时立即加密，常用端口 465</small></span></label>
    <label class="radio-choice"><input type="radio" name="secure" value="starttls">
      <span class="radio-choice-copy"><strong>STARTTLS 加密</strong><small>建立连接后强制升级 TLS，常用端口 587</small></span></label>
  </fieldset>
  <div class="smtp-grid">
    <label>SMTP 服务器地址<input id="smtp-host" name="host" type="text" placeholder="例如：smtp.example.com" aria-describedby="smtp-host-error">
      <p id="smtp-host-error" class="field-error" role="alert"></p></label>
    <label>端口<input id="smtp-port" name="port" type="number" min="1" max="65535" step="1" inputmode="numeric"
        placeholder="465 或 587" aria-describedby="smtp-port-error"><p id="smtp-port-error" class="field-error" role="alert"></p></label>
    <label>登录账号<input id="smtp-user" name="user" type="text" autocomplete="username" placeholder="通常为完整发信邮箱"
        aria-describedby="smtp-user-error"><p id="smtp-user-error" class="field-error" role="alert"></p></label>
    <label>发件人邮箱<input id="smtp-from" name="from" type="email" autocomplete="email" placeholder="例如：noreply@example.com"
        aria-describedby="smtp-from-error"><p id="smtp-from-error" class="field-error" role="alert"></p></label>
    <label class="smtp-field-full">发信密码 / 授权码
      <input id="smtp-password" name="password" type="password" autocomplete="new-password"
        aria-describedby="smtp-password-hint smtp-password-error">
      <small id="smtp-password-hint"></small><p id="smtp-password-error" class="field-error" role="alert"></p></label>
  </div>`;

const validText = (v, max = 1024) => typeof v === 'string' && v.length > 0 && v.length <= max && !CTRL_RE.test(v);

function validEmail(raw) {
  const email = raw.trim();
  if (!validText(email, 254) || !/^[\x21-\x7e]+$/u.test(email)) return false;
  const [local, domain, ...extra] = email.toLowerCase().split('@');
  return Boolean(domain && !extra.length && local.length <= 64 && LOCAL_RE.test(local) && HOST_RE.test(domain));
}

function setFieldError(form, input, msg) {
  form.querySelector('#' + input.id + '-error').textContent = msg;
  if (msg) input.setAttribute('aria-invalid', 'true');
  else input.removeAttribute('aria-invalid');
}

function validateSmtp(form, inputs, secure) {
  const host = inputs.host.value.trim();
  const port = /^\d+$/u.test(inputs.port.value.trim()) ? Number(inputs.port.value.trim()) : NaN;
  const user = inputs.user.value.trim();
  const from = inputs.from.value.trim();
  const password = inputs.password.value;
  const checks = [
    [inputs.host, !validText(host, 253) || !HOST_RE.test(host), '请输入有效的 SMTP 服务器域名，例如 smtp.example.com'],
    [inputs.port, !Number.isInteger(port) || port < 1 || port > 65535, '请输入 1–65535 之间的整数端口'],
    [inputs.user, !validText(user), '请输入发信邮箱登录账号'],
    [inputs.from, !validEmail(from), '请输入有效的发件人邮箱地址'],
    [inputs.password, !validText(password), '请输入发信密码或邮箱授权码'],
  ];
  let firstInvalid = null;
  for (const [input, bad, msg] of checks) {
    setFieldError(form, input, bad ? msg : '');
    if (bad && !firstInvalid) firstInvalid = input;
  }
  if (firstInvalid) {
    firstInvalid.focus();
    return null;
  }
  return { enabled: true, host, port, secure, user, password, from };
}

function attachSubmit({
  form, inputs, radios, enabled, setFeedback, ui, header, submitBtn, secondaryBtn, onSaved,
}) {
  let busy = false;
  let saveSeq = 0;
  form.onsubmit = async event => {
    event.preventDefault();
    if (busy || header.isDialogOpen() || !ui.fresh()) return;
    setFeedback('', '');
    const payload = validateSmtp(form, inputs, radios.find(r => r.checked)?.value !== 'starttls');
    if (!payload) return;
    busy = true;
    const seq = ++saveSeq;
    const idleLabel = enabled ? '保存修改' : '保存并启用';
    submitBtn.disabled = secondaryBtn.disabled = true;
    header.setSaving(true);
    submitBtn.textContent = '正在保存…';
    setFeedback('busy', '正在保存发信设置…');
    try {
      const updated = await api('smtp/save', payload);
      inputs.password.value = '';
      if (ui.fresh() && seq === saveSeq) onSaved(updated);
    } catch (error) {
      if (!ui.fresh() || seq !== saveSeq) return;
      if (error.status === 401) {
        inputs.password.value = '';
        return ui.fail(error);
      }
      if (error.status === 403) {
        await ui.fail(error);
        if (!ui.fresh() || seq !== saveSeq) return;
      }
      setFeedback('error', error.message);
    } finally {
      busy = false;
      if (ui.fresh() && seq === saveSeq) {
        submitBtn.disabled = secondaryBtn.disabled = false;
        header.setSaving(false);
        submitBtn.textContent = idleLabel;
      }
    }
  };
}

function createStatusTag(enabled) {
  return el('span', enabled ? '已启用' : '未启用', enabled ? 'tag active smtp-status-tag' : 'tag smtp-status-tag');
}

function createFeedbackNode(initialFeedback) {
  const feedback = el('p', initialFeedback.text || '', 'smtp-feedback model-feedback');
  feedback.setAttribute('role', 'status');
  feedback.setAttribute('aria-live', 'polite');
  if (initialFeedback.tone) feedback.dataset.tone = initialFeedback.tone;
  return feedback;
}

function buildSmtpForm({ saved, initialFeedback, setNoticeState, ui, onSaved, onCancel, onDisable }) {
  const enabled = Boolean(saved.enabled);
  const form = el('form', null, 'panel model smtp-panel smtp-form');
  form.noValidate = true;

  const feedback = createFeedbackNode(initialFeedback);
  const statusTag = createStatusTag(enabled);
  const body = el('div', null, 'model-section smtp-body');
  const desc = el(
    'p',
    '配置用于发送六位注册验证码的 SMTP 邮箱。启用后，新用户可在注册页通过人机验证获取验证码。',
    'smtp-desc',
  );
  body.innerHTML = SMTP_FORM_HTML;
  body.prepend(desc);

  const q = sel => body.querySelector(sel);
  const inputs = {
    host: q('#smtp-host'),
    port: q('#smtp-port'),
    user: q('#smtp-user'),
    from: q('#smtp-from'),
    password: q('#smtp-password'),
  };
  const header = createModelFormHeader(form, '注册验证码发信设置', feedback, {
    ui,
    submitLabel: enabled ? '保存修改' : '保存并启用',
    statusNode: statusTag,
    discardTitle: '发信设置',
    headClass: 'smtp-head',
    actionsClass: 'smtp-head-meta',
    onBeforeDiscard: () => { inputs.password.value = ''; },
  });
  const setFeedback = (tone, text) => {
    setNoticeState(tone, text);
    feedback.dataset.tone = tone;
    feedback.textContent = text;
    header.syncMetrics();
  };

  const initialSecure = enabled ? Boolean(saved.secure) : true;
  inputs.host.value = saved.host || '';
  inputs.port.value = saved.port ? String(saved.port) : (initialSecure ? '465' : '587');
  inputs.user.value = saved.user || '';
  inputs.from.value = saved.from || '';
  inputs.password.value = '';
  inputs.password.placeholder = enabled ? '重新输入完整授权码或密码以保存修改' : '请输入邮箱授权码或应用专用密码';
  q('#smtp-password-hint').textContent = enabled
    ? '后台已加密保存当前密码，不会回显；保存修改时必须输入完整密码或授权码，保存后自动清空。'
    : '支持粘贴，不会在浏览器中缓存，保存后立即清空。';
  const radios = [...body.querySelectorAll('input[name="secure"]')];
  for (const radio of radios) {
    radio.checked = (radio.value === 'tls') === initialSecure;
    radio.addEventListener('change', () => {
      const cur = inputs.port.value.trim();
      if (radio.checked && (!cur || cur === '465' || cur === '587')) {
        inputs.port.value = radio.value === 'tls' ? '465' : '587';
      }
    });
  }
  for (const input of Object.values(inputs)) {
    input.addEventListener('input', () => setFieldError(form, input, ''));
  }
  const onEdit = () => {
    if (feedback.dataset.tone === 'success') setFeedback('', '');
    header.setDirty(true);
  };
  form.addEventListener('input', onEdit);
  form.addEventListener('change', onEdit);

  const actions = el('footer', null, 'actions form-actions smtp-actions');
  const secondaryBtn = enabled
    ? button('停用发信', () => onDisable(inputs.password, setFeedback), 'quiet destructive')
    : button('取消', () => { inputs.password.value = ''; onCancel(); }, 'quiet');
  actions.append(secondaryBtn);
  form.append(header.formHead, feedback, body, actions);

  attachSubmit({
    form, inputs, radios, enabled, setFeedback, ui, header, submitBtn: header.save, secondaryBtn, onSaved,
  });
  return { header, focusFirst: () => inputs.host.focus() };
}

function openDisableDialog(disablePrompt, passwordInput, ui, setFeedback, onDisabled) {
  let result = null;
  disablePrompt.open({
    title: '停用注册验证码发信？',
    paragraphs: [
      '停用后将清除已保存的发信配置，新用户将暂时无法获取六位注册验证码。',
      '之后可随时重新填写 SMTP 信息恢复发信。',
    ],
    async submit() {
      ui.setRefreshBusy?.(true);
      try {
        result = await api('smtp/save', { enabled: false });
        passwordInput.value = '';
      } catch (error) {
        if (error.status === 403 && ui.fresh()) {
          disablePrompt.dialog.close();
          await ui.fail(error);
          if (ui.fresh()) setFeedback('error', error.message);
          return;
        }
        throw error;
      } finally {
        if (ui.fresh()) ui.setRefreshBusy?.(false);
      }
    },
    done() {
      if (result && ui.fresh()) onDisabled(result);
    },
  });
}

export async function smtp(ui) {
  ui.setRefreshHidden?.(true);
  ui.view.replaceChildren(renderAdminLoading('注册验证码发信设置', '正在加载发信设置…'));
  let saved;
  try {
    saved = await api('smtp');
  } catch (error) {
    return handleAdminLoadError(ui, error, { heading: '无法加载发信设置', forbiddenHeading: '无权管理发信设置' });
  }
  if (!ui.fresh()) return;

  let editing = Boolean(saved?.enabled);
  let activeHeader = null;
  let noticeState = { tone: '', text: '' };
  const setNoticeState = (tone, text) => { noticeState = { tone, text }; };
  const disablePrompt = confirmation(ui, 'smtp-disable', '确认停用', '正在停用…');

  function render(focusForm = false) {
    activeHeader?.destroy();
    activeHeader = null;
    ui.setRefreshHandler?.(null);
    ui.setRefreshBusy?.(false);

    const enabled = Boolean(saved?.enabled);
    if (!enabled && !editing) {
      const panel = el('section', null, 'panel model smtp-panel');
      const feedback = createFeedbackNode(noticeState);
      const header = createModelFormHeader(panel, '注册验证码发信设置', feedback, {
        ui,
        submitLabel: '',
        statusNode: createStatusTag(false),
        headClass: 'smtp-head',
        actionsClass: 'smtp-head-meta',
      });
      const body = el('div', null, 'smtp-body');
      const desc = el(
        'p',
        '配置用于发送六位注册验证码的 SMTP 邮箱。启用后，新用户可在注册页通过人机验证获取验证码。',
        'smtp-desc',
      );
      const empty = el('div', null, 'empty-state');
      empty.append(
        el('h3', '当前未启用注册发信'),
        el('p', '未配置发信邮箱时，新用户暂时无法获取六位注册验证码。准备支持 SMTP 的邮箱与专用授权码后即可启用。'),
        button('配置发信邮箱', () => {
          editing = true;
          setNoticeState('', '');
          render(true);
        }, 'primary'),
      );
      body.append(desc, empty);
      panel.append(header.formHead, feedback, body);
      activeHeader = header;
      header.mount(ui.view, [disablePrompt.dialog]);
      return;
    }

    const built = buildSmtpForm({
      saved,
      initialFeedback: noticeState,
      setNoticeState,
      ui,
      onSaved(updated) {
        saved = updated;
        editing = Boolean(updated?.enabled);
        setNoticeState('success', '发信设置已保存并生效，发信密码输入已清空。');
        render(false);
      },
      onCancel() {
        editing = false;
        setNoticeState('', '');
        render(false);
      },
      onDisable: (pwd, setFeedback) => openDisableDialog(disablePrompt, pwd, ui, setFeedback, result => {
        saved = result;
        editing = false;
        setNoticeState('success', '已停用注册验证码发信。');
        render(false);
      }),
    });
    activeHeader = built.header;
    built.header.mount(ui.view, [disablePrompt.dialog]);
    if (focusForm) built.focusFirst();
  }

  render(false);
}
