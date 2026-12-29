import React from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { createSessionGate, fetchSession, logoutSession, navigateExternal } from './auth.js';
import { createAccountController } from './account-controller.js';
import { EchoChatWidgets } from './chat-ui.jsx';
import {
  deleteThread, fetchDurableHistory, fetchDurableThreads, pinThread, threadLabel,
} from './chat-api.js';
import {
  createCitationController, parseCitationLocation,
} from './chat-citation.js';
import { createActionController } from './chat-action.js';
import { createStreamController } from './chat-stream-controller.js';
import {
  createInitialUiState, pollChatReminders, preferredThreadId, writeHashThreadId,
} from './chat-session-helpers.js';
import { consumeMcpReturn } from './mcp-return.js';
import { CHAT_GLYPHS, renderDurableHistory } from './chat-transcript.js';
import { createTravelDemoProxy } from './chat-travel-host.js';
import {
  authErrorReason, createTemporarySessionMonitor, isDemoAdmin, isTemporaryAccount, isTemporaryAuthError,
} from './temporary-access.js';

const POLL_INTERVAL_MS = 1500;

let sessionEpoch = 0, threadEpoch = 0;
let historyReqId = 0, threadsReqId = 0, pinReqId = 0, deleteReqId = 0;
let historyController = null, threadsController = null;
let currentAccount = null, reminderTimer, pollTimer;
let explicitDraft = false;
const shownReminders = new Set();
const turnActionsMap = new Map();

const uiState = createInitialUiState();

const messages = document.querySelector('#messages');
const root = createRoot(document.querySelector('#chat-bridge'));
const siteHeaderHost = document.querySelector('#site-header-root');
const composerHost = document.querySelector('#composer-root');
const showcaseOverlayHost = document.querySelector('#showcase-root');
const sidebarBodyHost = document.querySelector('#chat-sidebar-body-root');
const drawerHost = document.querySelector('#chat-drawer-root');
const accountModalHost = document.querySelector('#account-modal-root');
const citationHost = document.querySelector('#citation-root');
const threadTitleEl = document.querySelector('#chat-thread-title');
const chatShell = document.querySelector('#chat-shell');
const chatMain = document.querySelector('main.chat');
const loginHost = document.querySelector('#login');
const focusQuestion = () => document.querySelector('#question')?.focus();

function handleTurnActionChange(turnState, nextAction) {
  if (!turnState?.key) return;
  if (nextAction) {
    turnActionsMap.set(turnState.key, {
      key: turnState.key,
      container: turnState.footer,
      kind: nextAction.kind,
      label: nextAction.label,
      onClick: nextAction.onClick,
    });
  } else {
    turnActionsMap.delete(turnState.key);
  }
  syncUi({ turnActions: [...turnActionsMap.values()] });
}

function removeTurnAction(turnState) {
  if (!turnState?.key || !turnActionsMap.has(turnState.key)) return;
  turnActionsMap.delete(turnState.key);
  syncUi({ turnActions: [...turnActionsMap.values()] });
}

const leaveUnauthorized = err => leaveChat({
  mode: isTemporaryAccount(currentAccount) || isTemporaryAuthError(err) ? 'pass' : 'login',
  error: authErrorReason(err),
});

const tempMonitor = createTemporarySessionMonitor({
  getAccount: () => currentAccount,
  fetchSession,
  onRefresh: fresh => {
    currentAccount = fresh;
    syncUi({ account: fresh, tempNowMs: Date.now() });
  },
  onIdentityChange: fresh => {
    writeHashThreadId('');
    if (fresh?.mustChangePassword) return requirePasswordChange(fresh);
    return enterChat(fresh, authGate?.getConfig() ?? {});
  },
  onTick: nowMs => syncUi({ tempNowMs: nowMs }),
  onExpired: err => leaveUnauthorized(err),
});

const accountCtrl = createAccountController({
  getEpoch: () => sessionEpoch,
  getAccount: () => currentAccount,
  getProfileState: () => uiState.profileState,
  isLoggingOut: () => uiState.loggingOut,
  onPatch: patch => syncUi(patch),
  onExpired: (error, err) => leaveChat({
    mode: isTemporaryAccount(currentAccount) || isTemporaryAuthError(err) ? 'pass' : 'login',
    error,
  }),
  onLoggedOut: () => leaveChat({ mode: isTemporaryAccount(currentAccount) ? 'pass' : 'login', notice: '已退出登录。' }),
  onPasswordChanged: email => leaveChat({ email, notice: '密码已修改，请使用新密码重新登录。', focus: 'password' }),
  onLogoutError: failure => syncUi({ error: failure.message || '退出登录失败，请稍后重试。' }),
});

