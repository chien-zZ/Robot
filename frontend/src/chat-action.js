import {
  createRequestUuid, declineWebAction, parseWebAction,
} from './chat-api.js';
import { reconcileAction } from './chat-durable.js';
import { clearTurnRetry, ensureActionSlot } from './chat-transcript.js';
import { authErrorReason, isTemporaryAccount, isTemporaryAuthError } from './temporary-access.js';

const ACTION_COPY = {
  pending: ['待确认', 'accent', '请核对操作目标、影响和参数。批准仅对本次操作有效。'],
  running: ['执行中', 'accent', '已收到你的批准，正在当前会话中执行该操作。'],
  completed: ['调用成功', 'success', '已按你的批准调用工具，操作可能仍在处理中。'],
  declined: ['已拒绝', 'neutral', '你已拒绝本次操作，此前的步骤不受影响。'],
  cancelled: ['已停止', 'neutral', '本次操作已停止，无法再提交确认。'],
  stale: ['已失效', 'warn', '授权已过期，或权限、目标、参数及依据已发生变化，无法继续提交。'],
  reconciliation: ['结果待核对', 'warn', '尚未确认操作结果。刷新只查询状态，不会重复执行。若仍无结果，请凭操作编号核对，切勿重新发起。'],
};

export function describeActionStatus(action, state) {
  if (action && ACTION_COPY[action.status]) {
    const [label, tone, summary] = ACTION_COPY[action.status];
    return { label, tone, summary };
  }
  if (state === 'loading') return { label: '读取中', tone: 'neutral', summary: '正在核对操作授权状态…' };
  if (state === 'forbidden') return { label: '无权查看', tone: 'danger', summary: '' };
  if (state === 'not_found') return { label: '未找到操作', tone: 'neutral', summary: '' };
  if (state === 'error') return { label: '读取失败', tone: 'danger', summary: '' };
  return { label: '操作授权', tone: 'neutral', summary: '' };
}

export function formatActionExpiry(isoString) {
  if (typeof isoString !== 'string' || !isoString.trim()) return '';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  const options = sameDay
    ? { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }
    : { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false };
  try {
    return new Intl.DateTimeFormat('zh-CN', options).format(date);
  } catch {
    return isoString;
  }
}

export function formatActionArguments(args) {
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    const keys = Object.keys(args);
    if (!keys.length) return { kind: 'empty', entries: [] };
    return {
      kind: 'entries',
      entries: keys.map(key => {
        const value = args[key];
        if (typeof value === 'string') return { key, text: value, multiline: value.includes('\n') };
        if (value === null) return { key, text: 'null', multiline: false };
        if (typeof value === 'number' || typeof value === 'boolean') {
          return { key, text: String(value), multiline: false };
        }
        return { key, text: JSON.stringify(value, null, 2), multiline: true };
      }),
    };
  }
  return { kind: 'raw', raw: JSON.stringify(args, null, 2) ?? String(args) };
}

function isAmbiguousFailure(err) {
  return !err?.status || err.status >= 500 || err.status === 408;
}

function leaveOnUnauthorized(ctx, err) {
  const mode = isTemporaryAccount(ctx.getAccount?.()) || isTemporaryAuthError(err) ? 'pass' : 'login';
  ctx.onLeave({ mode, error: authErrorReason(err) });
}

function createActionEntry(turn, container, initial = {}) {
  return {
    key: turn.key,
    requestId: turn.id,
    turn,
    container,
    ctrl: null,
    state: 'idle',
    action: null,
    error: '',
    submitting: '',
    actionError: '',
    unconfirmed: false,
    ...initial,
  };
}

function registerActionTurn(ctx, turn, initial = {}) {
  if (!turn?.id) return null;
  turn.actionAvailable = true;
  turn.retryable = false;
  clearTurnRetry(turn);
  const container = ensureActionSlot(turn);
  if (!container) return null;
  const next = ctx.map.has(turn.id)
    ? { ...ctx.map.get(turn.id), turn, container, ...initial }
    : createActionEntry(turn, container, initial);
  ctx.map.set(turn.id, next);
  return next;
}

