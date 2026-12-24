const VALID_KINDS = new Set([
  'generation', 'local_tool', 'external_tool', 'external_retry', 'retrieval', 'search', 'review',
]);

const TOOL_OR_SEARCH_KINDS = new Set([
  'local_tool', 'external_tool', 'external_retry', 'search',
]);

const VALID_STATUSES = new Set([
  'running', 'completed', 'failed', 'cancelled', 'revoked', 'interrupted',
]);

const KIND_LABELS = {
  generation: '生成回答',
  local_tool: '使用本地工具',
  external_tool: '查询外部工具',
  external_retry: '重试外部查询',
  retrieval: '检索知识库',
  search: '搜索网页',
  review: '审核回复',
};

const SAFE_CODE_RE = /^[a-z][a-z0-9_]{0,31}$/u;
const SAFE_PUBLIC_LABEL_RE = /^[\p{Script=Han}][\p{Script=Han}、·]{1,23}$/u;

const STATUS_LABELS = {
  running: '进行中',
  completed: '已完成',
  failed: '失败',
  cancelled: '已停止',
  revoked: '已撤回',
  interrupted: '已中断',
};

function safeCode(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return SAFE_CODE_RE.test(text) ? text : null;
}

function safePublicLabel(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return SAFE_PUBLIC_LABEL_RE.test(text) ? text : null;
}

export function createProgressState() {
  return { mode: 'none', attempt: null, terminalStatus: null, steps: new Map() };
}

export function cloneProgressSnapshot(progress) {
  if (!progress || progress.mode !== 'structured' || !progress.steps?.size) return null;
  return {
    attempt: progress.attempt,
    steps: [...progress.steps.values()].map(step => ({ ...step })),
  };
}

export function stepLabel(step) {
  if (step && TOOL_OR_SEARCH_KINDS.has(step.kind)) {
    const hint = safeCode(step.displayHint);
    const label = hint ? safePublicLabel(step.displayLabel) : null;
    if (label) return label;
  }
  return Object.hasOwn(KIND_LABELS, step?.kind) ? KIND_LABELS[step.kind] : '处理中';
}

export function stepStatusLabel(status) {
  return Object.hasOwn(STATUS_LABELS, status) ? STATUS_LABELS[status] : '';
}

export function stepFailureLabel(step) {
  if (!step || step.status !== 'failed' || !TOOL_OR_SEARCH_KINDS.has(step.kind)) return '';
  const reason = safeCode(step.failureReason);
  return (reason && safePublicLabel(step.failureLabel)) || '';
}

export function formatStepDuration(step) {
  if (!step || step.status === 'running') return '';
  if (!Number.isSafeInteger(step.durationMs) || step.durationMs < 0) return '';
  if (step.durationMs < 1000) return `${step.durationMs} ms`;
  const seconds = step.durationMs / 1000;
  return `${seconds.toFixed(seconds >= 10 ? 1 : 2)} s`;
}

function sanitizeDisplay(raw) {
  if (!TOOL_OR_SEARCH_KINDS.has(raw.kind)) {
    return { displayHint: null, displayLabel: null };
  }
  const displayHint = safeCode(raw.displayHint);
  const displayLabel = displayHint ? safePublicLabel(raw.displayLabel) : null;
  if (!displayHint || !displayLabel) {
    return { displayHint: null, displayLabel: null };
  }
  return { displayHint, displayLabel };
}

function sanitizeFailure(raw) {
  if (raw.status !== 'failed' || !TOOL_OR_SEARCH_KINDS.has(raw.kind)) {
    return { failureReason: null, failureLabel: null };
  }
  const failureReason = safeCode(raw.failureReason);
  const failureLabel = failureReason ? safePublicLabel(raw.failureLabel) : null;
  if (!failureReason || !failureLabel) {
    return { failureReason: null, failureLabel: null };
  }
  return { failureReason, failureLabel };
}

