import MarkdownIt from 'markdown-it';
import { icon } from './select.js';
import { annotateCitations } from './chat-citation.js';
import { defaultRequestMessage, isRetryableStatus } from './chat-durable.js';
import {
  applyLegacyStep,
  applyProgressFrame,
  createProgressState,
  hydrateTurnProgress,
  resetTurnProgress,
  settleTurnProgress,
} from './chat-progress.js';

export const CHAT_GLYPHS = {
  send: 'M8 13V3.25M3.75 7.5 8 3.25l4.25 4.25',
  stop: 'M4.5 5.75A1.25 1.25 0 0 1 5.75 4.5h4.5A1.25 1.25 0 0 1 11.5 5.75v4.5a1.25 1.25 0 0 1-1.25 1.25h-4.5A1.25 1.25 0 0 1 4.5 10.25Z',
  cancel: 'M4.5 4.5l7 7m0-7-7 7',
  regenerate: 'M12.3 5.3A5 5 0 1 0 12 11m.3-8v2.6H9.7',
  copy: 'M5.5 4V3A1.5 1.5 0 0 1 7 1.5h5.5A1.5 1.5 0 0 1 14 3v6a1.5 1.5 0 0 1-1.5 1.5h-1 ' +
    'M3.5 5.5h5A1.5 1.5 0 0 1 10 7v6a1.5 1.5 0 0 1-1.5 1.5h-5A1.5 1.5 0 0 1 2 13V7a1.5 1.5 0 0 1 1.5-1.5Z',
  edit: 'M2 14l.8-3.6 8.1-8.1a1.6 1.6 0 0 1 2.3 0l.5.5a1.6 1.6 0 0 1 0 2.3l-8.1 8.1L2 14Zm7.2-10 2.8 2.8',
};

const markdown = new MarkdownIt({ html: false, breaks: true, linkify: true });
markdown.validateLink = url => /^https?:\/\//i.test(url);
markdown.renderer.rules.link_open = (tokens, index, options, env, renderer) => {
  tokens[index].attrSet('target', '_blank');
  tokens[index].attrSet('rel', 'noopener');
  return renderer.renderToken(tokens, index, options);
};
markdown.renderer.rules.image = (tokens, index, options, env, renderer) =>
  markdown.utils.escapeHtml(renderer.renderInlineAsText(tokens[index].children, options, env));
for (const rule of ['heading_open', 'heading_close']) {
  markdown.renderer.rules[rule] = (tokens, index, options, env, renderer) => {
    const token = tokens[index];
    token.tag = 'h' + Math.min(6, Number(token.tag.slice(1)) + 2);
    return renderer.renderToken(tokens, index, options);
  };
}

let turnKeySeq = 0;
const CORRECTION_PREFIX_RE = /^更正[:：]?$/u;
const CORRECTING_STATUS = '正在核实并更正回答…';

export function renderMarkdown(content, text, citationStates) {
  content.innerHTML = markdown.render(text);
  annotateCitations(content, citationStates);
  for (const block of content.querySelectorAll('pre, table')) {
    const scroll = document.createElement('div');
    scroll.className = 'chat-answer-scroll';
    scroll.tabIndex = 0;
    scroll.setAttribute('role', 'region');
    scroll.setAttribute('aria-label', block.tagName === 'PRE' ? '代码块' : '表格');
    block.replaceWith(scroll);
    scroll.append(block);
  }
}

export function appendArticle(messagesEl, speaker, text, assistant = false, citationStates) {
  const turn = document.createElement('article');
  const label = document.createElement('h2');
  const content = document.createElement(assistant ? 'div' : 'p');
  label.textContent = speaker;
  if (assistant) {
    content.className = 'chat-answer';
    renderMarkdown(content, text, citationStates);
  } else {
    content.textContent = text;
  }
  turn.append(label, content);
  messagesEl.append(turn);
  return { turn, content };
}

function addActionButton(turn, glyph, label, onClick) {
  const control = document.createElement('button');
  control.type = 'button';
  control.title = label;
  control.setAttribute('aria-label', label);
  control.replaceChildren(icon(CHAT_GLYPHS[glyph], 'action-glyph'));
  control.className = 'message-action';
  control.addEventListener('click', onClick);
  turn.append(control);
  return control;
}

function addCopyButton(turn, label, read, onStatus) {
  return addActionButton(turn, 'copy', label, async () => {
    try {
      await navigator.clipboard.writeText(read());
      onStatus({ status: '已复制', error: '' });
    } catch {
      onStatus({ error: '未能复制，请选择正文后复制。' });
    }
  });
}

