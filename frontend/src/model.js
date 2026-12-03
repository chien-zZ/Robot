import { api, button, element as el } from './ui.js';
import { enhanceSelect } from './select.js';

const MAX_POOL = 10;
let draftSequence = 0;

function nextId() {
  return `cand_${Date.now().toString(36)}_${(++draftSequence).toString(36)}`;
}

function initialCandidates(current) {
  if (Array.isArray(current.pool)) {
    return current.pool.map(item => ({
      id: item.id || nextId(),
      label: item.label || item.model || '',
      base: item.base || '',
      model: item.model || '',
      apiKey: '',
      hasKey: Boolean(item.hasKey),
      protocol: item.protocol === 'responses' ? 'responses' : 'chat',
      webSearch: item.protocol === 'responses' && Boolean(item.webSearch),
      enabled: item.enabled !== false,
      ttftTimeoutMs: item.ttftTimeoutMs ? String(item.ttftTimeoutMs) : '',
      testing: false,
      statusText: '',
      statusTone: '',
    }));
  }
  if (current.base || current.model) {
    const protocol = current.protocol === 'responses' ? 'responses' : 'chat';
    return [{
      id: 'primary',
      label: '主模型',
      base: current.base || '',
      model: current.model || '',
      apiKey: '',
      hasKey: Boolean(current.hasKey),
      protocol,
      webSearch: protocol === 'responses' && Boolean(current.webSearch),
      enabled: true,
      ttftTimeoutMs: '',
      testing: false,
      statusText: '',
      statusTone: '',
    }];
  }
  return [];
}

function blankCandidate(index) {
  return {
    id: nextId(),
    label: index === 0 ? '主模型' : `备选模型 ${index}`,
    base: '',
    model: '',
    apiKey: '',
    hasKey: false,
    protocol: 'chat',
    webSearch: false,
    enabled: true,
    ttftTimeoutMs: '',
    testing: false,
    statusText: '',
    statusTone: '',
  };
}

function makeInput(type, value, placeholder = '') {
  const node = el('input');
  node.type = type;
  node.value = value ?? '';
  if (placeholder) node.placeholder = placeholder;
  return node;
}

function makeSwitch(labelText, checked, onChange, ariaLabel) {
  const wrap = el('label', null, 'switch');
  const box = el('input');
  box.type = 'checkbox';
  box.setAttribute('role', 'switch');
  box.checked = Boolean(checked);
  if (ariaLabel) box.setAttribute('aria-label', ariaLabel);
  box.onchange = () => onChange(box.checked, box);
  wrap.append(box, el('span', labelText));
  return { wrap, box };
}

function serializeCandidate(item) {
  const timeout = item.ttftTimeoutMs.trim();
  const parsed = Number(timeout);
  return {
    id: item.id,
    label: item.label.trim(),
    base: item.base.trim(),
    model: item.model.trim(),
    apiKey: item.apiKey,
    protocol: item.protocol,
    webSearch: item.protocol === 'responses' && item.webSearch,
    enabled: item.enabled,
    ...(timeout ? { ttftTimeoutMs: Number.isFinite(parsed) ? parsed : timeout } : {}),
  };
}

function promptField(container, current) {
  const wrapper = el('label', '系统提示词（选填）');
  const prompt = el('textarea');
  prompt.value = current.systemPrompt ?? '';
  prompt.rows = 4;
  prompt.maxLength = 2000;
  prompt.placeholder = '例如：你是客服助手，语气简洁友善。涉及退款或转账时，请引导用户联系人工客服。';
  const hint = el('small', '最多 2000 字。留空使用默认回复规则。');
  hint.id = 'system-prompt-hint';
  prompt.setAttribute('aria-describedby', hint.id);
  wrapper.append(prompt, hint);
  container.append(wrapper);
  return prompt;
}

