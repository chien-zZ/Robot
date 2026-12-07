import React from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import MarkdownIt from 'markdown-it';
import { createSessionGate, logoutSession, mountAccountBar, navigateExternal } from './auth.js';
import { requestJson } from './http.js';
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
let sessionEpoch = 0, historyReqId = 0, historyController = null;
const uiState = {
  input: '', busy: false, editing: false, showEmpty: false, hasTurns: false,
  historyState: 'idle', historyError: '', status: '', error: '',
};
const root = createRoot(document.querySelector('#chat-bridge'));
const composerHost = document.querySelector('#composer-root');
const showcaseHeaderHost = document.querySelector('#showcase-header-root');
const showcaseOverlayHost = document.querySelector('#showcase-root');
const focusQuestion = () => document.querySelector('#question')?.focus();

function syncUi(patch = {}) {
  Object.assign(uiState, patch);
  flushSync(() => root.render(React.createElement(EchoChatWidgets, {
    messagesEl: messages,
    composerEl: composerHost,
    headerEl: showcaseHeaderHost,
    overlayEl: showcaseOverlayHost,
    glyphs,
    state: { ...uiState },
    onSubmit: submitQuestion,
    onCancel: stopGeneration,
    onCancelEdit: cancelEdit,
    onRetryHistory: () => loadHistory(),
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

const chatMain = document.querySelector('main.chat');
const loginHost = document.querySelector('#login');
const accountHost = document.querySelector('#chat-account-root');
let currentAccount = null, reminderTimer;
const shownReminders = new Set();

function resetSessionState() {
  sessionEpoch += 1;
  historyReqId += 1;
  historyController?.abort();
  historyController = null;
  active?.controller.abort();
  shownReminders.clear();
  latest = active = editing = draft = undefined;
  syncUi({
    input: '', busy: false, editing: false, showEmpty: false, hasTurns: false,
    historyState: 'idle', historyError: '', status: '', error: '',
  });
  messages.replaceChildren();
}

function appendHistoryTurn(question, reply, beforeNode = null) {
  const user = append('你', question);
  copy(user.turn, '复制问题', () => question);
  const answer = append('回声', reply, true);
  copy(answer.turn, '复制回答', () => reply);
  if (beforeNode) beforeNode.before(user.turn, answer.turn);
}

function parseHistory(data) {
  const list = data?.history;
  const valid = Array.isArray(list) && list.every(
    item => item && typeof item.question === 'string' && typeof item.reply === 'string',
  );
  if (!valid) throw Error('历史对话返回格式异常，请稍后重试。');
  return list;
}

async function loadHistory(epoch = sessionEpoch) {
  if (!currentAccount || epoch !== sessionEpoch) return;
  historyController?.abort();
  const controller = new AbortController();
  historyController = controller;
  const reqId = ++historyReqId;
  syncUi({ historyState: 'loading', historyError: '', showEmpty: false });
  try {
    const data = await requestJson('/api/chat/history', { signal: controller.signal });
    if (epoch !== sessionEpoch || reqId !== historyReqId) return;
    historyController = null;
    const turns = parseHistory(data);
    const firstExisting = messages.querySelector('article');
    for (const { question, reply } of turns) appendHistoryTurn(question, reply, firstExisting);
    const populated = Boolean(turns.length || firstExisting);
    syncUi({
      historyState: turns.length ? 'ready' : 'empty',
      historyError: '',
      hasTurns: populated,
      showEmpty: !populated,
    });
    if (turns.length && !firstExisting) messages.scrollTop = messages.scrollHeight;
  } catch (failure) {
    if (epoch !== sessionEpoch || reqId !== historyReqId) return;
    historyController = null;
    if (failure.status === 401) return leaveChat({ error: '登录会话已过期，请重新登录。' });
    const forbidden = failure.status === 403;
    const fallback = forbidden ? '当前账号无权查看历史对话。' : '历史对话加载失败，请稍后重试。';
    const message = failure.message || fallback;
    if (messages.querySelector('article')) {
      return syncUi({ historyState: 'idle', historyError: '', error: message });
    }
    syncUi({ historyState: forbidden ? 'forbidden' : 'error', historyError: message, showEmpty: false });
  }
}

function leaveChat(opts) {
  clearInterval(reminderTimer);
  reminderTimer = undefined;
  currentAccount = null;
  accountHost?.replaceChildren();
  resetSessionState();
  authGate?.showLogin(opts);
}

function enterChat(account) {
  resetSessionState();
  currentAccount = account;
  const epoch = sessionEpoch;
  authGate?.showApp();
  mountAccountBar(accountHost, account, async () => {
    await logoutSession();
    leaveChat({ notice: '已退出登录。' });
  }, error => syncUi({ error }));
  loadHistory(epoch);
  if (!reminderTimer) reminderTimer = setInterval(checkReminders, 2000);
}

const authGate = loginHost ? createSessionGate({
  loginEl: loginHost,
  appEl: chatMain,
  onSession: account => enterChat(account),
  onAuthenticated: (account, config) => {
    if (account.role === 'admin' && config.adminUrl) return navigateExternal(config.adminUrl);
    enterChat(account);
  },
  onUnauthenticated: notice => leaveChat({ notice }),
  onLogout: async () => {
    await logoutSession();
    leaveChat({ notice: '已退出登录。' });
  },
}) : null;

async function checkReminders() {
  if (!currentAccount) return;
  const epoch = sessionEpoch;
  try {
    const response = await fetch('/api/chat');
    if (epoch !== sessionEpoch) return;
    if (response.status === 401) return leaveChat({ error: '登录会话已过期，请重新登录。' });
    if (!response.ok) return;
    const { reminders = [] } = await response.json();
    if (epoch !== sessionEpoch) return;
    for (const reminder of reminders) {
      if (shownReminders.has(reminder.code)) continue;
      shownReminders.add(reminder.code);
      const following = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 48;
      const dismissState = uiState.historyState === 'error' || uiState.historyState === 'forbidden';
      if (uiState.showEmpty || !uiState.hasTurns || dismissState) {
        syncUi({
          showEmpty: false,
          hasTurns: true,
          ...(dismissState ? { historyState: 'idle', historyError: '' } : {}),
        });
      }
      append('提醒', reminder.text, true);
      if (following) messages.scrollTop = messages.scrollHeight;
    }
  } catch {
    // The next poll also retrieves deliveries received while this page was disconnected.
  }
}

async function submitQuestion() {
  const text = (uiState.input || document.querySelector('#question')?.value || '').trim();
  if (!text || active) return;
  const revises = editing?.id;
  if (editing) { editing.user.turn.remove(); editing.reply.turn.remove(); }
  latest?.edit.remove();
  const dismissState = uiState.historyState === 'error' || uiState.historyState === 'forbidden';
  if (uiState.showEmpty || !uiState.hasTurns || dismissState) {
    syncUi({
      showEmpty: false,
      hasTurns: true,
      ...(dismissState ? { historyState: 'idle', historyError: '' } : {}),
    });
  }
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
    if (response.status === 401) return leaveChat({ error: '登录会话已过期，请重新登录。' });
    await receive(response, state);
  } catch (failure) {
    if (active !== state || state.withdrawn) return;
    state.note.textContent = failure instanceof TypeError || failure instanceof SyntaxError ? '连接中断，回答未完成。' : failure.message;
  } finally {
    if (active === state) resetComposer();
  }
}

syncUi();
authGate ? authGate.check() : enterChat({ id: '', email: '', role: 'user' });
