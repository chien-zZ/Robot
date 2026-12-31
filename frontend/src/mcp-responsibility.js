import { button, element as el } from './ui.js';
import {
  MAX_RESPONSIBILITY_CHARS, countResponsibilityChars, generateMcpResponsibility,
} from './mcp-api.js';

let fieldSeq = 0;

function renderStatusBar(bar, {
  tone, text, actionLabel, actionName, actionClass = 'secondary', onAction,
  secondaryLabel, secondaryName, onSecondary,
}) {
  bar.replaceChildren();
  if (!text) {
    bar.hidden = true;
    delete bar.dataset.tone;
    return;
  }
  bar.hidden = false;
  bar.dataset.tone = tone;
  bar.setAttribute('role', tone === 'error' ? 'alert' : 'status');
  bar.append(el('span', text));
  const hasPrimary = Boolean(actionLabel && onAction);
  const hasSecondary = Boolean(secondaryLabel && onSecondary);
  if (!hasPrimary && !hasSecondary) return;
  const actions = el('div', null, 'mcp-gen-status-actions');
  if (hasSecondary) {
    const sec = button(secondaryLabel, onSecondary, 'secondary');
    if (secondaryName) sec.dataset.action = secondaryName;
    actions.append(sec);
  }
  if (hasPrimary) {
    const btn = button(actionLabel, onAction, actionClass);
    if (actionName) btn.dataset.action = actionName;
    actions.append(btn);
  }
  bar.append(actions);
}

function renderCandidatePanel(panel, candidate, { onApply, onDiscard }) {
  panel.replaceChildren();
  if (!candidate) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  const heading = candidate.editedInFlight
    ? '生成期间检测到手动修改，请确认是否替换为以下建议（不会自动覆盖）'
    : '已生成新的主要职责建议（确认后才会替换当前内容，保存后生效）';
  const actions = el('div', null, 'mcp-gen-actions');
  const applyBtn = button('替换为建议内容', onApply, 'primary');
  applyBtn.dataset.action = 'apply-generated';
  const keepBtn = button('保留当前内容', onDiscard, 'secondary');
  keepBtn.dataset.action = 'discard-generated';
  actions.append(applyBtn, keepBtn);
  panel.append(
    el('strong', heading, 'mcp-gen-title'),
    el('p', candidate.text, 'mcp-gen-preview'),
    actions,
  );
}

export function createResponsibilityField(server, onAnyEdit) {
  const uid = `mcp-responsibility-${++fieldSeq}`;
  const hintId = `${uid}-hint`;
  const wrap = el('div', null, 'mcp-responsibility-field mcp-span-6');
  const head = el('div', null, 'mcp-responsibility-head');
  const label = el('label', '主要职责（选填）', 'mcp-responsibility-label');
  label.htmlFor = uid;
  const generateBtn = button('自动生成', () => {}, 'secondary');
  generateBtn.dataset.action = 'generate-responsibility';
  head.append(label, generateBtn);

  const staleBanner = el('div', null, 'mcp-responsibility-stale');
  staleBanner.setAttribute('role', 'status');
  staleBanner.hidden = !server?.responsibilityStale;
  staleBanner.textContent = '该服务的工具目录已变化，建议核对现有主要职责或重新自动生成；现有内容已保留，修改或清空主要职责并保存后提醒清除。';

  const input = el('textarea');
  input.id = uid;
  input.rows = 3;
  input.value = server?.responsibility || '';
  input.placeholder = '例如：提供员工差旅报销单查询与审批进度核对，适用于查询报销状态与明细。';
  input.dataset.field = 'responsibility';
  input.setAttribute('aria-describedby', hintId);

  const foot = el('div', null, 'mcp-responsibility-foot');
  const hint = el('small', '填写主要职责有助于大模型更准确地识别和使用该服务。', 'mcp-responsibility-hint');
  hint.id = hintId;
  const counter = el('small', '', 'mcp-responsibility-count');
  foot.append(hint, counter);

  const availability = el('small', '', 'mcp-responsibility-note');
  availability.hidden = true;
  const statusBar = el('div', null, 'mcp-gen-status');
  statusBar.hidden = true;
  const candidatePanel = el('div', null, 'mcp-gen-candidate');
  candidatePanel.hidden = true;

  const updateCounter = () => {
    const count = countResponsibilityChars(input.value);
    const over = count > MAX_RESPONSIBILITY_CHARS;
    counter.textContent = over
      ? `${count} / ${MAX_RESPONSIBILITY_CHARS}（超出上限）`
      : `${count} / ${MAX_RESPONSIBILITY_CHARS}`;
    if (over) counter.dataset.over = 'true';
    else delete counter.dataset.over;
  };
  updateCounter();

  wrap.append(head, staleBanner, input, foot, availability, statusBar, candidatePanel);
  return {
    wrap, input, generateBtn, staleBanner, availability, statusBar, candidatePanel,
    updateCounter,
    onEditNotify: () => { updateCounter(); onAnyEdit('responsibility'); },
  };
}