function renderCardHeader(item, index, total, primaryId, handlers) {
  const head = el('div', null, 'pool-card-head');
  const titleWrap = el('div', null, 'pool-card-title');
  const isPrimary = item.id === primaryId;
  const rank = el('span', isPrimary ? `#${index + 1} 主用` : `#${index + 1}`, 'pool-rank');
  if (isPrimary) rank.dataset.primary = 'true';
  const nameText = el('span', item.label.trim() || item.model.trim() || `候选 ${index + 1}`, 'pool-card-name');
  titleWrap.append(rank, nameText);

  const controls = el('div', null, 'pool-card-controls');
  const enabledSwitch = makeSwitch('启用', item.enabled, checked => {
    item.enabled = checked;
    handlers.render();
  }, `启用候选 ${index + 1}`);
  const upBtn = button('上移', () => handlers.move(index, -1), 'quiet');
  upBtn.setAttribute('aria-label', `上移候选 ${index + 1}`);
  upBtn.disabled = index === 0;
  const downBtn = button('下移', () => handlers.move(index, 1), 'quiet');
  downBtn.setAttribute('aria-label', `下移候选 ${index + 1}`);
  downBtn.disabled = index === total - 1;
  const testBtn = button(item.testing ? '测试中…' : '测试连接', () => handlers.test(item), 'secondary');
  testBtn.dataset.action = 'test';
  testBtn.disabled = item.testing;
  const delBtn = button('删除', () => handlers.remove(index), 'quiet destructive');
  delBtn.setAttribute('aria-label', `删除候选 ${index + 1}`);
  controls.append(enabledSwitch.wrap, upBtn, downBtn, testBtn, delBtn);
  head.append(titleWrap, controls);
  return { head, nameText };
}

function renderCardBody(item, index, nameText) {
  const grid = el('div', null, 'pool-grid');
  const addField = (labelText, inputNode, wide = false) => {
    const wrap = el('label', labelText, wide ? 'pool-field-wide' : '');
    wrap.append(inputNode);
    grid.append(wrap);
    return inputNode;
  };
  const labelInput = addField('备注名称', makeInput('text', item.label, '例如 主用 OpenAI / DeepSeek 备选'));
  labelInput.maxLength = 60;
  labelInput.oninput = () => {
    item.label = labelInput.value;
    nameText.textContent = item.label.trim() || item.model.trim() || `候选 ${index + 1}`;
  };
  const protoSelect = el('select');
  protoSelect.setAttribute('aria-label', `候选 ${index + 1} 接口协议`);
  for (const [val, text] of [['chat', 'Chat Completions'], ['responses', 'Responses API']]) {
    const opt = el('option', text);
    opt.value = val;
    protoSelect.append(opt);
  }
  protoSelect.value = item.protocol;
  addField('接口协议', protoSelect);
  enhanceSelect(protoSelect);
  const baseInput = addField('Base URL', makeInput('url', item.base, 'https://api.example.com/v1'), true);
  baseInput.oninput = () => { item.base = baseInput.value; };
  const modelInput = addField('模型名称', makeInput('text', item.model, '例如 gpt-4.1 / deepseek-chat'));
  modelInput.maxLength = 160;
  modelInput.oninput = () => {
    item.model = modelInput.value;
    if (!item.label.trim()) nameText.textContent = item.model.trim() || `候选 ${index + 1}`;
  };
  const keyInput = addField('API Key', makeInput('password', item.apiKey,
    item.hasKey ? '已配置 · 留空沿用当前密钥' : '按模型服务要求填写'));
  keyInput.autocomplete = 'new-password';
  keyInput.oninput = () => { item.apiKey = keyInput.value; };
  const ttftInput = addField('首字超时（毫秒，选填）', makeInput('number', item.ttftTimeoutMs, '默认 15000'));
  ttftInput.min = '3000';
  ttftInput.max = '120000';
  ttftInput.step = '1';
  ttftInput.oninput = () => { item.ttftTimeoutMs = ttftInput.value; };
  return { grid, protoSelect };
}