const citationCtrl = createCitationController({
  getEpoch: () => sessionEpoch,
  getAccount: () => currentAccount,
  onPatch: patch => syncUi(patch),
  onLeave: opts => leaveChat(opts),
  onRequirePasswordChange: account => requirePasswordChange(account),
  fetchSession,
});

const streamCtrl = createStreamController({
  messages,
  getEpoch: () => sessionEpoch,
  getThreadEpoch: () => threadEpoch,
  getAccount: () => currentAccount,
  getUiState: () => uiState,
  onPatch: patch => syncUi(patch),
  onWriteHash: writeHashThreadId,
  onBindThread: () => { explicitDraft = false; },
  onLeave: opts => leaveChat(opts),
  onRefreshThreads: epoch => loadThreads(epoch, { quiet: true }),
  onReloadHistory: (epoch, threadId) => loadHistory(epoch, threadId, threadEpoch),
  onEnsurePoll: epoch => ensureThreadsPoll(epoch),
  onFocusQuestion: focusQuestion,
  onTurnActionChange: handleTurnActionChange,
  onActionStreamSettled: (stream, outcome) => actionCtrl.handleStreamSettled(stream, outcome),
  onTravelSettled: (turn, opts) => (opts?.confirmed ? travelCtrl.syncTurn(turn) : travelCtrl.discoverTurn(turn)),
  onTravelLinked: id => travelCtrl.refreshTask(id),
  removeTurnAction,
});

const actionCtrl = createActionController({
  messages, getEpoch: () => sessionEpoch, getThreadEpoch: () => threadEpoch, getAccount: () => currentAccount,
  getUiState: () => uiState, getStreamCtrl: () => streamCtrl, onPatch: patch => syncUi(patch),
  onLeave: opts => leaveChat(opts), onRefreshThreads: ep => loadThreads(ep, { quiet: true }),
  onReloadActiveHistory: ep => loadHistory(ep, uiState.activeThreadId, threadEpoch),
});

const travelCtrl = createTravelDemoProxy({
  messages, getEpoch: () => sessionEpoch, getThreadEpoch: () => threadEpoch, getAccount: () => currentAccount,
  getUiState: () => uiState, onPatch: patch => syncUi(patch), onLeave: opts => leaveChat(opts),
  onRefreshThreads: ep => loadThreads(ep, { quiet: true }),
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
  if ('threads' in patch && !('runningThreadIds' in patch)) {
    uiState.runningThreadIds = streamCtrl.computeRunningIds(uiState.threads);
  }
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
    citationEl: citationHost,
    glyphs: CHAT_GLYPHS,
    state: { ...uiState },
    onSubmit: () => {
      if (uiState.historyState === 'loading' || uiState.busy) return;
      const text = (uiState.input || document.querySelector('#question')?.value || '').trim();
      streamCtrl.submit(text);
    },
    onCancel: () => streamCtrl.stop(),
    onRetryHistory: () => loadHistory(sessionEpoch, uiState.activeThreadId, threadEpoch),
    onChangeInput: (val, focus) => {
      streamCtrl.clearUnconfirmedIfChanged(val);
      syncUi({ input: val });
      if (focus) focusQuestion();
    },
    onSelectThread: id => selectThread(id),
    onNewThread: () => openNewDraft(),
    onRetryThreads: () => loadThreads(sessionEpoch, { initial: !uiState.activeThreadId && !explicitDraft }),
    onToggleDrawer: open => syncUi({ drawerOpen: open }),
    onPinThread: handlePinThread,
    onRequestDeleteThread: thread => syncUi({ deleteTarget: thread, deleteError: '', threadActionError: '' }),
    onConfirmDeleteThread: confirmDeleteThread,
    onCancelDeleteThread: () => syncUi({ deleteTarget: null, deletingThread: false, deleteError: '' }),
    onAccountAction: key => {
      if (key === 'cross-entry' && uiState.crossEntry?.href) return navigateExternal(uiState.crossEntry.href);
      return accountCtrl.handleAction(key);
    },
    onRetryProfile: () => accountCtrl.loadProfile(sessionEpoch),
    onSaveProfile: displayName => accountCtrl.saveProfile(displayName),
    onUploadAvatar: file => accountCtrl.saveAvatar(file),
    onChangePassword: (curr, next) => accountCtrl.savePassword(curr, next),
    onCloseModal: () => syncUi({ activeModal: null, mcpResult: null }),
    onExpired: leaveUnauthorized,
    onCitationBack: () => exitCitationToChat(),
    onCitationRetry: () => citationCtrl.retry(),
    actions: actionCtrl,
    travel: travelCtrl,
    sessionKey: sessionEpoch,
  })));
}