export function appendHistoryTurn(messagesEl, question, reply, onStatus, beforeNode = null, citationStates) {
  const user = appendArticle(messagesEl, '你', question);
  addCopyButton(user.turn, '复制问题', () => question, onStatus);
  const answer = appendArticle(messagesEl, '回声', reply, true, citationStates);
  addCopyButton(answer.turn, '复制回答', () => reply, onStatus);
  if (beforeNode) beforeNode.before(user.turn, answer.turn);
}

export function ensureTravelSlot(state) {
  if (!state?.reply?.turn) return null;
  if (state.travelSlot) return state.travelSlot;
  const slot = document.createElement('div');
  slot.className = 'turn-travel-slot';
  state.reply.turn.append(slot);
  state.travelSlot = slot;
  return slot;
}

export function ensureActionSlot(state) {
  if (!state?.reply?.turn) return null;
  if (state.actionSlot) return state.actionSlot;
  const slot = document.createElement('div');
  slot.className = 'turn-action-slot';
  state.reply.turn.append(slot);
  state.actionSlot = slot;
  return slot;
}

export function createLiveTurn(messagesEl, text, {
  onStatus,
  onActionChange,
  requestId = null,
  mode = null,
  travelRequestId = null,
  travelDemo = false,
  actionAvailable = false,
  noRetry = false,
  statusText = '正在等待回答…',
} = {}) {
  const user = appendArticle(messagesEl, '你', text);
  const reply = appendArticle(messagesEl, '回声', '', true);
  if (requestId) {
    user.turn.dataset.requestId = requestId;
    reply.turn.dataset.requestId = requestId;
  }
  const details = document.createElement('details');
  const summary = document.createElement('summary');
  const steps = document.createElement('ol');
  const note = document.createElement('small');
  const footer = document.createElement('div');
  footer.className = 'turn-footer-actions';
  note.setAttribute('role', 'status');
  note.textContent = statusText;
  details.hidden = true;
  details.open = true;
  details.append(summary, steps);
  reply.content.before(details);
  reply.turn.append(note, footer);
  const state = {
    key: `turn-${++turnKeySeq}`,
    id: requestId,
    mode,
    travelRequestId,
    question: text,
    user, reply, details, summary, steps, note, footer, travelSlot: null, actionSlot: null,
    actionAvailable: Boolean(actionAvailable),
    noRetry: Boolean(noRetry),
    progress: createProgressState(),
    body: '',
    pendingPrefix: '',
    withdrawn: false,
    status: 'running',
    retryable: false,
    action: null,
    onActionChange,
  };
  addCopyButton(user.turn, '复制问题', () => text, onStatus);
  state.copy = addCopyButton(reply.turn, '复制回答', () => state.body, onStatus);
  state.copy.hidden = true;
  if (travelDemo && mode === 'travel_draft') ensureTravelSlot(state);
  if (actionAvailable) ensureActionSlot(state);
  return state;
}

export function discardTurnDraft(state, { clearProgress = false } = {}) {
  state.body = '';
  state.citationStates = undefined;
  state.pendingPrefix = '';
  state.reply.content.textContent = '';
  state.copy.hidden = true;
  if (clearProgress || state.progress?.mode !== 'structured') {
    resetTurnProgress(state);
  }
}

function updateTurnAction(state, nextAction) {
  state.action = nextAction;
  state.onActionChange?.(state, nextAction);
}

export function clearTurnRetry(state) {
  if (state?.action?.kind === 'retry-request') updateTurnAction(state, null);
}

export function resetTurnForRunning(state, statusText = '正在等待回答…', { progress = null, clearProgress = true } = {}) {
  discardTurnDraft(state, { clearProgress });
  state.withdrawn = false;
  state.status = 'running';
  state.note.className = '';
  const hydrated = progress ? hydrateTurnProgress(state, progress, { collapse: false }) : false;
  const hasStructured = hydrated || (state.progress?.mode === 'structured' && state.progress.steps.size > 0);
  state.note.textContent = hasStructured ? '' : statusText;
  updateTurnAction(state, null);
}

function showSavedAnswer(state, answer, citationStates) {
  state.withdrawn = false;
  state.body = answer;
  state.citationStates = citationStates;
  renderMarkdown(state.reply.content, answer, citationStates);
  state.copy.hidden = false;
}