function renderCandidateCard(item, index, total, primaryId, handlers) {
  const card = el('article', null, 'pool-card');
  card.dataset.id = item.id;
  card.dataset.enabled = String(item.enabled);
  const { head, nameText } = renderCardHeader(item, index, total, primaryId, handlers);
  const { grid, protoSelect } = renderCardBody(item, index, nameText);

  const capability = el('div', null, 'pool-capability');
  const searchSwitch = makeSwitch('支持内置联网搜索（web_search）', item.webSearch, checked => {
    item.webSearch = checked;
  }, `候选 ${index + 1} 内置联网搜索`);
  const searchHint = el('small');
  const syncProtocol = () => {
    const isResponses = item.protocol === 'responses';
    if (!isResponses) {
      item.webSearch = false;
      searchSwitch.box.checked = false;
    }
    searchSwitch.box.disabled = !isResponses;
    searchHint.textContent = isResponses
      ? '开启后将通过 Responses API 调用上游 web_search；本地工具在两种协议下均可用。'
      : '仅 Responses API 支持内置联网搜索；取时、读网页、计算和提醒工具仍可用。';
  };
  protoSelect.onchange = () => {
    item.protocol = protoSelect.value;
    syncProtocol();
  };
  syncProtocol();
  capability.append(searchSwitch.wrap, searchHint);

  const statusLine = el('p', item.statusText, 'pool-card-status');
  statusLine.setAttribute('role', 'status');
  if (item.statusTone) statusLine.dataset.tone = item.statusTone;

  card.append(head, grid, capability, statusLine);
  return card;
}

function syncCardStatus(poolList, item) {
  const card = [...poolList.querySelectorAll('.pool-card')].find(node => node.dataset.id === item.id);
  if (!card) return;
  const testBtn = card.querySelector('button[data-action=test]');
  if (testBtn) {
    testBtn.disabled = item.testing;
    testBtn.textContent = item.testing ? '测试中…' : '测试连接';
  }
  const statusLine = card.querySelector('.pool-card-status');
  if (statusLine) {
    statusLine.textContent = item.statusText;
    if (item.statusTone) statusLine.dataset.tone = item.statusTone;
    else delete statusLine.dataset.tone;
  }
}

function buildGeneralSection(current) {
  const general = el('section', null, 'model-section');
  const modeWrap = el('label', '回复模式');
  const mode = el('select');
  for (const [value, label] of [['fixed', '固定回复'], ['model', '大模型回复'], ['knowledge', '知识库问答']]) {
    const option = el('option', label);
    option.value = value;
    mode.append(option);
  }
  mode.value = current.mode;
  modeWrap.append(mode);
  general.append(modeWrap);
  enhanceSelect(mode);

  const textWrap = el('label', '固定回复文字');
  const text = el('textarea');
  text.value = current.text;
  text.maxLength = 1500;
  textWrap.append(text);
  general.append(textWrap);

  const prompt = promptField(general, current);
  return { general, mode, text, textWrap, prompt };
}

function buildPoolSection(onAdd) {
  const poolSection = el('section', null, 'model-section');
  const poolHead = el('div', null, 'model-section-head');
  const poolCopy = el('div', null, 'model-section-copy');
  poolCopy.append(
    el('h3', '候选模型池'),
    el('p', '按列表顺序优先调用；仅在回合起手连不上时自动切换至下一个已启用候选。保存仅校验格式与密钥，不探测连通性。'),
  );
  const addBtn = button('添加候选模型', onAdd, 'secondary');
  poolHead.append(poolCopy, addBtn);
  const poolList = el('div', null, 'model-pool-list');
  poolSection.append(poolHead, poolList);
  return { poolSection, addBtn, poolList };
}

function createPoolActions(state, poolList, ui, renderPool) {
  return {
    render: renderPool,
    move(index, delta) {
      const target = index + delta;
      if (target < 0 || target >= state.candidates.length) return;
      const list = state.candidates;
      [list[index], list[target]] = [list[target], list[index]];
      renderPool();
    },
    remove(index) {
      state.candidates.splice(index, 1);
      renderPool();
    },
    async test(item) {
      if (item.testing) return;
      item.testing = true;
      item.statusTone = 'busy';
      item.statusText = '正在测试该候选模型的连接…';
      syncCardStatus(poolList, item);
      try {
        const result = await api('model/test', {
          revision: state.current.revision,
          candidate: serializeCandidate(item),
          ...(!state.prompt.disabled && { systemPrompt: state.prompt.value }),
        });
        if (!ui.fresh() || !state.candidates.includes(item)) return;
        item.statusTone = 'success';
        item.statusText = result.latencyMs != null
          ? `连接成功（${result.latencyMs} ms），模型已返回测试回复。`
          : '连接成功，模型已返回测试回复。';
      } catch (error) {
        if (!ui.fresh() || !state.candidates.includes(item)) return;
        item.statusTone = 'error';
        item.statusText = error.message;
        if (error.status === 401) ui.fail(error);
      } finally {
        item.testing = false;
        if (ui.fresh() && state.candidates.includes(item)) syncCardStatus(poolList, item);
      }
    },
  };
}