function stopPollTimer() {
  clearTimeout(pollTimer);
  pollTimer = undefined;
}

function ensureThreadsPoll(epoch = sessionEpoch) {
  stopPollTimer();
  if (!currentAccount || epoch !== sessionEpoch) return;
  if (!streamCtrl.hasBackgroundRunning(uiState.threads)) return;
  pollTimer = setTimeout(() => {
    pollTimer = undefined;
    if (!currentAccount || epoch !== sessionEpoch) return;
    loadThreads(epoch, { quiet: true });
  }, POLL_INTERVAL_MS);
}

function clearActiveTranscript({ forceAbort = false } = {}) {
  threadEpoch += 1;
  historyReqId += 1;
  historyController?.abort();
  historyController = null;
  streamCtrl.detach({ forceAbort });
  actionCtrl.clear();
  travelCtrl.clear();
  turnActionsMap.clear();
  for (const node of messages.querySelectorAll('article')) node.remove();
}

function resetSessionState() {
  sessionEpoch += 1;
  threadsReqId += 1;
  pinReqId += 1;
  deleteReqId += 1;
  clearInterval(reminderTimer);
  reminderTimer = undefined;
  threadsController?.abort();
  threadsController = null;
  stopPollTimer();
  tempMonitor.stop();
  accountCtrl.abort();
  citationCtrl.abort();
  shownReminders.clear();
  explicitDraft = false;
  streamCtrl.resetSession();
  travelCtrl.deactivate();
  clearActiveTranscript({ forceAbort: true });
  if (typeof document !== 'undefined') document.title = '和回声对话';
  syncUi(createInitialUiState());
}

async function loadHistory(epoch = sessionEpoch, threadId = uiState.activeThreadId, myThreadEpoch = threadEpoch) {
  if (!currentAccount || !threadId || epoch !== sessionEpoch || myThreadEpoch !== threadEpoch) return;
  historyController?.abort();
  const controller = new AbortController();
  historyController = controller;
  const reqId = ++historyReqId;
  syncUi({ historyState: 'loading', historyError: '', showEmpty: false });
  try {
    const data = await fetchDurableHistory(threadId, controller.signal);
    if (epoch !== sessionEpoch || reqId !== historyReqId || myThreadEpoch !== threadEpoch) return;
    historyController = null;
    turnActionsMap.clear();
    actionCtrl.clear();
    travelCtrl.clear();
    for (const node of messages.querySelectorAll('article')) node.remove();
    const { runningTurn, totalCount, travelTurns, actionTurns } = renderDurableHistory(messages, data, {
      onStatus: syncUi,
      onRetry: turn => streamCtrl.retryTurn(turn),
      onActionChange: handleTurnActionChange,
      travelDemo: uiState.travelDemo,
    });
    for (const turn of actionTurns) actionCtrl.syncTurn(turn);
    if (uiState.travelDemo) {
      for (const turn of travelTurns) travelCtrl.syncTurn(turn);
    }
    const populated = totalCount > 0;
    syncUi({
      historyState: populated ? 'ready' : 'empty',
      historyError: '',
      hasTurns: populated,
      showEmpty: !populated,
      busy: Boolean(runningTurn),
      canStop: Boolean(runningTurn),
      stopping: false,
      turnActions: [...turnActionsMap.values()],
    });
    if (populated) messages.scrollTop = messages.scrollHeight;
    if (runningTurn) {
      streamCtrl.attachResume(epoch, myThreadEpoch, threadId, runningTurn.request.id, runningTurn.turn);
    } else {
      streamCtrl.clearRunning(threadId);
      ensureThreadsPoll(epoch);
    }
  } catch (failure) {
    if (epoch !== sessionEpoch || reqId !== historyReqId || myThreadEpoch !== threadEpoch) return;
    historyController = null;
    if (failure.status === 401) return leaveUnauthorized(failure);
    const forbidden = failure.status === 403;
    const notFound = failure.status === 404;
    const fallback = forbidden ? '当前账号无权查看历史对话。' : (notFound ? '未找到该对话，可能已失效。' : '历史对话加载失败，请稍后重试。');
    const message = failure.message || fallback;
    if (messages.querySelector('article')) return syncUi({ historyState: 'idle', historyError: '', error: message });
    syncUi({ historyState: forbidden ? 'forbidden' : (notFound ? 'not_found' : 'error'), historyError: message, showEmpty: false });
  }
}