function generationSource(ctx, hardChanged) {
  const { server, state } = ctx;
  const validDraft = Boolean(state.draft && !state.draftStale);
  if (validDraft) {
    if (!state.draft.tools.length) {
      return { canGenerate: false, reason: '当前测试目录为空，无法自动生成，请手动填写或重新测试连接。' };
    }
    return { canGenerate: true, mode: 'draft', draftId: state.draft.draftId };
  }
  if (!server) {
    const reason = state.draft?.expired || state.draftStale
      ? '连接配置已修改或测试草稿已失效，请重新测试连接后再自动生成。'
      : '新增服务请先点击「测试连接并获取目录」，再自动生成主要职责。';
    return { canGenerate: false, reason };
  }
  if (state.draft && state.draftStale) {
    return { canGenerate: false, reason: '测试草稿已失效，请重新测试连接后再自动生成。' };
  }
  if (hardChanged) {
    return { canGenerate: false, reason: '连接配置已变更，请先重新测试连接后再自动生成。' };
  }
  return { canGenerate: true, mode: 'saved' };
}

async function handleGenerateError(error, source, deps, setStatus, onRetry) {
  const { ui, form, details, state } = deps.ctx;
  if (error.status === 401) {
    deps.ctx.inputs.authSecret.value = '';
    return ui.fail(error);
  }
  if (error.status === 403) {
    await ui.fail(error);
    if (!ui.fresh()) return;
    return setStatus({ tone: 'error', text: error.message });
  }
  if (error.status === 409 && error.code === 'MCP_STALE') {
    if (source.mode === 'draft' && state.draft) {
      deps.markDraftStale();
      return setStatus({
        tone: 'error',
        text: '测试草稿已失效，请重新测试连接后再自动生成。已保留当前编辑内容。',
        actionLabel: '重新测试连接',
        actionName: 'retest-for-generate',
        onAction: () => deps.onRetest(),
      });
    }
    const showStale = () => setStatus({
      tone: 'error',
      text: `${error.message} 已保留当前编辑内容，可核对后重新加载。`,
      actionLabel: '重新加载',
      actionName: 'reload-stale-server',
      onAction() {
        if (!deps.hasUnsavedEdits()) return ui.reload();
        setStatus({
          tone: 'error',
          text: '重新加载将放弃当前未保存的表单修改（包括手动编辑的主要职责），确认放弃并重新加载？',
          actionLabel: '放弃修改并重新加载',
          actionName: 'confirm-reload-stale',
          actionClass: 'danger',
          onAction: () => ui.reload(),
          secondaryLabel: '继续保留编辑',
          secondaryName: 'cancel-reload-stale',
          onSecondary: showStale,
        });
      },
    });
    return showStale();
  }
  if (error.status === 422 && error.code === 'MCP_EMPTY_CATALOG') {
    return setStatus({ tone: 'error', text: error.message });
  }
  if (error.status === 422 && error.field) {
    deps.highlightField(form, details, error.field);
    return setStatus({ tone: 'error', text: error.message });
  }
  setStatus({
    tone: 'error',
    text: error.message,
    actionLabel: '重试',
    actionName: 'retry-generate',
    onAction: onRetry,
  });
}

function buildGenerateRequest(source, deps) {
  if (source.mode !== 'draft') {
    return { payload: { id: deps.ctx.server.id, revision: deps.ctx.server.revision } };
  }
  const parsed = deps.readDraftGeneratePayload();
  if (parsed.error) return parsed;
  return { payload: { ...parsed.payload, draftId: source.draftId } };
}

function applyGenerateResult(generated, startValue, rt, field, setStatus, showCandidate) {
  const editedInFlight = rt.editedDuringRequest || field.input.value !== startValue;
  if (startValue.trim() || editedInFlight) {
    setStatus({});
    return showCandidate({ text: generated, editedInFlight });
  }
  field.input.value = generated;
  field.onEditNotify();
  setStatus({ tone: 'success', text: '已填入自动生成的主要职责建议，可继续编辑，保存后生效。' });
}

