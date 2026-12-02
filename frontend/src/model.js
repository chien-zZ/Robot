import { api, button, element as el } from './ui.js';
import { enhanceSelect } from './select.js';

function promptField(field, current) {
  const prompt = field('系统提示词（选填）', el('textarea'));
  prompt.value = current.systemPrompt ?? '';
  prompt.rows = 5;
  prompt.maxLength = 2000;
  prompt.placeholder = '例如：你是客服助手，语气简洁友善。涉及退款或转账时，请引导用户联系人工客服。';
  const hint = el('small', '最多 2000 字。留空使用默认回复规则。');
  hint.id = 'system-prompt-hint';
  prompt.setAttribute('aria-describedby', hint.id);
  prompt.parentElement.append(hint);
  return prompt;
}

export async function model(ui) {
  let current = await api('model');
  if (!ui.fresh()) return;
  const form = el('form', null, 'panel model');
  form.append(el('h2', 'QQ 和微信共用的回复方式'));
  function field(label, input) {
    const wrapper = el('label', label);
    wrapper.append(input);
    form.append(wrapper);
    return input;
  }
  function input(type, value) {
    const node = el('input');
    node.type = type;
    node.value = value || '';
    return node;
  }
  const mode = field('回复模式', el('select'));
  for (const [value, label] of [['fixed', '固定回复'], ['model', '大模型回复'], ['knowledge', '知识库问答']]) {
    const option = el('option', label);
    option.value = value;
    mode.append(option);
  }
  mode.value = current.mode;
  enhanceSelect(mode);
  const text = field('固定回复文字', el('textarea'));
  text.value = current.text;
  text.maxLength = 1500;
  const base = field('Base URL', input('url', current.base));
  base.placeholder = 'https://example.com/v1';
  const name = field('模型名称', input('text', current.model));
  const key = field('API Key', input('password'));
  key.autocomplete = 'new-password';
  key.placeholder = current.hasKey ? '已配置 · 留空沿用当前密钥' : '按模型服务要求填写';
  const prompt = promptField(field, current);
  const feedback = el('p');
  feedback.setAttribute('role', 'status');
  const actions = el('footer', null, 'actions form-actions');
  const save = el('button', '保存设置', 'primary');
  save.type = 'submit';
  const test = button('测试连接', () => submit(false));
  function showMode() {
    const fixed = mode.value === 'fixed';
    for (const f of [base, name, key]) { f.parentElement.hidden = fixed; f.disabled = fixed; }
    prompt.parentElement.hidden = fixed || !Object.hasOwn(current, 'systemPrompt');
    prompt.disabled = prompt.parentElement.hidden;
    text.parentElement.hidden = !fixed;
    test.hidden = fixed;
  }
  async function submit(persist) {
    save.disabled = test.disabled = true;
    feedback.dataset.tone = 'busy';
    feedback.textContent = mode.value !== 'fixed' ? '正在验证模型连接…' : '正在保存…';
    try {
      const result = await api('model/' + (persist ? 'save' : 'test'), {
        revision: current.revision, mode: mode.value, text: text.value, base: base.value, model: name.value, apiKey: key.value,
        ...(!prompt.disabled && { systemPrompt: prompt.value }),
      });
      if (persist) {
        current = result;
        key.value = '';
        key.placeholder = result.hasKey ? '已配置 · 留空沿用当前密钥' : '按模型服务要求填写';
      }
      feedback.dataset.tone = 'success';
      feedback.textContent = persist ? '设置已保存，下一条符合条件的消息将使用新配置。' : '连接成功，模型已返回测试回复。';
    } catch (error) {
      feedback.dataset.tone = 'error';
      feedback.textContent = error.message;
      if (error.status === 401) ui.fail(error);
    }
    finally { save.disabled = test.disabled = false; }
  }
  mode.onchange = showMode;
  form.onsubmit = event => { event.preventDefault(); submit(true); };
  actions.append(test, save);
  form.append(actions, feedback);
  ui.view.append(form);
  showMode();
}