function openNewDraft({ status = '' } = {}) {
  if (!currentAccount) return;
  explicitDraft = true;
  streamCtrl.clearUnconfirmed();
  clearActiveTranscript();
  writeHashThreadId('');
  syncUi({
    input: '', activeThreadId: null, pendingThreadId: null, drawerOpen: false,
    busy: false, canStop: false, stopping: false, hasTurns: false, showEmpty: true,
    historyState: 'empty', historyError: '', status, error: '', threadActionError: '',
    turnActions: [],
  });
  focusQuestion();
  ensureThreadsPoll(sessionEpoch);
}

function selectThread(threadId, { force = false } = {}) {
  if (!currentAccount || !threadId) return;
  if (!force && threadId === uiState.activeThreadId && !['error', 'forbidden', 'not_found'].includes(uiState.historyState)) {
    if (uiState.drawerOpen) syncUi({ drawerOpen: false });
    return;
  }
  explicitDraft = false;
  streamCtrl.clearUnconfirmed();
  clearActiveTranscript();
  writeHashThreadId(threadId);
  syncUi({
    activeThreadId: threadId, pendingThreadId: null, drawerOpen: false,
    busy: false, canStop: false, stopping: false, hasTurns: false, showEmpty: false,
    historyState: 'loading', historyError: '', status: '', error: '', threadActionError: '',
    turnActions: [],
  });
  loadHistory(sessionEpoch, threadId, threadEpoch);
  ensureThreadsPoll(sessionEpoch);
}

function handleThreadsFailure(failure, { quiet, epoch }) {
  if (failure.status === 401) return leaveUnauthorized(failure);
  const forbidden = failure.status === 403;
  const fallback = forbidden ? '当前账号无权查看对话列表。' : '对话列表加载失败，请稍后重试。';
  const message = failure.message || fallback;
  if (forbidden) {
    stopPollTimer();
    streamCtrl.resetSession();
    clearActiveTranscript({ forceAbort: true });
    writeHashThreadId('');
    syncUi({
      threads: [], runningThreadIds: [], activeThreadId: null, pendingThreadId: null,
      threadsState: 'forbidden', threadsError: message, threadsRefreshError: '',
      deleteTarget: null, deletingThread: false, deleteError: '',
      historyState: 'forbidden', historyError: message,
      hasTurns: false, showEmpty: false, busy: false, canStop: false, stopping: false,
      turnActions: [],
    });
    return;
  }
  if (quiet) {
    if (uiState.threads.length > 0) {
      syncUi({ threadsRefreshError: message });
    } else {
      syncUi({ threadsState: 'error', threadsError: message, threadsRefreshError: '' });
    }
    ensureThreadsPoll(epoch);
    return;
  }
  const hasContent = Boolean(messages.querySelector('article'));
  syncUi({
    threadsState: 'error',
    threadsError: message,
    threadsRefreshError: uiState.threads.length > 0 ? message : '',
    ...(!hasContent && !uiState.activeThreadId ? { historyState: 'empty', historyError: '', showEmpty: true } : {}),
  });
}

