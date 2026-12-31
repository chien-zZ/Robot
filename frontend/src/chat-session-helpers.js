import { EMPTY_PROFILE } from './account-controller.js';
import { createSessionMonitor } from './auth.js';
import { INITIAL_CITATION_STATE } from './chat-citation.js';
import { readHttpError } from './chat-durable.js';
import { appendArticle } from './chat-transcript.js';
import { createTemporarySessionMonitor, isTemporaryAccount } from './temporary-access.js';

export function createChatSessionMonitors({
  getAccount, fetchSession, onRefresh, onIdentityChange, onTick, onExpired,
}) {
  const tempMonitor = createTemporarySessionMonitor({
    getAccount, fetchSession, onRefresh, onIdentityChange, onTick, onExpired,
  });
  const regularMonitor = createSessionMonitor({
    getAccount, fetchSession, onIdentityChange, onExpired,
  });
  return {
    start(account) {
      tempMonitor.stop();
      regularMonitor.stop();
      if (isTemporaryAccount(account)) tempMonitor.start();
      else regularMonitor.start();
    },
    stop() {
      tempMonitor.stop();
      regularMonitor.stop();
    },
  };
}

export const createInitialUiState = () => ({
  input: '', busy: false, canStop: false, stopping: false, showEmpty: false, hasTurns: false,
  historyState: 'idle', historyError: '', status: '', error: '',
  account: null,
  profile: { ...EMPTY_PROFILE },
  profileState: 'idle', profileError: '',
  threads: [], threadsState: 'idle', threadsError: '', threadsRefreshError: '', threadActionError: '',
  runningThreadIds: [], pinningThreadId: null,
  deleteTarget: null, deletingThread: false, deleteError: '',
  turnActions: [], webActions: [], travelTasks: [], travelDemo: false, travelExt: null,
  activeThreadId: null, pendingThreadId: null, drawerOpen: false,
  activeModal: null, mcpResult: null, loggingOut: false,
  tempNowMs: Date.now(), crossEntry: null,
  citation: { ...INITIAL_CITATION_STATE },
});

export function readHashThreadId() {
  const match = /^#thread=(.+)$/.exec(location.hash || '');
  if (!match) return '';
  try { return decodeURIComponent(match[1]); }
  catch { return ''; }
}

export function preferredThreadId(threads, restoredId) {
  return [restoredId, readHashThreadId()].find(id => id && threads.some(thread => thread.id === id)) || threads[0].id;
}

export function writeHashThreadId(threadId) {
  try {
    if (!location.protocol?.startsWith('http')) return;
    const next = threadId ? `#thread=${encodeURIComponent(threadId)}` : (location.pathname + location.search);
    window.history?.replaceState?.(null, '', next);
  } catch {
    // Ignore history restrictions in opaque origins.
  }
}

export async function pollChatReminders({
  getAccount, getEpoch, messages, shownReminders, getUiState, syncUi, onUnauthorized,
}) {
  const startAccount = getAccount();
  if (!startAccount) return;
  const epoch = getEpoch();
  const isStillSame = () => epoch === getEpoch() && getAccount()?.id === startAccount.id;
  try {
    const response = await fetch('/api/chat');
    if (!isStillSame()) return;
    if (response.status === 401) return onUnauthorized(await readHttpError(response));
    if (!response.ok) return;
    const { reminders = [] } = await response.json();
    if (!isStillSame()) return;
    for (const reminder of reminders) {
      if (shownReminders.has(reminder.code)) continue;
      shownReminders.add(reminder.code);
      const following = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 48;
      const uiState = getUiState();
      const dismissState = ['error', 'forbidden', 'not_found'].includes(uiState.historyState);
      if (uiState.showEmpty || !uiState.hasTurns || dismissState) {
        syncUi({
          showEmpty: false,
          hasTurns: true,
          ...(dismissState ? { historyState: 'idle', historyError: '' } : {}),
        });
      }
      appendArticle(messages, '提醒', reminder.text, true);
      if (following) messages.scrollTop = messages.scrollHeight;
    }
  } catch {
    // The next poll also retrieves deliveries received while this page was disconnected.
  }
}
