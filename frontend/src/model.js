import { api, button, element as el } from './ui.js';
import { enhanceSelect } from './select.js';
import {
  CANDIDATE_FIELDS, applySaveValidationError, clearSaveValidationErrors,
} from './model-validation.js';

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
      statusSource: '',
      invalidField: '',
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
      statusSource: '',
      invalidField: '',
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
    statusSource: '',
    invalidField: '',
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
  const stateGroup = el('div', null, 'pool-card-state');
  const orderGroup = el('div', null, 'pool-card-order');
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
  orderGroup.append(upBtn, downBtn);
  stateGroup.append(enabledSwitch.wrap, orderGroup);

  const actionGroup = el('div', null, 'pool-card-actions');
  const testBtn = button(item.testing ? '测试中…' : '测试连接', () => handlers.test(item), 'secondary');
  testBtn.dataset.action = 'test';
  testBtn.disabled = item.testing;
  const delBtn = button('删除', () => handlers.remove(index), 'quiet destructive');
  delBtn.setAttribute('aria-label', `删除候选 ${index + 1}`);
  actionGroup.append(testBtn, delBtn);

  controls.append(stateGroup, actionGroup);
  head.append(titleWrap, controls);
  return { head, nameText };
}

function renderCardBody(item, index, nameText, onFieldEdit) {
  const grid = el('div', null, 'pool-grid');
  const addField = (labelText, inputNode, fieldName, spanClass = 'pool-span-3') => {
    inputNode.dataset.field = fieldName;
    const wrap = el('label', labelText, spanClass);
    wrap.append(inputNode);
    grid.append(wrap);
    return inputNode;
  };
  const labelInput = addField('备注名称', makeInput('text', item.label, '例如 主用 OpenAI / DeepSeek 备选'), 'label');
  labelInput.maxLength = 60;
  labelInput.oninput = () => {
    item.label = labelInput.value;
    nameText.textContent = item.label.trim() || item.model.trim() || `候选 ${index + 1}`;
    onFieldEdit(item, 'label');
  };
  const protoSelect = el('select');
  protoSelect.setAttribute('aria-label', `候选 ${index + 1} 接口协议`);
  for (const [val, text] of [['chat', 'Chat Completions'], ['responses', 'Responses API']]) {
    const opt = el('option', text);
    opt.value = val;
    protoSelect.append(opt);
  }
  protoSelect.value = item.protocol;
  addField('接口协议', protoSelect, 'protocol');
  enhanceSelect(protoSelect);
  const baseInput = addField('Base URL', makeInput('url', item.base, 'https://api.example.com/v1'), 'base', 'pool-span-4');
  baseInput.oninput = () => {
    item.base = baseInput.value;
    onFieldEdit(item, 'base');
  };
  const ttftInput = addField('首字超时（毫秒，选填）', makeInput('number', item.ttftTimeoutMs, '默认 15000'), 'ttftTimeoutMs', 'pool-span-2');
  ttftInput.min = '3000';
  ttftInput.max = '120000';
  ttftInput.step = '1';
  ttftInput.oninput = () => {
    item.ttftTimeoutMs = ttftInput.value;
    onFieldEdit(item, 'ttftTimeoutMs');
  };
  const modelInput = addField('模型名称', makeInput('text', item.model, '例如 gpt-4.1 / deepseek-chat'), 'model');
  modelInput.maxLength = 160;
  modelInput.oninput = () => {
    item.model = modelInput.value;
    if (!item.label.trim()) nameText.textContent = item.model.trim() || `候选 ${index + 1}`;
    onFieldEdit(item, 'model');
  };
  const keyInput = addField('API Key', makeInput('password', item.apiKey,
    item.hasKey ? '已配置 · 留空沿用当前密钥' : '按模型服务要求填写'), 'apiKey');
  keyInput.autocomplete = 'new-password';
  keyInput.oninput = () => {
    item.apiKey = keyInput.value;
    onFieldEdit(item, 'apiKey');
  };
  return { grid, protoSelect };
}

