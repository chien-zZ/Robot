import { api, button, element as el } from './ui.js';
import { enhanceSelect } from './select.js';
import { normalizeReasoningEffort } from './execution-format.js';
import { renderCandidateCard, syncCardStatus } from './model-card.js';
import { createAgentPolicySection } from './model-agent-policy.js';
import {
  CANDIDATE_FIELDS, applySaveValidationError, clearSaveValidationErrors,
} from './model-validation.js';

const MAX_POOL = 10;
const GENERATED_DEFAULT_LABEL = /^(?:主模型|备选模型 [1-9])$/u;
let draftSequence = 0;

function nextId() {
  return `cand_${Date.now().toString(36)}_${(++draftSequence).toString(36)}`;
}

function normalizeInitialLabel(label, model = '') {
  const value = typeof label === 'string' ? label.trim() : '';
  const fallback = typeof model === 'string' ? model.trim().slice(0, 60) : '';
  if (!value || GENERATED_DEFAULT_LABEL.test(value) || (fallback && value === fallback)) return '';
  return value;
}

function initialCandidates(current) {
  if (Array.isArray(current.pool)) {
    return current.pool.map(item => ({
      id: item.id || nextId(),
      label: normalizeInitialLabel(item.label, item.model),
      base: item.base || '',
      model: item.model || '',
      apiKey: '',
      hasKey: Boolean(item.hasKey),
      protocol: item.protocol === 'responses' ? 'responses' : 'chat',
      reasoningEffort: normalizeReasoningEffort(item.reasoningEffort),
      webSearch: item.protocol === 'responses' && Boolean(item.webSearch),
      enabled: item.enabled !== false,
      ttftTimeoutMs: item.ttftTimeoutMs ? String(item.ttftTimeoutMs) : '',
      testing: false,
      testToken: 0,
      statusText: '',
      statusTone: '',
      statusSource: '',
      testReport: null,
      invalidField: '',
    }));
  }
  if (current.base || current.model) {
    const protocol = current.protocol === 'responses' ? 'responses' : 'chat';
    return [{
      id: 'primary',
      label: '',
      base: current.base || '',
      model: current.model || '',
      apiKey: '',
      hasKey: Boolean(current.hasKey),
      protocol,
      reasoningEffort: normalizeReasoningEffort(current.reasoningEffort),
      webSearch: protocol === 'responses' && Boolean(current.webSearch),
      enabled: true,
      ttftTimeoutMs: '',
      testing: false,
      testToken: 0,
      statusText: '',
      statusTone: '',
      statusSource: '',
      testReport: null,
      invalidField: '',
    }];
  }
  return [];
}