async function loadActionStatus(ctx, requestId, { preserveActionError = false, reloadIfNewDecision = false } = {}) {
  const entry = ctx.map.get(requestId);
  if (!entry || !ctx.getAccount()) return null;
  const [ep, te] = [ctx.getEpoch(), ctx.getThreadEpoch()];
  entry.ctrl?.abort();
  const ctrl = new AbortController();
  ctx.set(requestId, { ctrl, state: entry.action ? 'refreshing' : 'loading', error: '' });
  const result = await reconcileAction(requestId, { signal: ctrl.signal });
  if (ctrl.signal.aborted || result.kind === 'aborted' || !ctx.live(ep, te, requestId)) return null;
  if (result.kind === 'unauthorized') {
    leaveOnUnauthorized(ctx, result.error);
    return null;
  }
  if (result.kind === 'forbidden' || result.kind === 'not_found') {
    const fallback = result.kind === 'forbidden'
      ? '当前账号无权查看该操作授权。'
      : '未找到该操作授权记录。';
    ctx.set(requestId, {
      ctrl: null, action: null, state: result.kind,
      error: result.error?.message || fallback, submitting: '', unconfirmed: false,
      ...(preserveActionError ? {} : { actionError: '' }),
    });
    return null;
  }
  if (result.kind === 'error') {
    ctx.set(requestId, {
      ctrl: null,
      state: entry.action ? 'ready' : 'error',
      error: result.error?.message || '读取操作授权状态失败，请稍后重试。',
    });
    return null;
  }
  if (result.action === null) {
    ctx.map.delete(requestId);
    ctx.emit();
    return null;
  }
  const keepErr = preserveActionError ? entry.actionError : '';
  ctx.set(requestId, {
    ctrl: null, action: result.action, state: 'ready', error: '',
    submitting: '', unconfirmed: false, actionError: keepErr,
  });
  const decisionId = result.action.decisionRequestId;
  if (reloadIfNewDecision && decisionId && !ctx.getUiState().busy
    && !ctx.messages?.querySelector(`article[data-request-id="${decisionId}"]`)) {
    ctx.onReloadActiveHistory?.(ep);
  }
  return result.action;
}

async function handleDeclineDisconnect(ctx, requestId, ep, te) {
  const result = await reconcileAction(requestId);
  if (result.kind === 'aborted' || !ctx.live(ep, te, requestId)) return;
  if (result.kind === 'unauthorized') return leaveOnUnauthorized(ctx, result.error);
  if (result.kind === 'found') {
    if (result.action === null) {
      ctx.map.delete(requestId);
      ctx.emit();
      return;
    }
    const stillPending = result.action.status === 'pending';
    ctx.set(requestId, {
      ctrl: null, action: result.action, state: 'ready', error: '', submitting: '', unconfirmed: false,
      actionError: stillPending ? '连接中断，未能确认拒绝结果。当前操作仍处于待确认状态，请重新选择。' : '',
    });
    if (!stillPending) ctx.onRefreshThreads?.(ep);
    return;
  }
  if (result.kind === 'forbidden' || result.kind === 'not_found') {
    const fallback = result.kind === 'forbidden' ? '当前账号无权查看该操作授权。' : '未找到该操作授权记录。';
    ctx.set(requestId, {
      ctrl: null, action: null, state: result.kind,
      error: result.error?.message || fallback, submitting: '', unconfirmed: false, actionError: '',
    });
    return;
  }
  ctx.set(requestId, {
    ctrl: null, submitting: '', unconfirmed: true,
    actionError: '连接中断，暂无法确认操作决定结果。请先点击「刷新状态」核对，切勿重复提交。',
  });
}