function renderCandidateCard(item, index, total, primaryId, handlers) {
  const card = el('article', null, 'pool-card');
  card.dataset.id = item.id;
  card.dataset.enabled = String(item.enabled);
  const { head, nameText } = renderCardHeader(item, index, total, primaryId, handlers);
  const { grid, protoSelect } = renderCardBody(item, index, nameText, handlers.clearFieldError);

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
    handlers.clearFieldError(item, 'protocol');
  };
  syncProtocol();
  capability.append(searchSwitch.wrap, searchHint);

  const statusLine = el('p', item.statusText, 'pool-card-status');
  statusLine.id = `pool-status-${item.id}`;
  statusLine.setAttribute('role', 'status');
  if (item.statusTone) statusLine.dataset.tone = item.statusTone;
  if (item.invalidField) {
    const raw = grid.querySelector(`[data-field="${item.invalidField}"]`);
    const target = raw?.tagName === 'SELECT' ? (raw.parentElement?.querySelector('.select-trigger') ?? raw) : raw;
    target?.setAttribute('aria-invalid', 'true');
    target?.setAttribute('aria-describedby', statusLine.id);
  }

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
  for (const field of card.querySelectorAll('[data-field]')) {
    const target = field.tagName === 'SELECT'
      ? (field.parentElement?.querySelector('.select-trigger') ?? field)
      : field;
    const isBad = Boolean(item.invalidField) && field.dataset.field === item.invalidField;
    if (isBad) {
      target.setAttribute('aria-invalid', 'true');
      if (statusLine?.id) target.setAttribute('aria-describedby', statusLine.id);
    } else {
      target.removeAttribute('aria-invalid');
      target.removeAttribute('aria-describedby');
    }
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
  const undoBar = el('div', null, 'pool-undo');
  undoBar.setAttribute('role', 'status');
  undoBar.hidden = true;
  const poolList = el('div', null, 'model-pool-list');
  poolSection.append(poolHead, undoBar, poolList);
  return { poolSection, addBtn, undoBar, poolList };
}

function renderUndoBar(undoBar, state, renderPool, poolList) {
  if (!state.lastDeleted) {
    undoBar.hidden = true;
    undoBar.replaceChildren();
    return null;
  }
  const { item, index } = state.lastDeleted;
  const name = item.label.trim() || item.model.trim() || `候选 ${index + 1}`;
  const msg = el('span', `已移除候选「${name}」（保存前可撤销）`, 'pool-undo-text');
  const actions = el('div', null, 'pool-undo-actions');
  const undoBtn = button('撤销删除', () => {
    const restored = state.lastDeleted;
    if (!restored) return;
    state.lastDeleted = null;
    state.candidates.splice(Math.min(restored.index, state.candidates.length), 0, restored.item);
    renderPool();
    const card = [...poolList.querySelectorAll('.pool-card')].find(node => node.dataset.id === restored.item.id);
    card?.querySelector('input[data-field="label"]')?.focus();
  }, 'secondary');
  const dismissBtn = button('关闭', () => {
    state.lastDeleted = null;
    renderUndoBar(undoBar, state, renderPool, poolList);
  }, 'quiet');
  dismissBtn.setAttribute('aria-label', '关闭撤销提示');
  actions.append(undoBtn, dismissBtn);
  undoBar.replaceChildren(msg, actions);
  undoBar.hidden = false;
  return undoBtn;
}

function createPoolActions(state, poolList, undoBar, ui, renderPool) {
  return {
    render: renderPool,
    clearFieldError(item, fieldName) {
      if (item.invalidField !== fieldName && !(fieldName === 'base' && item.invalidField === 'apiKey')) return;
      item.invalidField = '';
      if (item.statusSource === 'validation') {
        item.statusText = '';
        item.statusTone = '';
        item.statusSource = '';
      }
      syncCardStatus(poolList, item);
    },
    move(index, delta) {
      const target = index + delta;
      if (target < 0 || target >= state.candidates.length) return;
      const list = state.candidates;
      [list[index], list[target]] = [list[target], list[index]];
      renderPool();
    },
    remove(index) {
      const [removed] = state.candidates.splice(index, 1);
      if (!removed) return;
      state.lastDeleted = { item: removed, index };
      renderPool();
      undoBar.querySelector('button')?.focus();
    },
    async test(item) {
      if (item.testing) return;
      item.testing = true;
      item.invalidField = '';
      item.statusTone = 'busy';
      item.statusSource = 'test';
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
        item.statusSource = 'test';
        item.statusText = result.latencyMs != null
          ? `连接成功（${result.latencyMs} ms），模型已返回测试回复。`
          : '连接成功，模型已返回测试回复。';
      } catch (error) {
        if (!ui.fresh() || !state.candidates.includes(item)) return;
        item.statusTone = 'error';
        item.statusSource = 'test';
        item.statusText = error.message;
        if (error.status === 422 && CANDIDATE_FIELDS.has(error.field)
          && (!error.candidateId || error.candidateId === item.id)) {
          item.invalidField = error.field;
        }
        if (error.status === 422 && error.field === 'systemPrompt') {
          state.prompt.setAttribute('aria-invalid', 'true');
        }
        if (error.status === 401) ui.fail(error);
      } finally {
        item.testing = false;
        if (ui.fresh() && state.candidates.includes(item)) syncCardStatus(poolList, item);
      }
    },
  };
}