export function setTurnOutcome(state, {
  status,
  answer = null,
  citationStates,
  error = null,
  progress = null,
  retryable = isRetryableStatus(status),
  onRetry,
  onRefreshStatus,
  unconfirmed = false,
} = {}) {
  state.status = status;
  if (status === 'completed') {
    state.retryable = false;
    const first = !state.body.trim();
    state.withdrawn = false;
    state.pendingPrefix = '';
    state.note.className = '';
    const hydrated = progress
      ? hydrateTurnProgress(state, progress, { collapse: true, terminalStatus: 'completed' })
      : false;
    if (!hydrated) settleTurnProgress(state, 'completed', { collapse: true });
    if (typeof answer === 'string' && answer.trim()) {
      showSavedAnswer(state, answer, citationStates);
      if (first) state.details.open = false;
      state.note.textContent = '';
    } else {
      state.body = '';
      state.citationStates = undefined;
      state.reply.content.textContent = '';
      state.copy.hidden = true;
      state.note.textContent = defaultRequestMessage('completed', null);
    }
    updateTurnAction(state, null);
    return;
  }
  discardTurnDraft(state);
  const hydrated = progress
    ? hydrateTurnProgress(state, progress, { collapse: !unconfirmed, terminalStatus: unconfirmed ? null : status })
    : false;
  if (!hydrated && !unconfirmed) settleTurnProgress(state, status, { collapse: true });
  if (unconfirmed) {
    state.retryable = false;
    state.note.className = 'turn-note-error';
    state.note.textContent = error || '连接中断，暂无法确认回答状态。';
    updateTurnAction(state, onRefreshStatus
      ? { kind: 'refresh-status', label: '刷新状态', onClick: () => onRefreshStatus(state) }
      : null);
    return;
  }
  if (typeof answer === 'string' && answer.trim()) showSavedAnswer(state, answer, citationStates);
  const allowRetry = Boolean(retryable) && !state.noRetry && state.mode !== 'travel_draft' && !state.travelRequestId;
  state.retryable = allowRetry;
  state.note.className = status === 'failed' ? 'turn-note-error' : 'turn-note-muted';
  state.note.textContent = defaultRequestMessage(status, error, allowRetry);
  const canRetry = allowRetry && Boolean(onRetry);
  updateTurnAction(state, canRetry
    ? { kind: 'retry-request', label: '重新生成', onClick: () => onRetry(state) }
    : null);
}

function applyTurnDraftEvent(state, item) {
  if (state.withdrawn || (item.type !== 'delta' && item.type !== 'correction') || typeof item.text !== 'string') return;
  if (item.type === 'correction' && CORRECTION_PREFIX_RE.test(item.text.trim())) {
    state.body = '';
    state.pendingPrefix = item.text;
    state.reply.content.textContent = '';
    state.copy.hidden = true;
    state.note.className = '';
    state.note.textContent = CORRECTING_STATUS;
    return;
  }
  const first = !state.body.trim();
  if (item.type === 'delta') {
    if (state.pendingPrefix) {
      if (!item.text.trim()) return;
      state.body = state.pendingPrefix + item.text;
      state.pendingPrefix = '';
    } else {
      state.body += item.text;
    }
  } else {
    state.pendingPrefix = '';
    state.body = item.text;
  }
  if (!state.body.trim()) return;
  if (first) state.details.open = false;
  state.note.textContent = '';
  state.copy.hidden = true;
  renderMarkdown(state.reply.content, state.body);
}

export function applyTurnEvent(state, item, callbacks = {}) {
  if (item.type === 'start') {
    if (item.id) {
      state.id = item.id;
      state.user.turn.dataset.requestId = item.id;
      state.reply.turn.dataset.requestId = item.id;
    }
    return;
  }
  if (item.type === 'progress') {
    applyProgressFrame(state, item);
    return;
  }
  if (item.type === 'step') {
    applyLegacyStep(state, item.text);
    return;
  }
  if (item.type === 'replace') {
    discardTurnDraft(state);
    settleTurnProgress(state, 'revoked', { collapse: true });
    state.withdrawn = true;
    state.note.className = 'turn-note-error';
    state.note.textContent = typeof item.text === 'string' && item.text.trim()
      ? item.text
      : '回答未通过安全复核，已撤回。';
    return;
  }
  if (item.type === 'error') {
    if (typeof item.travelRequestId === 'string' && item.travelRequestId.trim()) {
      state.travelRequestId = item.travelRequestId.trim();
    }
    const status = item.status || 'failed';
    const retryable = item.retryable === false || state.noRetry
      ? false
      : (!state.travelRequestId && state.mode !== 'travel_draft' && isRetryableStatus(status));
    setTurnOutcome(state, { status, error: item.message, retryable, onRetry: callbacks.onRetry });
    return;
  }
  if (item.type === 'done') {
    if (typeof item.travelRequestId === 'string' && item.travelRequestId.trim()) {
      state.travelRequestId = item.travelRequestId.trim();
    }
    if (item.action && typeof item.action === 'object' && !Array.isArray(item.action)) {
      state.actionAvailable = true;
      state.retryable = false;
      clearTurnRetry(state);
      ensureActionSlot(state);
    }
    if (typeof item.answer !== 'string') {
      const retryable = !state.noRetry && !state.travelRequestId && state.mode !== 'travel_draft';
      setTurnOutcome(state, { status: 'failed', error: '未收到完整回答。', retryable, onRetry: callbacks.onRetry });
      return;
    }
    setTurnOutcome(state, { status: 'completed', answer: item.answer, citationStates: item.citationStates });
    return;
  }
  applyTurnDraftEvent(state, item);
}