async function submitDecline(ctx, requestId) {
  const entry = ctx.map.get(requestId);
  const action = entry?.action;
  const ui = ctx.getUiState();
  if (!entry || entry.state !== 'ready' || action?.status !== 'pending' || entry.submitting || entry.unconfirmed) return;
  if (!ctx.getAccount() || ui.busy || ui.historyState === 'loading') return;
  const [ep, te] = [ctx.getEpoch(), ctx.getThreadEpoch()];
  entry.ctrl?.abort();
  const ctrl = new AbortController();
  ctx.set(requestId, { ctrl, submitting: 'decline', actionError: '', error: '' });
  try {
    const nextAction = await declineWebAction(requestId, {
      actionId: action.id,
      expectedVersion: action.version,
      eventId: createRequestUuid(),
    }, ctrl.signal);
    if (!ctx.live(ep, te, requestId)) return;
    ctx.set(requestId, {
      ctrl: null, action: nextAction, state: 'ready', error: '',
      submitting: '', unconfirmed: false, actionError: '',
    });
    ctx.onRefreshThreads?.(ep);
  } catch (err) {
    if (err?.name === 'AbortError' || !ctx.live(ep, te, requestId)) return;
    if (err.status === 401) return leaveOnUnauthorized(ctx, err);
    if (isAmbiguousFailure(err)) {
      await handleDeclineDisconnect(ctx, requestId, ep, te);
      return;
    }
    ctx.set(requestId, {
      ctrl: null, submitting: '',
      actionError: err.message || '拒绝操作失败，请刷新状态后重试。',
    });
    if ([403, 404, 409].includes(err.status)) {
      ctx.set(requestId, { unconfirmed: true });
      await loadActionStatus(ctx, requestId, { preserveActionError: err.status === 409 });
    }
  }
}

async function handleApproveDisconnect(ctx, requestId, stream, { epoch, myThreadEpoch, allowResume }) {
  const result = await reconcileAction(requestId);
  if (result.kind === 'aborted' || !ctx.live(epoch, myThreadEpoch, requestId)) return;
  const streamCtrl = ctx.getStreamCtrl();
  if (result.kind === 'unauthorized') {
    streamCtrl.rollbackActionStream(stream, epoch, myThreadEpoch);
    leaveOnUnauthorized(ctx, result.error);
    return;
  }
  if (result.kind === 'found') {
    if (result.action?.decisionRequestId) {
      ctx.set(requestId, {
        ctrl: null, action: result.action, state: 'ready', error: '',
        submitting: '', unconfirmed: false, actionError: '',
      });
      await streamCtrl.reconcileApprovedStream(stream, result.action.decisionRequestId, {
        epoch, myThreadEpoch, allowResume,
      });
      return;
    }
    streamCtrl.rollbackActionStream(stream, epoch, myThreadEpoch);
    if (result.action === null) {
      ctx.map.delete(requestId);
      ctx.emit();
      return;
    }
    const stillPending = result.action.status === 'pending';
    ctx.set(requestId, {
      ctrl: null, action: result.action, state: 'ready', error: '', submitting: '', unconfirmed: false,
      actionError: stillPending ? '连接中断，未能确认操作批准是否已受理。当前操作仍处于待确认状态，请核对后重新选择。' : '',
    });
    return;
  }
  streamCtrl.rollbackActionStream(stream, epoch, myThreadEpoch);
  if (result.kind === 'forbidden' || result.kind === 'not_found') {
    const fallback = result.kind === 'forbidden' ? '当前账号无权查看该操作授权。' : '未找到该操作授权记录。';
    ctx.set(requestId, {
      ctrl: null, action: null, state: result.kind,
      error: result.error?.message || fallback, submitting: '', unconfirmed: false, actionError: '',
    });
    return;
  }
  ctx.set(requestId, {
    ctrl: null, submitting: '', unconfirmed: true,
    actionError: '连接中断，暂无法确认操作批准结果。请先点击「刷新状态」核对，切勿重复提交。',
  });
}