async function loadThreads(epoch = sessionEpoch, { initial = false, quiet = false } = {}) {
  if (!currentAccount || epoch !== sessionEpoch) return;
  threadsController?.abort();
  const controller = new AbortController();
  threadsController = controller;
  const reqId = ++threadsReqId;
  const startThreadEpoch = threadEpoch;
  if (!quiet) syncUi({ threadsState: 'loading', threadsError: '', threadsRefreshError: '', threadActionError: '' });
  try {
    const threads = await fetchDurableThreads(controller.signal);
    if (epoch !== sessionEpoch || reqId !== threadsReqId) return;
    threadsController = null;
    streamCtrl.reconcileLocalRunning(threads);
    const runningThreadIds = streamCtrl.computeRunningIds(threads);
    const pendingDraft = !uiState.activeThreadId
      && (explicitDraft || streamCtrl.hasActiveStream() || streamCtrl.hasUnconfirmed());
    if (quiet || pendingDraft || threadEpoch !== startThreadEpoch) {
      syncUi({
        threads, threadsState: threads.length ? 'ready' : 'empty',
        threadsError: '', threadsRefreshError: '', runningThreadIds,
      });
      ensureThreadsPoll(epoch);
      return;
    }
    if (!threads.length) {
      writeHashThreadId('');
      const hasContent = Boolean(messages.querySelector('article'));
      syncUi({
        threads: [], threadsState: 'empty', threadsError: '', threadsRefreshError: '',
        activeThreadId: null, pendingThreadId: null, runningThreadIds,
        ...(!hasContent ? { historyState: 'empty', historyError: '', hasTurns: false, showEmpty: true } : {}),
      });
      ensureThreadsPoll(epoch);
      return;
    }
    const existingActive = threads.some(item => item.id === uiState.activeThreadId) ? uiState.activeThreadId : '';
    const targetId = existingActive || preferredThreadId(threads, uiState.pendingThreadId);
    syncUi({ threads, threadsState: 'ready', threadsError: '', threadsRefreshError: '', runningThreadIds });
    if ((initial && !existingActive) || targetId !== uiState.activeThreadId) {
      selectThread(targetId, { force: true });
    } else {
      ensureThreadsPoll(epoch);
    }
  } catch (failure) {
    if (epoch !== sessionEpoch || reqId !== threadsReqId) return;
    threadsController = null;
    handleThreadsFailure(failure, { quiet, epoch });
  }
}

async function handlePinThread(threadId, pinned) {
  if (!currentAccount || !threadId || uiState.pinningThreadId) return;
  const epoch = sessionEpoch;
  const reqId = ++pinReqId;
  syncUi({ pinningThreadId: threadId, threadActionError: '' });
  try {
    await pinThread(threadId, pinned);
    if (epoch !== sessionEpoch || reqId !== pinReqId) return;
    syncUi({ pinningThreadId: null, status: pinned ? '已置顶对话' : '已取消置顶', error: '' });
    await loadThreads(epoch, { quiet: true });
  } catch (failure) {
    if (epoch !== sessionEpoch || reqId !== pinReqId) return;
    if (failure.status === 401) return leaveUnauthorized(failure);
    syncUi({ pinningThreadId: null, threadActionError: failure.message || '更新置顶状态失败，请稍后重试。' });
  }
}

async function confirmDeleteThread(threadId) {
  if (!currentAccount || !threadId || uiState.deletingThread) return;
  const epoch = sessionEpoch;
  const reqId = ++deleteReqId;
  syncUi({ deletingThread: true, deleteError: '' });
  try {
    await deleteThread(threadId);
    if (epoch !== sessionEpoch || reqId !== deleteReqId) return;
    streamCtrl.removeThread(threadId);
    const remaining = uiState.threads.filter(item => item.id !== threadId);
    const deletingActive = uiState.activeThreadId === threadId;
    syncUi({
      threads: remaining, threadsState: remaining.length ? 'ready' : 'empty',
      deleteTarget: null, deletingThread: false, deleteError: '', threadActionError: '',
    });
    if (deletingActive) openNewDraft({ status: '对话已删除' });
    else syncUi({ status: '对话已删除', error: '' });
    loadThreads(epoch, { quiet: true });
  } catch (failure) {
    if (epoch !== sessionEpoch || reqId !== deleteReqId) return;
    if (failure.status === 401) return leaveUnauthorized(failure);
    syncUi({ deletingThread: false, deleteError: failure.message || '删除对话失败，请稍后重试。' });
    if (failure.status === 409 || failure.status === 404) loadThreads(epoch, { quiet: true });
  }
}

function syncWorkspaceSurface(citationActive) {
  if (citationHost) citationHost.hidden = !citationActive;
  if (chatShell) chatShell.hidden = citationActive;
  if (chatMain) chatMain.hidden = citationActive;
}

