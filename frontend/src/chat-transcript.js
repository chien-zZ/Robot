import MarkdownIt from 'markdown-it';
import { icon } from './select.js';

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

export function createLiveTurn(messagesEl, text, { onStatus, onRequestEdit }) {
  const user = appendArticle(messagesEl, '你', text);
  const reply = appendArticle(messagesEl, '回声', '', true);
  const details = document.createElement('details');
  const summary = document.createElement('summary');
  const steps = document.createElement('ol');
  const note = document.createElement('small');
  note.setAttribute('role', 'status');
  note.textContent = '正在等待回答…';
  details.hidden = details.open = true;
  details.append(summary, steps);
  reply.content.before(details);
  reply.turn.append(note);
  const state = { user, reply, details, summary, steps, note, body: '', controller: new AbortController() };
  addCopyButton(user.turn, '复制问题', () => text, onStatus);
  state.copy = addCopyButton(reply.turn, '复制回答', () => state.body, onStatus);
  state.copy.hidden = true;
  state.edit = addActionButton(user.turn, 'edit', '编辑问题', () => onRequestEdit(state, text));
  state.edit.disabled = true;
  return state;
}

export function applyTurnEvent(state, item) {
  if (state.withdrawn && item.type !== 'error') return;
  if (item.type === 'start') state.id = item.id;
  if (item.type === 'step') {
    const entry = document.createElement('li');
    entry.textContent = item.text;
    state.steps.append(entry);
    state.summary.textContent = `查看过程 · ${state.steps.children.length} 步`;
    state.details.hidden = false;
    state.note.textContent = '';
  }
  if (item.type === 'error') throw Error(item.message);
  if (!['delta', 'correction', 'replace', 'done'].includes(item.type)) return;
  const text = item.type === 'done' ? item.answer : item.text;
  if (typeof text !== 'string') throw Error('未收到完整回答。');
  const first = !state.body.trim();
  state.body = item.type === 'delta' ? state.body + text : text;
  if (!state.body.trim()) return;
  if (first) state.details.open = false;
  state.note.textContent = '';
  state.withdrawn = item.type === 'replace';
  state.copy.hidden = state.withdrawn;
  renderMarkdown(state.reply.content, state.body);
}

export async function receiveTurnResponse(response, state, messagesEl, isStillActive) {
  if (!response.ok) {
    let message = '服务暂时不可用。';
    try { message = (await response.json())?.message || message; } catch { /* ignore */ }
    throw Error(message);
  }
  if (!response.headers?.get('content-type')?.includes('application/x-ndjson')) {
    const result = await response.json();
    if (isStillActive()) applyTurnEvent(state, { ...result, type: 'done' });
    return;
  }
  let pending = '';
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    pending += chunk;
    let end;
    while ((end = pending.indexOf('\n')) >= 0) {
      if (!isStillActive()) return;
      const item = JSON.parse(pending.slice(0, end));
      pending = pending.slice(end + 1);
      const following = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 48;
      applyTurnEvent(state, item);
      if (following) messagesEl.scrollTop = messagesEl.scrollHeight;
      if (item.type === 'done') return;
    }
  }
  throw Error('连接中断，回答未完成。');
}