function renderPoolList(poolList, addBtn, state, handlers) {
  const isEmpty = !state.candidates.length;
  addBtn.hidden = isEmpty;
  addBtn.disabled = state.candidates.length >= MAX_POOL;
  poolList.replaceChildren();
  if (isEmpty) {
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

async function submitPoolSave({ state, poolList, mode, text, prompt, save, feedback, ui, renderPool }) {
  clearSaveValidationErrors(state, poolList, mode, text, prompt, syncCardStatus);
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
    state.lastDeleted = null;
    renderPool();
    feedback.dataset.tone = 'success';
    feedback.textContent = '设置已保存，下一条符合条件的消息将使用新配置（已清空旧冷却状态）。';
  } catch (error) {
    if (!ui.fresh()) return;
    feedback.dataset.tone = 'error';
    if (error.status === 422) {
      applySaveValidationError({
        state, poolList, mode, text, prompt, feedback, error, syncCard: syncCardStatus,
      });
    } else {
      feedback.textContent = error.message;
    }
    if (error.status === 401) ui.fail(error);
  } finally {
    if (ui.fresh()) save.disabled = false;
  }
}

function renderLoadingState() {
  const panel = el('section', null, 'panel model model-loading');
  panel.setAttribute('aria-busy', 'true');
  panel.append(el('h2', 'QQ、微信和网页共用的回复方式'));
  const status = el('p', '正在加载模型配置…', 'model-loading-status');
  status.setAttribute('role', 'status');
  const skeleton = el('div', null, 'model-loading-skeleton');
  skeleton.setAttribute('aria-hidden', 'true');
  skeleton.append(
    el('div', null, 'model-skeleton-bar model-skeleton-short'),
    el('div', null, 'model-skeleton-bar model-skeleton-input'),
    el('div', null, 'model-skeleton-card'),
  );
  panel.append(status, skeleton);
  return panel;
}

export async function model(ui) {
  const loading = renderLoadingState();
  ui.view.replaceChildren(loading);
  let initial;
  try {
    initial = await api('model');
  } catch (error) {
    if (ui.fresh()) loading.remove();
    throw error;
  }
  if (!ui.fresh()) return;
  const form = el('form', null, 'panel model');
  form.noValidate = true;
  form.append(el('h2', 'QQ、微信和网页共用的回复方式'));

  const { general, mode, text, textWrap, prompt } = buildGeneralSection(initial);
  text.oninput = () => text.removeAttribute('aria-invalid');
  prompt.oninput = () => prompt.removeAttribute('aria-invalid');
  const state = { current: initial, candidates: initialCandidates(initial), lastDeleted: null, prompt };
  const { poolSection, addBtn, undoBar, poolList } = buildPoolSection(() => {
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

  const handlers = createPoolActions(state, poolList, undoBar, ui, renderPool);
  function renderPool() {
    renderUndoBar(undoBar, state, renderPool, poolList);
    renderPoolList(poolList, addBtn, state, handlers);
  }

  function showMode() {
    const fixed = mode.value === 'fixed';
    poolSection.hidden = fixed;
    prompt.parentElement.hidden = fixed || !Object.hasOwn(state.current, 'systemPrompt');
    prompt.disabled = prompt.parentElement.hidden;
    textWrap.hidden = !fixed;
  }

  form.onsubmit = event => {
    event.preventDefault();
    submitPoolSave({ state, poolList, mode, text, prompt, save, feedback, ui, renderPool });
  };
  mode.onchange = () => {
    mode.parentElement?.querySelector('.select-trigger')?.removeAttribute('aria-invalid');
    showMode();
  };
  form.append(general, poolSection, actions, feedback);
  ui.view.replaceChildren(form);
  renderPool();
  showMode();
}