function exitCitationToChat({ pushHistory = true } = {}) {
  if (!currentAccount) return;
  if (pushHistory && location.protocol?.startsWith('http')) {
    try { window.history?.pushState?.(null, '', '/'); } catch {}
  }
  citationCtrl.reset();
  syncWorkspaceSurface(false);
  loadThreads(sessionEpoch, { initial: true });
  if (!reminderTimer) reminderTimer = setInterval(checkReminders, 2000);
}

function leaveChat(opts) {
  consumeMcpReturn();
  currentAccount = null;
  writeHashThreadId('');
  if (citationHost) citationHost.hidden = true;
  if (chatMain) { chatMain.hidden = true; chatMain.inert = false; }
  resetSessionState();
  authGate?.showLogin(opts);
}

function requirePasswordChange(account) {
  consumeMcpReturn();
  currentAccount = null;
  if (citationHost) citationHost.hidden = true;
  if (chatMain) { chatMain.hidden = true; chatMain.inert = false; }
  resetSessionState();
  authGate?.showPasswordChange({
    account,
    onSuccess: email => leaveChat({ email, notice: '密码已修改，请使用新密码重新登录。', focus: 'password' }),
    onExpired: error => leaveChat({ error }),
  });
}

function enterChat(account, config = {}) {
  resetSessionState();
  currentAccount = account;
  const epoch = sessionEpoch;
  authGate?.showApp();
  const isTemp = isTemporaryAccount(account);
  const crossEntry = isDemoAdmin(account) && config?.adminUrl ? { label: '打开演示管理台', href: config.adminUrl } : null;
  const travelDemo = !isTemp && config?.travelDemo === true;
  const { threadId, ...callback } = consumeMcpReturn(isTemp ? null : account.id);
  syncUi({ account, travelDemo, travelExt: null, tempNowMs: Date.now(), crossEntry, pendingThreadId: threadId, ...callback });
  if (travelDemo) travelCtrl.activate(epoch);
  if (isTemp) tempMonitor.start();
  accountCtrl.loadProfile(epoch);
  const citationReq = parseCitationLocation(location.search);
  syncWorkspaceSurface(Boolean(citationReq));
  if (citationReq) {
    citationCtrl.open(citationReq, epoch);
    return;
  }
  loadThreads(epoch, { initial: true });
  if (!reminderTimer) reminderTimer = setInterval(checkReminders, 2000);
}

const authGate = loginHost ? createSessionGate({
  loginEl: loginHost,
  appEl: chatShell || chatMain,
  confirmSession: () => new URLSearchParams(location.search).has('mcpReturn'),
  onSession: (account, config) => (account?.mustChangePassword ? requirePasswordChange(account) : enterChat(account, config)),
  onAuthenticated: (account, config) => {
    if (account?.mustChangePassword) return requirePasswordChange(account);
    if (account.role === 'admin' && config.adminUrl && !parseCitationLocation(location.search)) {
      return navigateExternal(config.adminUrl);
    }
    enterChat(account, config);
  },
  onUnauthenticated: (notice, _cfg, reason) => leaveChat(
    isTemporaryAuthError(reason) ? { mode: 'pass', error: reason.message } : { notice },
  ),
  onLogout: async () => {
    const mode = isTemporaryAccount(currentAccount) ? 'pass' : 'login';
    await logoutSession();
    leaveChat({ mode, notice: '已退出登录。' });
  },
}) : null;

window.addEventListener('popstate', () => {
  if (!currentAccount) return;
  const citationReq = parseCitationLocation(location.search);
  if (citationReq) {
    clearInterval(reminderTimer);
    reminderTimer = undefined;
    stopPollTimer();
    syncWorkspaceSurface(true);
    citationCtrl.open(citationReq, sessionEpoch);
  } else if (uiState.citation.active) {
    exitCitationToChat({ pushHistory: false });
  }
});

const checkReminders = () => pollChatReminders({
  getAccount: () => currentAccount,
  getEpoch: () => sessionEpoch,
  messages,
  shownReminders,
  getUiState: () => uiState,
  syncUi,
  onUnauthorized: leaveUnauthorized,
});

syncUi();
authGate ? authGate.check() : enterChat({ id: '', email: '', role: 'user' });