async function submitApprove(ctx, requestId) {
  const entry = ctx.map.get(requestId);
  const action = entry?.action;
  const ui = ctx.getUiState();
  if (!entry || entry.state !== 'ready' || action?.status !== 'pending' || entry.submitting || entry.unconfirmed) return;
  if (!ctx.getAccount() || ui.busy || ui.historyState === 'loading') return;
  const [ep, te] = [ctx.getEpoch(), ctx.getThreadEpoch()];
  entry.ctrl?.abort();
  ctx.set(requestId, { ctrl: null, submitting: 'approve', actionError: '', error: '' });
  const started = await ctx.getStreamCtrl().approveAction({
    sourceRequestId: requestId,
    action,
    onAccepted: decisionRequestId => {
      if (!ctx.live(ep, te, requestId)) return;
      ctx.set(requestId, {
        action: { id: action.id, requestId, status: 'running', decisionRequestId },
        state: 'ready', error: '', submitting: '', unconfirmed: false, actionError: '',
      });
    },
    onReject: failure => {
      if (!ctx.live(ep, te, requestId)) return;
      ctx.set(requestId, {
        submitting: '',
        actionError: failure.message || '提交批准失败，请刷新状态后重试。',
      });
      if ([403, 404, 409].includes(failure.status)) {
        ctx.set(requestId, { unconfirmed: true });
        loadActionStatus(ctx, requestId, { preserveActionError: failure.status === 409 });
      }
    },
    onDisconnect: (stream, opts) => handleApproveDisconnect(ctx, requestId, stream, opts),
  });
  if (!started && ctx.live(ep, te, requestId)) {
    ctx.set(requestId, { submitting: '' });
  }
}

export function createActionController(deps) {
  const ctx = {
    ...deps,
    map: new Map(),
    live: (ep, te, id) => ep === deps.getEpoch() && te === deps.getThreadEpoch() && ctx.map.has(id),
    emit() {
      const box = deps.messages;
      const following = box && (box.scrollHeight - box.scrollTop - box.clientHeight < 64);
      const webActions = [...ctx.map.values()].map(({ turn, ctrl, ...rest }) => rest);
      deps.onPatch({ webActions });
      if (following && webActions.length) box.scrollTop = box.scrollHeight;
    },
    set(id, patch) {
      if (!ctx.map.has(id)) return;
      Object.assign(ctx.map.get(id), patch);
      ctx.emit();
    },
  };

  function bindAction(turn, rawAction) {
    const parsed = parseWebAction(rawAction);
    if (!parsed || !turn?.id || parsed.requestId !== turn.id) return null;
    registerActionTurn(ctx, turn, {
      action: parsed, state: 'ready', error: '', submitting: '', actionError: '', unconfirmed: false,
    });
    ctx.emit();
    return parsed;
  }

  function syncTurn(turn) {
    if (!turn?.id || !registerActionTurn(ctx, turn)) return null;
    ctx.emit();
    return loadActionStatus(ctx, turn.id);
  }

  function handleStreamSettled(stream, outcome) {
    const nextAction = outcome?.action ? parseWebAction(outcome.action) : null;
    if (nextAction && stream?.turn) {
      bindAction(stream.turn, nextAction);
    } else if (outcome?.actionAvailable && stream?.turn) {
      syncTurn(stream.turn);
    }
    const refreshed = new Set();
    if (stream?.sourceRequestId && ctx.map.has(stream.sourceRequestId)) {
      refreshed.add(stream.sourceRequestId);
      loadActionStatus(ctx, stream.sourceRequestId);
    }
    if (stream?.requestId) {
      for (const entry of ctx.map.values()) {
        if (entry.action?.decisionRequestId === stream.requestId && !refreshed.has(entry.requestId)) {
          loadActionStatus(ctx, entry.requestId);
        }
      }
    }
  }

  function abort() {
    ctx.map.forEach(entry => {
      entry.ctrl?.abort();
      entry.ctrl = null;
    });
  }

  return {
    bindAction,
    syncTurn,
    handleStreamSettled,
    refresh: id => loadActionStatus(ctx, id, { reloadIfNewDecision: true }),
    approve: id => submitApprove(ctx, id),
    decline: id => submitDecline(ctx, id),
    abort,
    clear() {
      abort();
      ctx.map.clear();
      ctx.emit();
    },
  };
}
