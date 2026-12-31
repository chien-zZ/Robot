import { api, button, element as el } from './ui.js';
import { enhanceSelect } from './select.js';
import { normalizeReasoningEffort } from './execution-format.js';
import { renderCandidateCard, syncCardStatus } from './model-card.js';
import { createAgentPolicySection } from './model-agent-policy.js';
import { createModelFormHeader, renderModelLoadingState, setFeedbackError } from './model-header.js';
import {
  bindReviewSection,
  buildReviewSavePayload,
  buildReviewSection,
  validReviewLoadResponse,
  validReviewSaveResponse,
} from './model-review-section.js';
import {
  CANDIDATE_FIELDS, candidateField, applySaveValidationError, clearSaveValidationErrors,
} from './model-validation.js';

const MAX_POOL = 10;
const GENERATED_DEFAULT_LABEL = /^(?:主模型|备选模型 [1-9])$/u;
const WEB_MODES = new Set(['model', 'knowledge']);
const DEFAULT_WIRE_TEXT = '收到';
let draftSequence = 0;

function preserveWireText(value) {
  return typeof value === 'string' && value.trim() && value.length <= 1500 ? value : DEFAULT_WIRE_TEXT;
}

function nextId() {
  return `cand_${Date.now().toString(36)}_${(++draftSequence).toString(36)}`;
}

function normalizeInitialLabel(label, model = '') {
  const value = typeof label === 'string' ? label.trim() : '';
  const fallback = typeof model === 'string' ? model.trim().slice(0, 60) : '';
  if (!value || GENERATED_DEFAULT_LABEL.test(value) || (fallback && value === fallback)) return '';
  return value;
}

function initialCandidates(current, role) {
  if (role === 'review') current = { pool: current.reviewPool ?? [] };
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
    ...(item.apiKey && { apiKey: item.apiKey }),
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
  const unconfiguredNotice = el(
    'p',
    '当前尚未启用网页对话模型。请选择回复模式，添加并启用至少一个候选模型后保存。',
    'model-unconfigured-notice',
  );
  unconfiguredNotice.setAttribute('role', 'status');
  unconfiguredNotice.hidden = WEB_MODES.has(current.mode);
  general.append(unconfiguredNotice);

  const modeWrap = el('label', '回复模式');
  const mode = el('select');
  for (const [value, label] of [['model', '大模型回复'], ['knowledge', '知识库问答']]) {
    const option = el('option', label);
    option.value = value;
    mode.append(option);
  }
  mode.value = WEB_MODES.has(current.mode) ? current.mode : 'model';
  modeWrap.append(mode);
  general.append(modeWrap);
  enhanceSelect(mode, { guardStationaryPointer: true });

  const prompt = promptField(general, current);
  return { general, mode, prompt, unconfiguredNotice };
}