function renderPoolList(poolList, addBtn, state, handlers) {
  addBtn.disabled = state.candidates.length >= MAX_POOL;
  poolList.replaceChildren();
  if (!state.candidates.length) {
    const empty = el('div', null, 'empty-state pool-empty');
    empty.append(
      el('h3', '还没有配置候选模型'),
      el('p', '添加至少一个 OpenAI 兼容模型即可启用自动回复；添加多个可按顺序故障切换。'),
      button('添加第一个候选模型', () => {
        state.candidates.push(blankCandidate(0));
        handlers.render();
      }, 'secondary'),
    );
    poolList.append(empty);
    return;
  }
  const primaryId = state.candidates.find(item => item.enabled)?.id;
  state.candidates.forEach((item, index) => {
    poolList.append(renderCandidateCard(item, index, state.candidates.length, primaryId, handlers));
  });
}

async function submitPoolSave({ state, mode, text, prompt, save, feedback, ui, renderPool }) {
  save.disabled = true;
  feedback.dataset.tone = 'busy';
  feedback.textContent = '正在保存设置…';
  try {
    const result = await api('model/save', {
      revision: state.current.revision,
      mode: mode.value,
      text: text.value,
      ...(!prompt.disabled && { systemPrompt: prompt.value }),
      ...(mode.value !== 'fixed' && { pool: state.candidates.map(serializeCandidate) }),
    });
    if (!ui.fresh()) return;
    state.current = result;
    state.candidates = initialCandidates(result);
    renderPool();
    feedback.dataset.tone = 'success';
    feedback.textContent = '设置已保存，下一条符合条件的消息将使用新配置（已清空旧冷却状态）。';
  } catch (error) {
    if (!ui.fresh()) return;
    feedback.dataset.tone = 'error';
    feedback.textContent = error.message;
    if (error.status === 401) ui.fail(error);
  } finally {
    if (ui.fresh()) save.disabled = false;
  }
}

export async function model(ui) {
  const initial = await api('model');
  if (!ui.fresh()) return;
  const form = el('form', null, 'panel model');
  form.noValidate = true;
  form.append(el('h2', 'QQ、微信和网页共用的回复方式'));

  const { general, mode, text, textWrap, prompt } = buildGeneralSection(initial);
  const state = { current: initial, candidates: initialCandidates(initial), prompt };
  const { poolSection, addBtn, poolList } = buildPoolSection(() => {
    if (state.candidates.length >= MAX_POOL) return;
    state.candidates.push(blankCandidate(state.candidates.length));
    renderPool();
  });

  const feedback = el('p');
  feedback.setAttribute('role', 'status');
  const actions = el('footer', null, 'actions form-actions');
  const save = el('button', '保存设置', 'primary');
  save.type = 'submit';
  actions.append(save);

  const handlers = createPoolActions(state, poolList, ui, renderPool);
  function renderPool() { renderPoolList(poolList, addBtn, state, handlers); }

  function showMode() {
    const fixed = mode.value === 'fixed';
    poolSection.hidden = fixed;
    prompt.parentElement.hidden = fixed || !Object.hasOwn(state.current, 'systemPrompt');
    prompt.disabled = prompt.parentElement.hidden;
    textWrap.hidden = !fixed;
  }

  form.onsubmit = event => {
    event.preventDefault();
    submitPoolSave({ state, mode, text, prompt, save, feedback, ui, renderPool });
  };
  mode.onchange = showMode;
  form.append(general, poolSection, actions, feedback);
  ui.view.append(form);
  renderPool();
  showMode();
}