function blankCandidate() {
  return {
    id: nextId(),
    label: '',
    base: '',
    model: '',
    apiKey: '',
    hasKey: false,
    protocol: 'chat',
    reasoningEffort: 'none',
    webSearch: false,
    enabled: true,
    ttftTimeoutMs: '',
    testing: false,
    testToken: 0,
    statusText: '',
    statusTone: '',
    statusSource: '',
    testReport: null,
    invalidField: '',
  };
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
    reasoningEffort: item.reasoningEffort,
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
    el('p', '按列表顺序优先调用；仅在回合起手连不上时自动切换至下一个已启用候选。每个候选可独立配置推理强度，保存仅校验格式与密钥。'),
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

function buildTestReport(payload) {
  const execution = payload?.execution && typeof payload.execution === 'object' ? payload.execution : null;
  const warnings = Array.isArray(payload?.warnings) ? payload.warnings.filter(Boolean) : [];
  return execution || warnings.length ? { execution, warnings } : null;
}

const TEST_INVALIDATING_FIELDS = new Set([
  'base', 'protocol', 'model', 'apiKey', 'reasoningEffort', 'webSearch', 'ttftTimeoutMs',
]);

function invalidateCandidateTest(item) {
  item.testToken = (item.testToken ?? 0) + 1;
  const hadTest = item.testing || item.statusSource === 'test' || Boolean(item.testReport);
  item.testing = false;
  item.testReport = null;
  if (item.statusSource === 'test') {
    item.statusText = '';
    item.statusTone = '';
    item.statusSource = '';
  }
  return hadTest;
}

function createPoolActions(state, poolList, undoBar, ui, renderPool) {
  return {
    render: renderPool,
    clearFieldError(item, fieldName) {
      let changed = false;
      if (TEST_INVALIDATING_FIELDS.has(fieldName) && invalidateCandidateTest(item)) {
        changed = true;
      }
      if (item.invalidField === fieldName || (fieldName === 'base' && item.invalidField === 'apiKey')) {
        item.invalidField = '';
        if (item.statusSource === 'validation') {
          item.statusText = '';
          item.statusTone = '';
          item.statusSource = '';
        }
        changed = true;
      }
      if (changed) syncCardStatus(poolList, item);
    },
    move(index, delta) {
      const target = index + delta;
      if (target < 0 || target >= state.candidates.length) return;
      const list = state.candidates;
      const moved = list[index];
      [list[index], list[target]] = [list[target], list[index]];
      renderPool();
      const card = [...poolList.querySelectorAll('.pool-card')].find(node => node.dataset.id === moved.id);
      const preferred = card?.querySelector(`button[data-move="${delta < 0 ? 'up' : 'down'}"]`);
      const fallback = card?.querySelector(`button[data-move="${delta < 0 ? 'down' : 'up'}"]`);
      (preferred && !preferred.disabled ? preferred : fallback)?.focus();
    },
    remove(index) {
      const [removed] = state.candidates.splice(index, 1);
      if (!removed) return;
      invalidateCandidateTest(removed);
      state.lastDeleted = { item: removed, index };
      renderPool();
      undoBar.querySelector('button')?.focus();
    },
    async test(item) {
      if (item.testing) return;
      const candidateId = item.id;
      const token = (item.testToken = (item.testToken ?? 0) + 1);
      const promptVersion = state.promptVersion;
      const isCurrent = () => ui.fresh()
        && state.candidates.includes(item)
        && item.id === candidateId
        && item.testToken === token
        && state.promptVersion === promptVersion;
      item.testing = true;
      item.invalidField = '';
      item.testReport = null;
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
        if (!isCurrent()) return;
        const report = buildTestReport(result);
        item.testReport = report;
        item.statusTone = report?.warnings?.length ? 'warn' : 'success';
        item.statusSource = 'test';
        item.statusText = result.latencyMs != null
          ? `连接成功（${result.latencyMs} ms），模型已返回测试回复。`
          : '连接成功，模型已返回测试回复。';
      } catch (error) {
        if (!isCurrent()) return;
        item.testReport = buildTestReport(error);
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
        if (isCurrent()) {
          item.testing = false;
          syncCardStatus(poolList, item);
        }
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
        state.candidates.push(blankCandidate());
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

function setFeedbackError(feedback, message, onReload = null) {
  feedback.dataset.tone = 'error';
  feedback.replaceChildren(el('span', message));
  if (onReload) feedback.append(button('重新加载', onReload, 'secondary'));
}

async function submitPoolSave({
  state, poolList, mode, text, prompt, policyCtrl, save, feedback, ui, renderPool,
}) {
  clearSaveValidationErrors(state, poolList, mode, text, prompt, syncCardStatus, policyCtrl);
  const includePolicy = policyCtrl.available && !policyCtrl.section.hidden;
  let agentPolicyPayload;
  if (includePolicy) {
    const parsedPolicy = policyCtrl.read();
    if (parsedPolicy.error) {
      feedback.dataset.tone = 'error';
      applySaveValidationError({
        state, poolList, mode, text, prompt, policyCtrl, feedback,
        error: { message: parsedPolicy.error, field: parsedPolicy.field },
        syncCard: syncCardStatus,
      });
      return;
    }
    agentPolicyPayload = parsedPolicy.value;
  }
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
      ...(includePolicy && { agentPolicy: agentPolicyPayload }),
    });
    if (!ui.fresh()) return;
    state.current = result;
    state.candidates = initialCandidates(result);
    state.lastDeleted = null;
    policyCtrl.sync(result);
    renderPool();
    feedback.dataset.tone = 'success';
    feedback.textContent = '设置已保存，下一条符合条件的消息将使用新配置（已清空旧冷却状态）。';
  } catch (error) {
    if (!ui.fresh()) return;
    feedback.dataset.tone = 'error';
    if (error.status === 422) {
      applySaveValidationError({
        state, poolList, mode, text, prompt, policyCtrl, feedback, error, syncCard: syncCardStatus,
      });
    } else if (error.status === 409) {
      setFeedbackError(feedback, error.message, ui.reload ? () => ui.reload() : null);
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
  let policyCtrl;
  try {
    initial = await api('model');
    if (!ui.fresh()) return;
    policyCtrl = createAgentPolicySection(initial);
  } catch (error) {
    if (ui.fresh()) loading.remove();
    throw error;
  }
  const form = el('form', null, 'panel model');
  form.noValidate = true;
  form.append(el('h2', 'QQ、微信和网页共用的回复方式'));

  const { general, mode, text, textWrap, prompt } = buildGeneralSection(initial);
  text.oninput = () => text.removeAttribute('aria-invalid');
  const state = {
    current: initial,
    candidates: initialCandidates(initial),
    lastDeleted: null,
    prompt,
    promptVersion: 0,
  };
  const { poolSection, addBtn, undoBar, poolList } = buildPoolSection(() => {
    if (state.candidates.length >= MAX_POOL) return;
    state.candidates.push(blankCandidate());
    renderPool();
  });
  prompt.oninput = () => {
    prompt.removeAttribute('aria-invalid');
    state.promptVersion += 1;
    for (const item of state.candidates) {
      if (invalidateCandidateTest(item)) syncCardStatus(poolList, item);
    }
  };

  const feedback = el('p', null, 'model-feedback');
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
    policyCtrl.section.hidden = fixed || !policyCtrl.available;
    prompt.parentElement.hidden = fixed || !Object.hasOwn(state.current, 'systemPrompt');
    prompt.disabled = prompt.parentElement.hidden;
    textWrap.hidden = !fixed;
  }

  form.onsubmit = event => {
    event.preventDefault();
    submitPoolSave({ state, poolList, mode, text, prompt, policyCtrl, save, feedback, ui, renderPool });
  };
  mode.onchange = () => {
    mode.parentElement?.querySelector('.select-trigger')?.removeAttribute('aria-invalid');
    showMode();
  };
  form.append(general, poolSection, policyCtrl.section, actions, feedback);
  ui.view.replaceChildren(form);
  renderPool();
  showMode();
}
