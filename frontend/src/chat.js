import React from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { createSessionGate, logoutSession, navigateExternal } from './auth.js';
import { createAccountController, EMPTY_PROFILE } from './account-controller.js';
import { EchoChatWidgets } from './chat-ui.jsx';
import { createThread, fetchThreadHistory, fetchThreads, threadLabel } from './chat-api.js';
import {
  appendArticle, appendHistoryTurn, CHAT_GLYPHS, createLiveTurn, receiveTurnResponse,
} from './chat-transcript.js';

function readHashThreadId() {
  const match = /^#thread=(.+)$/.exec(location.hash || '');
  if (!match) return '';
  try { return decodeURIComponent(match[1]); }
  catch { return ''; }
}

function writeHashThreadId(threadId) {
  try {
    if (!location.protocol?.startsWith('http')) return;
    const next = threadId ? `#thread=${encodeURIComponent(threadId)}` : (location.pathname + location.search);
    window.history?.replaceState?.(null, '', next);
  } catch {
    // Ignore history restrictions in opaque origins.
  }
}

let active, latest, editing, draft;
let sessionEpoch = 0, threadEpoch = 0;
let historyReqId = 0, threadsReqId = 0;
let historyController = null, threadsController = null;
let currentAccount = null, reminderTimer;
const shownReminders = new Set();

const uiState = {
  input: '', busy: false, editing: false, showEmpty: false, hasTurns: false,
  historyState: 'idle', historyError: '', status: '', error: '',
  account: null,
  profile: { ...EMPTY_PROFILE },
  profileState: 'idle', profileError: '',
  threads: [], threadsState: 'idle', threadsError: '', threadActionError: '',
  activeThreadId: null, creatingThread: false, drawerOpen: false,
  activeModal: null, loggingOut: false,
};

const messages = document.querySelector('#messages');
const root = createRoot(document.querySelector('#chat-bridge'));
const siteHeaderHost = document.querySelector('#site-header-root');
const composerHost = document.querySelector('#composer-root');
const showcaseOverlayHost = document.querySelector('#showcase-root');
const sidebarBodyHost = document.querySelector('#chat-sidebar-body-root');
const drawerHost = document.querySelector('#chat-drawer-root');
const accountModalHost = document.querySelector('#account-modal-root');
const threadTitleEl = document.querySelector('#chat-thread-title');
const chatShell = document.querySelector('#chat-shell');
const chatMain = document.querySelector('main.chat');
const loginHost = document.querySelector('#login');
const focusQuestion = () => document.querySelector('#question')?.focus();

const accountCtrl = createAccountController({
  getEpoch: () => sessionEpoch,
  getAccount: () => currentAccount,
  getProfileState: () => uiState.profileState,
  isLoggingOut: () => uiState.loggingOut,
  onPatch: patch => syncUi(patch),
  onExpired: error => leaveChat({ error }),
  onLoggedOut: () => leaveChat({ notice: '已退出登录。' }),
  onPasswordChanged: email => leaveChat({ email, notice: '密码已修改，请使用新密码重新登录。', focus: 'password' }),
  onLogoutError: failure => syncUi({ error: failure.message || '退出登录失败，请稍后重试。' }),
});

function syncHeaderTitle() {
  if (!threadTitleEl) return;
  const activeThread = uiState.threads.find(item => item.id === uiState.activeThreadId);
  const title = activeThread ? threadLabel(activeThread) : '和回声对话';
  threadTitleEl.textContent = title;
  threadTitleEl.title = title;
}