function sanitizeStep(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id || !VALID_KINDS.has(raw.kind) || !VALID_STATUSES.has(raw.status)) return null;
  const durationMs = raw.status !== 'running' && Number.isSafeInteger(raw.durationMs) && raw.durationMs >= 0
    ? raw.durationMs
    : null;
  return {
    id,
    kind: raw.kind,
    status: raw.status,
    durationMs,
    ...sanitizeDisplay(raw),
    ...sanitizeFailure(raw),
  };
}

function summaryDescriptor(steps, terminalStatus = null) {
  const running = steps.filter(step => step.status === 'running');
  if (running.length) {
    const active = running.at(-1);
    return {
      state: 'running',
      title: `正在${stepLabel(active)}`,
      meta: `共 ${steps.length} 步`,
    };
  }
  const has = status => steps.some(step => step.status === status);
  if (terminalStatus === 'revoked' || has('revoked')) {
    return { state: 'revoked', title: '执行过程（部分已撤回）', meta: `共 ${steps.length} 步` };
  }
  if (terminalStatus === 'cancelled' || has('cancelled')) {
    return { state: 'cancelled', title: '执行过程（已停止）', meta: `共 ${steps.length} 步` };
  }
  if (terminalStatus === 'interrupted' || has('interrupted')) {
    return { state: 'interrupted', title: '执行过程（已中断）', meta: `共 ${steps.length} 步` };
  }
  if (terminalStatus === 'completed') {
    return { state: 'completed', title: '已完成处理', meta: `共 ${steps.length} 步` };
  }
  if (terminalStatus === 'failed') {
    return {
      state: 'failed',
      title: has('failed') ? '执行过程（含失败步骤）' : '执行过程（未完成）',
      meta: `共 ${steps.length} 步`,
    };
  }
  return { state: 'running', title: '正在处理', meta: `共 ${steps.length} 步` };
}

function buildStepItem(step) {
  const li = document.createElement('li');
  li.className = 'turn-progress-step';
  li.dataset.stepId = step.id;
  li.dataset.kind = step.kind;
  li.dataset.status = step.status;

  const dot = document.createElement('span');
  dot.className = 'turn-progress-dot';
  dot.setAttribute('aria-hidden', 'true');

  const main = document.createElement('span');
  main.className = 'turn-progress-main';

  const label = document.createElement('span');
  label.className = 'turn-progress-label';
  label.textContent = stepLabel(step);
  main.append(label);

  const reason = stepFailureLabel(step);
  if (reason) {
    li.dataset.failureReason = step.failureReason;
    const reasonEl = document.createElement('span');
    reasonEl.className = 'turn-progress-reason';
    reasonEl.textContent = reason;
    main.append(reasonEl);
  }

  const status = document.createElement('span');
  status.className = 'turn-progress-state';
  status.textContent = stepStatusLabel(step.status);

  li.append(dot, main, status);
  const duration = formatStepDuration(step);
  if (duration) {
    const time = document.createElement('span');
    time.className = 'turn-progress-time';
    time.textContent = duration;
    li.append(time);
  }
  return li;
}

function renderStructuredProgress(state) {
  const list = [...state.progress.steps.values()];
  if (!list.length) {
    state.details.hidden = true;
    state.summary.replaceChildren();
    state.steps.replaceChildren();
    return;
  }
  const desc = summaryDescriptor(list, state.progress.terminalStatus);
  state.details.className = 'turn-progress';
  state.details.dataset.progressMode = 'structured';
  state.details.dataset.progressState = desc.state;
  state.details.hidden = false;

  const indicator = document.createElement('span');
  indicator.className = 'turn-progress-indicator';
  indicator.setAttribute('aria-hidden', 'true');
  const title = document.createElement('span');
  title.className = 'turn-progress-title';
  title.textContent = desc.title;
  const meta = document.createElement('span');
  meta.className = 'turn-progress-meta';
  meta.textContent = desc.meta;

  state.summary.className = 'turn-progress-summary';
  state.summary.replaceChildren(indicator, title, meta);
  state.steps.className = 'turn-progress-list';
  state.steps.replaceChildren(...list.map(buildStepItem));
}