function buildPoolSection(onAdd, review) {
  const poolSection = el('section', null, 'model-section');
  const poolHead = el('div', null, 'model-section-head');
  const poolCopy = el('div', null, 'model-section-copy');
  poolCopy.append(
    el('h3', review ? '审核候选模型池' : '生成候选模型池'),
    el('p', '优先使用首个已启用的候选。连接失败时按顺序切换。保存只校验格式与密钥。'),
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
    state.markPoolDirty?.();
    state.markDirty?.();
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

function listActions(state, poolList, undoBar, renderPool) {
  return {
    render: renderPool,
    markPoolDirty() {
      state.markPoolDirty?.();
    },
    clearFieldError(item, fieldName) {
      state.markPoolDirty?.();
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
      state.markPoolDirty?.();
      state.markDirty?.();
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
      state.markPoolDirty?.();
      state.markDirty?.();
      renderPool();
      undoBar.querySelector('button')?.focus();
    },
  };
}

function createPoolActions(state, poolList, undoBar, ui, renderPool) {
  return {
    ...listActions(state, poolList, undoBar, renderPool),
    role: state.role,
    async test(item) {
      if (!ui.fresh() || item.testing || state.source?.value === 'inherit') return;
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
        const systemPrompt = state.prompt ? state.prompt.value : state.current.systemPrompt;
        const result = await api('model/test', {
          revision: state.current.revision,
          role: state.role,
          candidate: serializeCandidate(item),
          systemPrompt: state.prompt?.disabled ? undefined : systemPrompt,
        });
        if (!isCurrent()) return;
        const legacy = state.role === 'generation' && !Object.hasOwn(state.current, 'reviewPool');
        if (result?.ok !== true || result.candidateId !== item.id
          || ((!legacy || result.role !== undefined) && result.role !== state.role)
          || ((!legacy || result.revision !== undefined) && result.revision !== state.current.revision)
          || (result.protocol !== undefined && result.protocol !== item.protocol)) {
          throw Error('测试结果与当前候选不匹配，请重新加载。');
        }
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
        const field = candidateField(error, state.role);
        if (error.status === 422 && CANDIDATE_FIELDS.has(field)
          && (!error.candidateId || error.candidateId === item.id)) {
          item.invalidField = field;
        }
        if (error.status === 422 && error.field === 'systemPrompt') {
          state.prompt?.setAttribute('aria-invalid', 'true');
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
      el('p', '请添加并启用至少一个 OpenAI 兼容模型。'),
      button('添加第一个候选模型', () => {
        state.candidates.push(blankCandidate());
        state.markPoolDirty?.();
        state.markDirty?.();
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

function buildSaveSubmission(state, mode, prompt, includePolicy, agentPolicyPayload) {
  const { revision, text: savedText } = state.current;
  if (state.role === 'review') {
    const reviewSave = buildReviewSavePayload(state, serializeCandidate, preserveWireText);
    return { review: true, revision, reviewSave, payload: reviewSave.payload };
  }
  const nextMode = WEB_MODES.has(mode?.value) ? mode.value : 'model';
  return {
    review: false,
    revision,
    reviewSave: null,
    payload: {
      revision,
      mode: nextMode,
      text: preserveWireText(savedText),
      ...(!prompt.disabled && { systemPrompt: prompt.value }),
      pool: state.candidates.map(serializeCandidate),
      ...(includePolicy && { agentPolicy: agentPolicyPayload }),
    },
  };
}

function handleSaveError({ error, state, poolList, mode, prompt, policyCtrl, feedback, ui, sections }) {
  feedback.dataset.tone = 'error';
  for (const section of sections) section.inert = false;
  if (error.status === 422) {
    applySaveValidationError({
      state, poolList, mode, prompt, deliveryToggle: state.deliveryToggle,
      policyCtrl, feedback, error, syncCard: syncCardStatus,
    });
  } else if (error.status === 409) {
    setFeedbackError(feedback, error.message, ui.reload ? () => ui.reload() : null);
  } else {
    feedback.textContent = error.message;
  }
  state.syncReview?.();
  state.syncHeader?.();
  if (error.status === 401) ui.fail(error);
}

async function submitPoolSave({
  state, poolList, mode, prompt, policyCtrl, save, feedback, ui, renderPool,
}) {
  clearSaveValidationErrors(state, poolList, mode, prompt, syncCardStatus, policyCtrl, state.deliveryToggle);
  const includePolicy = policyCtrl?.available && !policyCtrl.section.hidden;
  let agentPolicyPayload;
  if (includePolicy) {
    const parsedPolicy = policyCtrl.read();
    if (parsedPolicy.error) {
      feedback.dataset.tone = 'error';
      applySaveValidationError({
        state, poolList, mode, prompt, deliveryToggle: state.deliveryToggle, policyCtrl, feedback,
        error: { message: parsedPolicy.error, field: parsedPolicy.field },
        syncCard: syncCardStatus,
      });
      return;
    }
    agentPolicyPayload = parsedPolicy.value;
  }
  save.disabled = true;
  save.textContent = '正在保存…';
  state.setSaving?.(true);
  const sections = save.form.querySelectorAll('.model-section');
  for (const section of sections) section.inert = true;
  feedback.dataset.tone = 'busy';
  feedback.textContent = '正在保存设置…';
  try {
    const { review, revision, reviewSave, payload } = buildSaveSubmission(
      state, mode, prompt, includePolicy, agentPolicyPayload,
    );
    const result = await api('model/save', payload);
    if (!ui.fresh()) return;
    if (review && !validReviewSaveResponse(result, revision, reviewSave)) {
      throw Error('未收到有效的审核配置，请重新加载核对。');
    }
    state.current = result;
    state.candidates = initialCandidates(result, state.role);
    state.lastDeleted = null;
    state.poolDirty = false;
    if (review && state.deliveryToggle) state.deliveryToggle.checked = result.deliveryReviewEnabled !== false;
    state.clearDirty?.();
    policyCtrl?.sync(result);
    renderPool();
    feedback.dataset.tone = 'success';
    feedback.textContent = review
      ? (result.deliveryReviewEnabled === false
        ? '审核设置已保存，下一轮交付将按配置跳过最终语义审核。'
        : '审核设置已保存。')
      : '设置已保存，下一条符合条件的消息将使用新配置。';
    state.syncHeader?.();
  } catch (error) {
    if (!ui.fresh()) return;
    handleSaveError({ error, state, poolList, mode, prompt, policyCtrl, feedback, ui, sections });
  } finally {
    if (ui.fresh()) {
      for (const section of sections) section.inert = false;
      save.disabled = false;
      save.textContent = '保存设置';
      state.setSaving?.(false);
      state.syncHeader?.();
    }
  }
}

function bindGeneration({ mode, prompt }, state, poolList, poolSection, policyCtrl) {
  prompt.oninput = () => {
    prompt.removeAttribute('aria-invalid');
    state.promptVersion += 1;
    for (const item of state.candidates) {
      if (invalidateCandidateTest(item)) syncCardStatus(poolList, item);
    }
  };

  function showMode() {
    poolSection.hidden = false;
    policyCtrl.section.hidden = !policyCtrl.available;
    prompt.parentElement.hidden = !Object.hasOwn(state.current, 'systemPrompt');
    prompt.disabled = prompt.parentElement.hidden;
  }

  mode.onchange = () => {
    mode.parentElement?.querySelector('.select-trigger')?.removeAttribute('aria-invalid');
    showMode();
  };
  showMode();
}

async function loadInitialModel(ui, review, title) {
  ui.setRefreshHidden?.(true);
  const loading = renderModelLoadingState(title);
  ui.view.replaceChildren(loading);
  try {
    const initial = await api('model');
    if (!ui.fresh()) return null;
    if (review && !validReviewLoadResponse(initial)) {
      throw Error('审核模型配置格式异常，请重新加载。');
    }
    const policyCtrl = review ? null : createAgentPolicySection(initial);
    return { initial, policyCtrl };
  } catch (error) {
    if (ui.fresh()) loading.remove();
    throw error;
  }
}

export async function model(ui, role = 'generation') {
  const review = role === 'review';
  const title = review ? '审核模型' : '网页对话回复方式';
  const loaded = await loadInitialModel(ui, review, title);
  if (!loaded) return;
  const { initial, policyCtrl } = loaded;

  const form = el('form', null, 'panel model');
  form.noValidate = true;
  const feedback = el('p', null, 'model-feedback');
  feedback.setAttribute('role', 'status');
  feedback.setAttribute('aria-live', 'polite');

  const header = createModelFormHeader(form, title, feedback, { ui });
  const { formHead, save, setDirty, setSaving, syncMetrics } = header;
  const controls = review ? buildReviewSection(initial) : buildGeneralSection(initial);
  const { general, mode, prompt, source, deliveryToggle, unconfiguredNotice } = controls;
  const state = {
    role, source, deliveryToggle, current: initial,
    candidates: initialCandidates(initial, role),
    lastDeleted: null, poolDirty: false, prompt, promptVersion: 0,
    markPoolDirty: () => { state.poolDirty = true; },
    markDirty: () => setDirty(true), clearDirty: () => setDirty(false),
    setSaving, syncHeader: syncMetrics, syncReview: null,
  };
  const { poolSection, addBtn, undoBar, poolList } = buildPoolSection(() => {
    if (state.candidates.length >= MAX_POOL) return;
    state.candidates.push(blankCandidate());
    state.markPoolDirty();
    setDirty(true);
    renderPool();
  }, review);
  const syncReview = review ? bindReviewSection(controls, state, poolSection) : null;
  state.syncReview = syncReview;
  if (!review) bindGeneration(controls, state, poolList, poolSection, policyCtrl);

  const clearSuccess = () => {
    if (feedback.dataset.tone === 'success') {
      feedback.textContent = '';
      syncMetrics();
    }
  };
  const onEdit = () => { clearSuccess(); setDirty(true); };
  form.addEventListener('input', onEdit);
  form.addEventListener('change', onEdit);
  poolList.addEventListener('input', state.markPoolDirty);
  poolList.addEventListener('change', state.markPoolDirty);
  const handlers = createPoolActions(state, poolList, undoBar, ui, renderPool);
  function renderPool() {
    clearSuccess();
    if (unconfiguredNotice) unconfiguredNotice.hidden = WEB_MODES.has(state.current.mode);
    syncReview?.();
    renderUndoBar(undoBar, state, renderPool, poolList);
    renderPoolList(poolList, addBtn, state, handlers);
  }

  form.onsubmit = event => {
    event.preventDefault();
    if (save.disabled || header.isDialogOpen() || !ui.fresh()) return;
    submitPoolSave({ state, poolList, mode, prompt, policyCtrl, save, feedback, ui, renderPool });
  };
  form.append(formHead, feedback, general, poolSection);
  if (policyCtrl) form.append(policyCtrl.section);
  header.mount(ui.view);
  renderPool();
}