function syncUi(patch = {}) {
  Object.assign(uiState, patch);
  syncHeaderTitle();
  flushSync(() => root.render(React.createElement(EchoChatWidgets, {
    siteHeaderEl: siteHeaderHost,
    messagesEl: messages,
    composerEl: composerHost,
    overlayEl: showcaseOverlayHost,
    sidebarBodyEl: sidebarBodyHost,
    drawerEl: drawerHost,
    mainEl: chatMain,
    accountModalEl: accountModalHost,
    glyphs: CHAT_GLYPHS,
    state: { ...uiState },
    onSubmit: submitQuestion,
    onCancel: stopGeneration,
    onCancelEdit: cancelEdit,
    onRetryHistory: () => loadHistory(sessionEpoch, uiState.activeThreadId, threadEpoch),
    onChangeInput: (val, focus) => { syncUi({ input: val }); if (focus) focusQuestion(); },
    onSelectThread: id => selectThread(id),
    onNewThread: createNewThread,
    onRetryThreads: () => loadThreads(sessionEpoch, { initial: !uiState.activeThreadId }),
    onToggleDrawer: open => syncUi({ drawerOpen: open }),
    onAccountAction: key => accountCtrl.handleAction(key),
    onRetryProfile: () => accountCtrl.loadProfile(sessionEpoch),
    onSaveProfile: displayName => accountCtrl.saveProfile(displayName),
    onUploadAvatar: file => accountCtrl.saveAvatar(file),
    onChangePassword: (curr, next) => accountCtrl.savePassword(curr, next),
    onCloseModal: () => syncUi({ activeModal: null }),
    sessionKey: sessionEpoch,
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
  if (!active) return;
  active.controller.abort();
  active.note.textContent = '已停止生成';
  resetComposer();
  focusQuestion();
}

function clearActiveTranscript() {
  threadEpoch += 1;
  historyReqId += 1;
  historyController?.abort();
  historyController = null;
  active?.controller.abort();
  latest = active = editing = draft = undefined;
  for (const node of messages.querySelectorAll('article')) node.remove();
}

function resetSessionState() {
  sessionEpoch += 1;
  threadsReqId += 1;
  threadsController?.abort();
  threadsController = null;
  accountCtrl.abort();
  shownReminders.clear();
  clearActiveTranscript();
  syncUi({
    input: '', busy: false, editing: false, showEmpty: false, hasTurns: false,
    historyState: 'idle', historyError: '', status: '', error: '',
    account: null, profile: { ...EMPTY_PROFILE },
    profileState: 'idle', profileError: '',
    threads: [], threadsState: 'idle', threadsError: '', threadActionError: '',
    activeThreadId: null, creatingThread: false, drawerOpen: false,
    activeModal: null, loggingOut: false,
  });
}

async function loadHistory(epoch = sessionEpoch, threadId = uiState.activeThreadId, myThreadEpoch = threadEpoch) {
  if (!currentAccount || epoch !== sessionEpoch || myThreadEpoch !== threadEpoch) return;
  historyController?.abort();
  const controller = new AbortController();
  historyController = controller;
  const reqId = ++historyReqId;
  syncUi({ historyState: 'loading', historyError: '', showEmpty: false });
  try {
    const turns = await fetchThreadHistory(threadId, controller.signal);
    if (epoch !== sessionEpoch || reqId !== historyReqId || myThreadEpoch !== threadEpoch) return;
    historyController = null;
    const firstExisting = messages.querySelector('article');
    for (const { question, reply } of turns) appendHistoryTurn(messages, question, reply, syncUi, firstExisting);
    const populated = Boolean(turns.length || firstExisting);
    syncUi({
      historyState: turns.length ? 'ready' : 'empty',
      historyError: '',
      hasTurns: populated,
      showEmpty: !populated,
    });
    if (turns.length && !firstExisting) messages.scrollTop = messages.scrollHeight;
  } catch (failure) {
    if (epoch !== sessionEpoch || reqId !== historyReqId || myThreadEpoch !== threadEpoch) return;
    historyController = null;
    if (failure.status === 401) return leaveChat({ error: '登录会话已过期，请重新登录。' });
    const forbidden = failure.status === 403;
    const notFound = failure.status === 404;
    const fallback = forbidden ? '当前账号无权查看历史对话。' : (notFound ? '未找到该对话，可能已失效。' : '历史对话加载失败，请稍后重试。');
    const message = failure.message || fallback;
    if (messages.querySelector('article')) return syncUi({ historyState: 'idle', historyError: '', error: message });
    syncUi({ historyState: forbidden ? 'forbidden' : (notFound ? 'not_found' : 'error'), historyError: message, showEmpty: false });
  }
}

function selectThread(threadId, { force = false } = {}) {
  if (!currentAccount || !threadId) return;
  if (!force && threadId === uiState.activeThreadId && !['error', 'forbidden', 'not_found'].includes(uiState.historyState)) {
    if (uiState.drawerOpen) syncUi({ drawerOpen: false });
    return;
  }
  clearActiveTranscript();
  writeHashThreadId(threadId);
  syncUi({
    activeThreadId: threadId, drawerOpen: false,
    busy: false, editing: false, hasTurns: false, showEmpty: false,
    historyState: 'loading', historyError: '', status: '', error: '', threadActionError: '',
  });
  loadHistory(sessionEpoch, threadId, threadEpoch);
}

async function loadThreads(epoch = sessionEpoch, { initial = false, quiet = false } = {}) {
  if (!currentAccount || epoch !== sessionEpoch) return;
  threadsController?.abort();
  const controller = new AbortController();
  threadsController = controller;
  const reqId = ++threadsReqId;
  const startThreadEpoch = threadEpoch;
  if (!quiet) syncUi({ threadsState: 'loading', threadsError: '', threadActionError: '' });
  try {
    const threads = await fetchThreads(controller.signal);
    if (epoch !== sessionEpoch || reqId !== threadsReqId) return;
    threadsController = null;
    if (quiet) {
      const activeKeep = uiState.activeThreadId && !threads.some(item => item.id === uiState.activeThreadId)
        ? uiState.threads.filter(item => item.id === uiState.activeThreadId)
        : [];
      const merged = [...activeKeep, ...threads];
      syncUi({ threads: merged, threadsState: merged.length ? 'ready' : 'empty', threadsError: '' });
      return;
    }
    if (!threads.length) {
      if (uiState.activeThreadId || threadEpoch !== startThreadEpoch) return;
      writeHashThreadId('');
      const hasContent = Boolean(messages.querySelector('article'));
      syncUi({
        threads: [], threadsState: 'empty', threadsError: '', activeThreadId: null,
        ...(!hasContent ? { historyState: 'empty', historyError: '', hasTurns: false, showEmpty: true } : {}),
      });
      return;
    }
    const existingActive = threads.some(item => item.id === uiState.activeThreadId) ? uiState.activeThreadId : '';
    const keepUnlistedActive = !existingActive && uiState.activeThreadId && threadEpoch !== startThreadEpoch
      ? uiState.threads.filter(item => item.id === uiState.activeThreadId)
      : [];
    const mergedThreads = [...keepUnlistedActive, ...threads];
    if (keepUnlistedActive.length || (existingActive && threadEpoch !== startThreadEpoch)) {
      syncUi({ threads: mergedThreads, threadsState: 'ready', threadsError: '' });
      return;
    }
    const hashId = readHashThreadId();
    const restoredId = threads.some(item => item.id === hashId) ? hashId : '';
    const targetId = existingActive || restoredId || threads[0].id;
    syncUi({ threads: mergedThreads, threadsState: 'ready', threadsError: '' });
    if ((initial && !existingActive) || targetId !== uiState.activeThreadId) selectThread(targetId, { force: true });
  } catch (failure) {
    if (epoch !== sessionEpoch || reqId !== threadsReqId) return;
    threadsController = null;
    if (failure.status === 401) return leaveChat({ error: '登录会话已过期，请重新登录。' });
    if (quiet) return;
    const forbidden = failure.status === 403;
    const fallback = forbidden ? '当前账号无权查看对话列表。' : '对话列表加载失败，请稍后重试。';
    const message = failure.message || fallback;
    const hasContent = Boolean(messages.querySelector('article'));
    syncUi({
      threadsState: forbidden ? 'forbidden' : 'error',
      threadsError: message,
      ...(!hasContent && !uiState.activeThreadId ? {
        historyState: forbidden ? 'forbidden' : 'empty',
        historyError: forbidden ? message : '',
        showEmpty: !forbidden,
      } : {}),
    });
  }
}

function cancelPendingThreadsLoad() {
  threadsReqId += 1;
  threadsController?.abort();
  threadsController = null;
}

async function createNewThread() {
  if (!currentAccount || uiState.creatingThread) return;
  const epoch = sessionEpoch;
  const needsListRefresh = uiState.threadsState !== 'ready';
  cancelPendingThreadsLoad();
  syncUi({ creatingThread: true, threadActionError: '', drawerOpen: false });
  try {
    const thread = await createThread();
    if (epoch !== sessionEpoch) return;
    cancelPendingThreadsLoad();
    clearActiveTranscript();
    const nextThreads = [thread, ...uiState.threads.filter(item => item.id !== thread.id)];
    writeHashThreadId(thread.id);
    syncUi({
      creatingThread: false, threads: nextThreads, threadsState: 'ready', threadsError: '',
      activeThreadId: thread.id, busy: false, editing: false,
      hasTurns: false, showEmpty: true, historyState: 'empty', historyError: '',
      status: '', error: '', threadActionError: '',
    });
    focusQuestion();
    if (needsListRefresh) loadThreads(epoch, { quiet: true });
  } catch (failure) {
    if (epoch !== sessionEpoch) return;
    if (failure.status === 401) return leaveChat({ error: '登录会话已过期，请重新登录。' });
    syncUi({ creatingThread: false, threadActionError: failure.message || '新建对话失败，请稍后重试。' });
  }
}

function leaveChat(opts) {
  clearInterval(reminderTimer);
  reminderTimer = undefined;
  currentAccount = null;
  writeHashThreadId('');
  if (chatMain) { chatMain.hidden = true; chatMain.inert = false; }
  resetSessionState();
  authGate?.showLogin(opts);
}

function enterChat(account) {
  resetSessionState();
  currentAccount = account;
  const epoch = sessionEpoch;
  authGate?.showApp();
  if (chatMain) chatMain.hidden = false;
  syncUi({ account });
  accountCtrl.loadProfile(epoch);
  loadThreads(epoch, { initial: true });
  if (!reminderTimer) reminderTimer = setInterval(checkReminders, 2000);
}

const authGate = loginHost ? createSessionGate({
  loginEl: loginHost,
  appEl: chatShell || chatMain,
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
      const dismissState = ['error', 'forbidden', 'not_found'].includes(uiState.historyState);
      if (uiState.showEmpty || !uiState.hasTurns || dismissState) {
        syncUi({ showEmpty: false, hasTurns: true, ...(dismissState ? { historyState: 'idle', historyError: '' } : {}) });
      }
      appendArticle(messages, '提醒', reminder.text, true);
      if (following) messages.scrollTop = messages.scrollHeight;
    }
  } catch {
    // The next poll also retrieves deliveries received while this page was disconnected.
  }
}

async function ensureActiveThread(epoch) {
  if (uiState.activeThreadId) return uiState.activeThreadId;
  cancelPendingThreadsLoad();
  syncUi({ creatingThread: true, error: '', threadActionError: '' });
  try {
    const thread = await createThread();
    if (epoch !== sessionEpoch) return null;
    cancelPendingThreadsLoad();
    threadEpoch += 1;
    const nextThreads = [thread, ...uiState.threads.filter(item => item.id !== thread.id)];
    writeHashThreadId(thread.id);
    syncUi({ creatingThread: false, threads: nextThreads, threadsState: 'ready', threadsError: '', activeThreadId: thread.id });
    return thread.id;
  } catch (failure) {
    if (epoch !== sessionEpoch) return null;
    if (failure.status === 401) {
      leaveChat({ error: '登录会话已过期，请重新登录。' });
      return null;
    }
    syncUi({ creatingThread: false, error: failure.message || '新建对话失败，请稍后重试。' });
    return null;
  }
}

async function submitQuestion() {
  const text = (uiState.input || document.querySelector('#question')?.value || '').trim();
  if (!text || active || uiState.creatingThread) return;
  const epoch = sessionEpoch;
  const targetThreadId = await ensureActiveThread(epoch);
  if (!targetThreadId || epoch !== sessionEpoch) return;
  const myThreadEpoch = threadEpoch;
  const revises = editing?.id;
  if (editing) { editing.user.turn.remove(); editing.reply.turn.remove(); }
  latest?.edit.remove();
  const dismissState = ['error', 'forbidden', 'not_found'].includes(uiState.historyState);
  if (uiState.showEmpty || !uiState.hasTurns || dismissState) {
    syncUi({ showEmpty: false, hasTurns: true, ...(dismissState ? { historyState: 'idle', historyError: '' } : {}) });
  }
  const state = createLiveTurn(messages, text, {
    onStatus: syncUi,
    onRequestEdit: (turnState, original) => {
      if (active || editing) return;
      editing = turnState;
      draft = uiState.input;
      syncUi({ input: original, editing: true, status: '编辑后重新发送，不会撤销此前已执行的操作。', error: '' });
      focusQuestion();
    },
  });
  state.id = revises;
  latest = active = state;
  editing = undefined;
  syncUi({ input: '', busy: true, editing: false, error: '', status: '' });
  messages.scrollTop = messages.scrollHeight;
  let succeeded = false;
  const isCurrent = () => active === state && epoch === sessionEpoch && myThreadEpoch === threadEpoch;
  try {
    const payload = { question: text, threadId: targetThreadId, ...(revises ? { revises } : {}) };
    const response = await fetch('/api/chat', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
      body: JSON.stringify(payload), signal: state.controller.signal,
    });
    if (!isCurrent()) return;
    if (response.status === 401) return leaveChat({ error: '登录会话已过期，请重新登录。' });
    await receiveTurnResponse(response, state, messages, isCurrent);
    succeeded = isCurrent();
  } catch (failure) {
    if (!isCurrent() || state.withdrawn) return;
    state.note.textContent = failure instanceof TypeError || failure instanceof SyntaxError ? '连接中断，回答未完成。' : failure.message;
  } finally {
    if (isCurrent()) resetComposer();
  }
  if (succeeded && epoch === sessionEpoch) loadThreads(epoch, { quiet: true });
}

syncUi();
authGate ? authGate.check() : enterChat({ id: '', email: '', role: 'user' });