async function runGenerate(rt, field, deps, actions) {
  const { ui, form, details } = deps.ctx;
  if (rt.busy || deps.ctx.state.busy) return;
  const source = generationSource(deps.ctx, deps.isHardChanged());
  if (!source.canGenerate) return actions.sync();
  const req = buildGenerateRequest(source, deps);
  if (req.error) {
    deps.highlightField(form, details, req.field);
    return actions.setStatus({ tone: 'error', text: req.error });
  }
  const token = ++rt.seq;
  rt.ctrl?.abort();
  const nextCtrl = new AbortController();
  Object.assign(rt, { ctrl: nextCtrl, busy: true, activeSource: source, editedDuringRequest: false });
  actions.clearCandidate();
  const startValue = field.input.value;
  const startSignature = deps.getConnectionSignature();
  actions.setStatus({ tone: 'busy', text: '正在根据当前已发现工具生成主要职责…（生成期间仍可手动编辑，不会自动覆盖）' });
  actions.sync();
  try {
    const generated = await generateMcpResponsibility(req.payload, nextCtrl.signal);
    if (nextCtrl.signal.aborted || !ui.fresh() || token !== rt.seq || !form.isConnected) return;
    if (source.mode === 'draft' && (deps.ctx.state.draftStale
      || deps.ctx.state.draft?.draftId !== source.draftId
      || deps.getConnectionSignature() !== startSignature)) {
      return actions.setStatus({ tone: 'info', text: '连接配置或测试草稿已变更，已忽略过期的生成结果。' });
    }
    if (source.mode === 'saved' && deps.isHardChanged()) {
      return actions.setStatus({ tone: 'info', text: '连接配置已变更，已忽略过期的生成结果。' });
    }
    applyGenerateResult(generated, startValue, rt, field, actions.setStatus, actions.showCandidate);
  } catch (error) {
    if (nextCtrl.signal.aborted || !ui.fresh() || token !== rt.seq || !form.isConnected) return;
    await handleGenerateError(error, source, deps, actions.setStatus, () => runGenerate(rt, field, deps, actions));
  } finally {
    if (rt.ctrl === nextCtrl) rt.ctrl = null;
    if (token === rt.seq) {
      rt.busy = false;
      rt.activeSource = null;
      if (ui.fresh()) actions.sync();
    }
  }
}

export function attachResponsibilityController(field, deps) {
  const rt = { seq: 0, ctrl: null, busy: false, editedDuringRequest: false, activeSource: null, candidate: null };
  const setStatus = opts => renderStatusBar(field.statusBar, opts || {});
  const clearCandidate = () => {
    rt.candidate = null;
    renderCandidatePanel(field.candidatePanel, null, {});
  };
  const showCandidate = next => {
    rt.candidate = next;
    renderCandidatePanel(field.candidatePanel, next, {
      onApply() {
        if (!rt.candidate) return;
        field.input.value = rt.candidate.text;
        clearCandidate();
        field.onEditNotify();
        setStatus({ tone: 'success', text: '已替换为自动生成的主要职责建议，可继续编辑，保存后生效。' });
        field.input.focus();
      },
      onDiscard() {
        clearCandidate();
        setStatus({ tone: 'info', text: '已保留当前手动编辑的主要职责。' });
        field.input.focus();
      },
    });
  };
  const sync = () => {
    const source = generationSource(deps.ctx, deps.isHardChanged());
    field.generateBtn.disabled = rt.busy || deps.ctx.state.busy || !source.canGenerate;
    field.generateBtn.textContent = rt.busy ? '正在生成…' : '自动生成';
    field.generateBtn.setAttribute('aria-busy', String(rt.busy));
    field.availability.hidden = source.canGenerate || rt.busy;
    field.availability.textContent = source.canGenerate ? '' : source.reason;
  };
  const abort = ({ clearNotice = false } = {}) => {
    const wasBusy = rt.busy;
    rt.seq += 1;
    rt.ctrl?.abort();
    rt.ctrl = null;
    rt.busy = false;
    rt.activeSource = null;
    rt.editedDuringRequest = false;
    if (clearNotice || wasBusy) setStatus({});
    if (clearNotice) clearCandidate();
    sync();
  };
  const actions = { sync, setStatus, clearCandidate, showCandidate };
  field.input.oninput = () => {
    if (rt.busy) rt.editedDuringRequest = true;
    field.onEditNotify();
  };
  field.generateBtn.onclick = () => runGenerate(rt, field, deps, actions);
  return {
    sync,
    abort,
    onConnectionChanged() {
      const staleDraft = rt.activeSource?.mode === 'draft'
        && (deps.ctx.state.draftStale || deps.ctx.state.draft?.draftId !== rt.activeSource.draftId);
      const staleSaved = rt.activeSource?.mode === 'saved' && deps.isHardChanged();
      if (staleDraft || staleSaved) {
        abort();
        setStatus({ tone: 'info', text: '连接配置或测试草稿已变更，已取消先前的生成请求。' });
      }
      if (rt.candidate) clearCandidate();
      sync();
    },
  };
}