export function resetTurnProgress(state) {
  state.progress = createProgressState();
  state.details.className = '';
  delete state.details.dataset.progressMode;
  delete state.details.dataset.progressState;
  state.details.hidden = true;
  state.details.open = true;
  state.summary.className = '';
  state.summary.replaceChildren();
  state.steps.className = '';
  state.steps.replaceChildren();
}

export function applyProgressFrame(state, frame) {
  const attempt = frame?.attempt;
  if (!Number.isSafeInteger(attempt) || attempt < 1) return false;
  const step = sanitizeStep(frame?.step);
  if (!step) return false;
  if (state.progress.mode === 'structured' && state.progress.attempt !== null && attempt < state.progress.attempt) {
    return false;
  }
  if (state.progress.mode !== 'structured' || state.progress.attempt !== attempt) {
    state.progress = { mode: 'structured', attempt, terminalStatus: null, steps: new Map() };
    state.details.open = true;
  }
  const existing = state.progress.steps.get(step.id);
  if (existing && existing.status !== 'running' && step.status === 'running') {
    return false;
  }
  state.progress.steps.set(step.id, step);
  renderStructuredProgress(state);
  if (step.status === 'running') state.note.textContent = '';
  return true;
}

function settledStepStatus(terminalStatus) {
  if (terminalStatus === 'completed') return 'interrupted';
  if (['cancelled', 'interrupted', 'revoked'].includes(terminalStatus)) {
    return terminalStatus;
  }
  return 'failed';
}

export function hydrateTurnProgress(state, progress, { collapse = false, terminalStatus = null } = {}) {
  if (!progress || typeof progress !== 'object' || !Array.isArray(progress.steps) || !progress.steps.length) {
    return false;
  }
  const attempt = Number.isSafeInteger(progress.attempt) && progress.attempt >= 1 ? progress.attempt : null;
  if (state.progress.mode === 'structured' && state.progress.attempt !== null && attempt !== null && attempt < state.progress.attempt) {
    return false;
  }
  const nextSteps = new Map();
  for (const raw of progress.steps) {
    const clean = sanitizeStep(raw);
    if (!clean) continue;
    if (terminalStatus && clean.status === 'running') {
      clean.status = settledStepStatus(terminalStatus);
      clean.durationMs = null;
    }
    nextSteps.set(clean.id, clean);
  }
  if (!nextSteps.size) return false;
  state.progress = {
    mode: 'structured',
    attempt: attempt ?? state.progress.attempt,
    terminalStatus,
    steps: nextSteps,
  };
  renderStructuredProgress(state);
  state.details.open = !collapse;
  return true;
}

export function settleTurnProgress(state, terminalStatus, { collapse = true } = {}) {
  if (state.progress?.mode !== 'structured' || !state.progress.steps.size) return false;
  const effectiveTerminal = state.progress.terminalStatus === 'revoked' && terminalStatus === 'failed'
    ? 'revoked'
    : terminalStatus;
  const fallback = settledStepStatus(effectiveTerminal);
  for (const [id, step] of state.progress.steps.entries()) {
    if (step.status === 'running') {
      state.progress.steps.set(id, {
        ...step,
        status: fallback,
        durationMs: null,
        failureReason: null,
        failureLabel: null,
      });
    }
  }
  state.progress.terminalStatus = effectiveTerminal;
  renderStructuredProgress(state);
  if (collapse) state.details.open = false;
  return true;
}

export function applyLegacyStep(state, text) {
  if (state.withdrawn || typeof text !== 'string') return;
  if (state.progress.mode === 'structured') return;
  state.progress.mode = 'legacy';
  const entry = document.createElement('li');
  entry.textContent = text;
  state.steps.append(entry);
  state.summary.textContent = `查看过程 · ${state.steps.children.length} 步`;
  state.details.hidden = false;
  state.note.textContent = '';
}