function renderRequestEntry(messagesEl, req, { onStatus, onRetry, onActionChange, travelDemo = false }) {
  const isRunning = req.status === 'running';
  const mode = req.mode || null;
  const travelRequestId = typeof req.travelRequestId === 'string' && req.travelRequestId.trim()
    ? req.travelRequestId.trim()
    : null;
  const turn = createLiveTurn(messagesEl, req.question, {
    onStatus,
    onActionChange,
    requestId: req.id,
    mode,
    travelRequestId,
    travelDemo,
    actionAvailable: Boolean(req.actionAvailable),
    statusText: isRunning ? '正在后台生成回答…' : '',
  });
  if (isRunning) {
    if (hydrateTurnProgress(turn, req.progress, { collapse: false })) {
      turn.note.textContent = '';
    }
    return { turn, running: { turn, request: req } };
  }
  const retryable = req.retryable === false
    ? false
    : (typeof req.retryable === 'boolean'
      ? req.retryable && mode !== 'travel_draft' && !travelRequestId
      : mode !== 'travel_draft' && !travelRequestId && isRetryableStatus(req.status));
  setTurnOutcome(turn, {
    status: req.status,
    answer: req.answer,
    citationStates: req.citationStates,
    error: req.error,
    progress: req.progress,
    retryable,
    onRetry,
  });
  return { turn, running: null };
}

export function renderDurableHistory(messagesEl, { history = [], requests = [], order = null }, callbacks = {}) {
  const travelDemo = callbacks.travelDemo === true;
  let runningTurn = null;
  let totalCount = 0;
  const seenHistory = new Set();
  const seenRequests = new Set();
  const turnsById = new Map();
  const travelIds = new Set();
  const linkedTravelIds = new Set();
  const actionIds = new Set();
  const requestById = new Map(requests.map(req => [req.id, req]));

  const emitHistory = index => {
    if (seenHistory.has(index) || !history[index]) return;
    seenHistory.add(index);
    const { question, reply, citationStates } = history[index];
    appendHistoryTurn(messagesEl, question, reply, callbacks.onStatus, null, citationStates);
    totalCount += 1;
  };
  const emitRequest = req => {
    if (!req || seenRequests.has(req.id)) return;
    seenRequests.add(req.id);
    const { turn, running } = renderRequestEntry(messagesEl, req, { ...callbacks, travelDemo });
    turnsById.set(req.id, turn);
    if (running) runningTurn = running;
    if (travelDemo && req.mode === 'travel_draft') travelIds.add(req.id);
    if (turn.travelRequestId) linkedTravelIds.add(turn.travelRequestId);
    if (req.actionAvailable) actionIds.add(req.id);
    totalCount += 1;
  };

  if (Array.isArray(order) && order.length) {
    for (const entry of order) {
      if (entry.kind === 'history') emitHistory(entry.index);
      else if (entry.kind === 'request') emitRequest(requestById.get(entry.id));
    }
  }
  for (let i = 0; i < history.length; i += 1) emitHistory(i);
  for (const req of requests) emitRequest(req);
  for (const linkedId of linkedTravelIds) {
    const target = turnsById.get(linkedId);
    if (!target) continue;
    target.mode = 'travel_draft';
    target.retryable = false;
    if (travelDemo) ensureTravelSlot(target);
    clearTurnRetry(target);
    if (travelDemo) travelIds.add(linkedId);
  }
  const travelTurns = travelDemo ? [...travelIds].map(id => turnsById.get(id)).filter(Boolean) : [];
  const actionTurns = [...actionIds].map(id => turnsById.get(id)).filter(Boolean);
  return { runningTurn, totalCount, travelTurns, actionTurns };
}
