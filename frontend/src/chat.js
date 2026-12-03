import React from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import MarkdownIt from 'markdown-it';
import { icon } from './select.js';
import { EchoChatWidgets } from './chat-ui.jsx';

const messages = document.querySelector('#messages');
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

function append(speaker, text, assistant = false) {
  const turn = document.createElement('article');
  const label = document.createElement('h2');
  const content = document.createElement(assistant ? 'div' : 'p');
  label.textContent = speaker;
  if (assistant) {
    content.className = 'chat-answer';
    render(content, text);
  } else content.textContent = text;
  turn.append(label, content);
  messages.append(turn);
  return { turn, content };
}

function render(content, text) {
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

const glyphs = {
  send: 'M8 13V3.25M3.75 7.5 8 3.25l4.25 4.25',
  stop: 'M4.5 5.75A1.25 1.25 0 0 1 5.75 4.5h4.5A1.25 1.25 0 0 1 11.5 5.75v4.5a1.25 1.25 0 0 1-1.25 1.25h-4.5A1.25 1.25 0 0 1 4.5 10.25Z',
  cancel: 'M4.5 4.5l7 7m0-7-7 7',
  regenerate: 'M12.3 5.3A5 5 0 1 0 12 11m.3-8v2.6H9.7',
  copy: 'M5.5 4V3A1.5 1.5 0 0 1 7 1.5h5.5A1.5 1.5 0 0 1 14 3v6a1.5 1.5 0 0 1-1.5 1.5h-1 ' +
    'M3.5 5.5h5A1.5 1.5 0 0 1 10 7v6a1.5 1.5 0 0 1-1.5 1.5h-5A1.5 1.5 0 0 1 2 13V7a1.5 1.5 0 0 1 1.5-1.5Z',
  edit: 'M2 14l.8-3.6 8.1-8.1a1.6 1.6 0 0 1 2.3 0l.5.5a1.6 1.6 0 0 1 0 2.3l-8.1 8.1L2 14Zm7.2-10 2.8 2.8',
};

function setActionIcon(control, glyph, label) {
  control.title = label;
  control.setAttribute('aria-label', label);
  control.replaceChildren(icon(glyphs[glyph], 'action-glyph'));
}

function button(turn, glyph, label, onClick) {
  const control = document.createElement('button');
  control.type = 'button';
  setActionIcon(control, glyph, label);
  control.className = 'message-action';
  control.addEventListener('click', onClick);
  turn.append(control);
  return control;
}

function copy(turn, label, read) {
  return button(turn, 'copy', label, async () => {
    try { await navigator.clipboard.writeText(read()); syncUi({ status: '已复制', error: '' }); }
    catch { syncUi({ error: '未能复制，请选择正文后复制。' }); }
  });
}

let active, latest, editing, draft;
const uiState = { input: '', busy: false, editing: false, showEmpty: true, status: '', error: '' };
const root = createRoot(document.querySelector('#chat-bridge'));
const composerHost = document.querySelector('#composer-root');
const focusQuestion = () => document.querySelector('#question')?.focus();

function syncUi(patch = {}) {
  Object.assign(uiState, patch);
  flushSync(() => root.render(React.createElement(EchoChatWidgets, {
    messagesEl: messages,
    composerEl: composerHost,
    glyphs,
    state: { ...uiState },
    onSubmit: submitQuestion,
    onCancel: stopGeneration,
    onCancelEdit: cancelEdit,
    onChangeInput: (val, focus) => { syncUi({ input: val }); if (focus) focusQuestion(); },
  })));
}

function resetComposer() {
  active = editing = undefined;
  if (latest) latest.edit.disabled = false;
  syncUi({ busy: false, editing: false, status: '' });
}

function cancelEdit() {
  const value = draft;
  resetComposer();
  syncUi({ input: value });
  focusQuestion();
}

function stopGeneration() {
  active.controller.abort();
  active.note.textContent = '已停止生成';
  resetComposer();
  focusQuestion();
}

function newTurn(text) {
  const user = append('你', text);
  const reply = append('回声', '', true);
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
  copy(user.turn, '复制问题', () => text);
  state.copy = copy(reply.turn, '复制回答', () => state.body);
  state.copy.hidden = true;
  state.edit = button(user.turn, 'edit', '编辑问题', () => {
    if (active || editing) return;
    editing = state;
    draft = uiState.input;
    syncUi({ input: text, editing: true, status: '编辑后重新发送，不会撤销此前已执行的操作。', error: '' });
    focusQuestion();
  });
  state.edit.disabled = true;
  return state;
}

function update(state, item) {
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
  render(state.reply.content, state.body);
}

async function receive(response, state) {
  if (!response.ok) throw Error((await response.json()).message || '服务暂时不可用。');
  if (!response.headers?.get('content-type')?.includes('application/x-ndjson')) {
    const result = await response.json();
    if (active === state) update(state, { ...result, type: 'done' });
    return;
  }
  let pending = '';
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    pending += chunk;
    let end;
    while ((end = pending.indexOf('\n')) >= 0) {
      if (active !== state) return;
      const item = JSON.parse(pending.slice(0, end));
      pending = pending.slice(end + 1);
      const following = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 48;
      update(state, item);
      if (following) messages.scrollTop = messages.scrollHeight;
      if (item.type === 'done') return;
    }
  }
  throw Error('连接中断，回答未完成。');
}

const shownReminders = new Set();
async function checkReminders() {
  try {
    const response = await fetch('/api/chat');
    if (!response.ok) return;
    const { reminders = [] } = await response.json();
    for (const reminder of reminders) {
      if (shownReminders.has(reminder.code)) continue;
      shownReminders.add(reminder.code);
      const following = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 48;
      if (uiState.showEmpty) syncUi({ showEmpty: false });
      append('提醒', reminder.text, true);
      if (following) messages.scrollTop = messages.scrollHeight;
    }
  } catch {
    // The next poll also retrieves deliveries received while this page was disconnected.
  }
}

setInterval(checkReminders, 2000);

async function submitQuestion() {
  const text = (uiState.input || document.querySelector('#question')?.value || '').trim();
  if (!text || active) return;
  const revises = editing?.id;
  if (editing) { editing.user.turn.remove(); editing.reply.turn.remove(); }
  latest?.edit.remove();
  if (uiState.showEmpty) syncUi({ showEmpty: false });
  const state = newTurn(text);
  state.id = revises;
  latest = active = state;
  editing = undefined;
  syncUi({ input: '', busy: true, editing: false, error: '', status: '' });
  messages.scrollTop = messages.scrollHeight;
  try {
    const response = await fetch('/api/chat', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
      body: JSON.stringify({ question: text, revises }), signal: state.controller.signal,
    });
    await receive(response, state);
  } catch (failure) {
    if (active !== state || state.withdrawn) return;
    state.note.textContent = failure instanceof TypeError || failure instanceof SyntaxError ? '连接中断，回答未完成。' : failure.message;
  } finally {
    if (active === state) resetComposer();
  }
}

syncUi();
