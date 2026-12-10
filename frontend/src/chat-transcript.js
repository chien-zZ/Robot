import MarkdownIt from 'markdown-it';
import { icon } from './select.js';
import { defaultRequestMessage, isRetryableStatus } from './chat-durable.js';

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

export function renderMarkdown(content, text) {
  content.innerHTML = markdown.render(text);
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

export function appendArticle(messagesEl, speaker, text, assistant = false) {
  const turn = document.createElement('article');
  const label = document.createElement('h2');
  const content = document.createElement(assistant ? 'div' : 'p');
  label.textContent = speaker;
  if (assistant) {
    content.className = 'chat-answer';
    renderMarkdown(content, text);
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

export function appendHistoryTurn(messagesEl, question, reply, onStatus, beforeNode = null) {
  const user = appendArticle(messagesEl, '你', question);
  addCopyButton(user.turn, '复制问题', () => question, onStatus);
  const answer = appendArticle(messagesEl, '回声', reply, true);
  addCopyButton(answer.turn, '复制回答', () => reply, onStatus);
  if (beforeNode) beforeNode.before(user.turn, answer.turn);
}

export function createLiveTurn(messagesEl, text, {
  onStatus,
  onActionChange,
  requestId = null,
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
    question: text,
    user, reply, details, summary, steps, note, footer,
    body: '',
    withdrawn: false,
    status: 'running',
    action: null,
    onActionChange,
  };
  addCopyButton(user.turn, '复制问题', () => text, onStatus);
  state.copy = addCopyButton(reply.turn, '复制回答', () => state.body, onStatus);
  state.copy.hidden = true;
  return state;
}

export function discardTurnDraft(state) {
  state.body = '';
  state.reply.content.textContent = '';
  state.copy.hidden = true;
  state.details.hidden = true;
  state.steps.textContent = '';
  state.summary.textContent = '';
}

function updateTurnAction(state, nextAction) {
  state.action = nextAction;
  state.onActionChange?.(state, nextAction);
}

export function resetTurnForRunning(state, statusText = '正在等待回答…') {
  discardTurnDraft(state);
  state.withdrawn = false;
  state.status = 'running';
  state.note.className = '';
  state.note.textContent = statusText;
  updateTurnAction(state, null);
}

export function setTurnOutcome(state, {
  status,
  answer = null,
  error = null,
  retryable = isRetryableStatus(status),
  onRetry,
  onRefreshStatus,
  unconfirmed = false,
} = {}) {
  state.status = status;
  if (status === 'completed') {
    state.withdrawn = false;
    state.note.className = '';
    if (typeof answer === 'string' && answer.trim()) {
      state.body = answer;
      renderMarkdown(state.reply.content, answer);
      state.copy.hidden = false;
      state.note.textContent = '';
    } else {
      state.body = '';
      state.reply.content.textContent = '';
      state.copy.hidden = true;
      state.note.textContent = defaultRequestMessage('completed', null);
    }
    updateTurnAction(state, null);
    return;
  }
  discardTurnDraft(state);
  if (unconfirmed) {
    state.note.className = 'turn-note-error';
    state.note.textContent = error || '连接中断，暂无法确认回答状态。';
    updateTurnAction(state, onRefreshStatus
      ? { kind: 'refresh-status', label: '刷新状态', onClick: () => onRefreshStatus(state) }
      : null);
    return;
  }
  state.note.className = status === 'failed' ? 'turn-note-error' : 'turn-note-muted';
  state.note.textContent = defaultRequestMessage(status, error);
  updateTurnAction(state, retryable && onRetry
    ? { kind: 'retry-request', label: '重新生成', onClick: () => onRetry(state) }
    : null);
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
  if (item.type === 'step') {
    if (state.withdrawn) return;
    const entry = document.createElement('li');
    entry.textContent = item.text;
    state.steps.append(entry);
    state.summary.textContent = `查看过程 · ${state.steps.children.length} 步`;
    state.details.hidden = false;
    state.note.textContent = '';
    return;
  }
  if (item.type === 'replace') {
    discardTurnDraft(state);
    state.withdrawn = true;
    state.note.className = 'turn-note-error';
    state.note.textContent = typeof item.text === 'string' && item.text.trim()
      ? item.text
      : '回答未通过安全复核，已撤回。';
    return;
  }
  if (item.type === 'error') {
    const status = item.status || 'failed';
    setTurnOutcome(state, { status, error: item.message, retryable: isRetryableStatus(status), onRetry: callbacks.onRetry });
    return;
  }
  if (item.type === 'done') {
    if (typeof item.answer !== 'string') {
      setTurnOutcome(state, { status: 'failed', error: '未收到完整回答。', retryable: true, onRetry: callbacks.onRetry });
      return;
    }
    setTurnOutcome(state, { status: 'completed', answer: item.answer });
    return;
  }
  if (state.withdrawn || (item.type !== 'delta' && item.type !== 'correction') || typeof item.text !== 'string') return;
  const first = !state.body.trim();
  state.body = item.type === 'delta' ? state.body + item.text : item.text;
  if (!state.body.trim()) return;
  if (first) state.details.open = false;
  state.note.textContent = '';
  state.copy.hidden = true;
  renderMarkdown(state.reply.content, state.body);
}

function renderRequestEntry(messagesEl, req, { onStatus, onRetry, onActionChange }) {
  const isRunning = req.status === 'running';
  const turn = createLiveTurn(messagesEl, req.question, {
    onStatus,
    onActionChange,
    requestId: req.id,
    statusText: isRunning ? '正在后台生成回答…' : '',
  });
  if (isRunning) return { turn, request: req };
  setTurnOutcome(turn, {
    status: req.status,
    answer: req.answer,
    error: req.error,
    retryable: isRetryableStatus(req.status),
    onRetry,
  });
  return null;
}

export function renderDurableHistory(messagesEl, { history = [], requests = [], order = null }, callbacks = {}) {
  let runningTurn = null;
  let totalCount = 0;
  const seenHistory = new Set();
  const seenRequests = new Set();
  const requestById = new Map(requests.map(req => [req.id, req]));

  const emitHistory = index => {
    if (seenHistory.has(index) || !history[index]) return;
    seenHistory.add(index);
    appendHistoryTurn(messagesEl, history[index].question, history[index].reply, callbacks.onStatus);
    totalCount += 1;
  };
  const emitRequest = req => {
    if (!req || seenRequests.has(req.id)) return;
    seenRequests.add(req.id);
    const active = renderRequestEntry(messagesEl, req, callbacks);
    if (active) runningTurn = active;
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
  return { runningTurn, totalCount };
}
