import {
  createRequestUuid, openApproveWebActionStream, openDurableChatStream, openResumeStream,
  openRetryStream, stopChatRequest,
} from './chat-api.js';
import { isRetryableStatus, readHttpError, reconcileRequest } from './chat-durable.js';
import { cloneProgressSnapshot } from './chat-progress.js';
import { createLiveTurn, resetTurnForRunning, setTurnOutcome } from './chat-transcript.js';
import {
  applySnapshot, clearMatchingUnconfirmed, consumeDurableStream,
  handleStreamDisconnect, isStreamCurrent, leaveUnauthorized, rollbackUnaccepted,
} from './chat-stream-recovery.js';

function isAmbiguousError(failure) {
  return failure?.kind === 'network' || failure?.status === 502 || failure?.status === 504;
}

function nextStream(ctx, fields) {
  const jobId = ++ctx.jobSeq;
  ctx.activeJobId = jobId;
  const stream = {
    jobId,
    controller: new AbortController(),
    stopping: false,
    detached: false,
    transportEnded: false,
    ...fields,
  };
  ctx.activeStream = stream;
  return stream;
}

async function attachResumeStream(ctx, epoch, myThreadEpoch, threadId, requestId, turn, { allowResume = true } = {}) {
  ctx.detach();
  const stream = nextStream(ctx, {
    requestId, threadId, targetThreadId: threadId, turn, accepted: true, mode: 'resume',
  });
  ctx.markRunning(threadId, requestId);
  ctx.onPatch({ busy: true, canStop: true, stopping: false, status: '' });
  try {
    const response = await openResumeStream(requestId, stream.controller.signal);
    if (!isStreamCurrent(ctx, stream, epoch, myThreadEpoch)) return;
    if (response.status === 401) return leaveUnauthorized(ctx, await readHttpError(response));
    await consumeDurableStream(ctx, response, stream, { epoch, myThreadEpoch, allowResume });
  } catch (failure) {
    if (failure?.name === 'AbortError' || !isStreamCurrent(ctx, stream, epoch, myThreadEpoch)) return;
    if (failure.status === 401) return leaveUnauthorized(ctx, failure);
    await handleStreamDisconnect(ctx, stream, { epoch, myThreadEpoch, allowResume: false });
  }
}

async function stopActiveStream(ctx) {
  const stream = ctx.activeStream;
  if (!ctx.getAccount() || !stream || !stream.accepted || stream.stopping) return;
  const epoch = ctx.getEpoch();
  const myThreadEpoch = ctx.getThreadEpoch();
  const isCurrent = () => isStreamCurrent(ctx, stream, epoch, myThreadEpoch);
  stream.stopping = true;
  ctx.onPatch({ stopping: true, status: '正在停止生成…', error: '' });
  try {
    const snapshot = await stopChatRequest(stream.requestId);
    if (epoch !== ctx.getEpoch()) return;
    stream.controller.abort();
    applySnapshot(ctx, stream, snapshot, { epoch, myThreadEpoch, isCurrent });
    if (myThreadEpoch === ctx.getThreadEpoch()) ctx.onFocusQuestion();
  } catch (failure) {
    if (epoch !== ctx.getEpoch()) return;
    if (failure.status === 401) return leaveUnauthorized(ctx, failure);
    stream.stopping = false;
    if (!isCurrent()) return;
    if (stream.transportEnded) {
      await handleStreamDisconnect(ctx, stream, { epoch, myThreadEpoch, allowResume: true });
      return;
    }
    ctx.onPatch({ stopping: false, status: '', error: failure.message || '停止生成失败，请重试。' });
  }
}

async function retryTurnRequest(ctx, turnState) {
  const ui = ctx.getUiState();
  if (!ctx.getAccount() || !turnState?.id || turnState.retryable === false || ctx.activeStream || ui.busy || ui.historyState === 'loading') return;
  const epoch = ctx.getEpoch();
  const myThreadEpoch = ctx.getThreadEpoch();
  const threadId = ui.activeThreadId;
  const prevStatus = turnState.status || 'failed';
  const { body, citationStates } = turnState;
  const prevNote = turnState.note.textContent;
  const prevRetryable = turnState.retryable;
  const prevProgress = cloneProgressSnapshot(turnState.progress);
  resetTurnForRunning(turnState, '正在重新生成…', { clearProgress: true });
  const stream = nextStream(ctx, {
    requestId: turnState.id, threadId, targetThreadId: threadId, turn: turnState, accepted: false, mode: 'retry',
  });
  const isCurrent = () => isStreamCurrent(ctx, stream, epoch, myThreadEpoch);
  ctx.onPatch({ busy: true, canStop: false, stopping: false, error: '', status: '' });
  try {
    const response = await openRetryStream(turnState.id, stream.controller.signal);
    if (epoch !== ctx.getEpoch()) return;
    if (response.status === 401) return leaveUnauthorized(ctx, await readHttpError(response));
    await consumeDurableStream(ctx, response, stream, { epoch, myThreadEpoch, allowResume: true });
  } catch (failure) {
    if (failure?.name === 'AbortError' || epoch !== ctx.getEpoch()) return;
    if (failure.status === 401) return leaveUnauthorized(ctx, failure);
    if (failure.status === 409) {
      const check = await reconcileRequest(turnState.id);
      if (epoch !== ctx.getEpoch()) return;
      if (check.kind === 'unauthorized') return leaveUnauthorized(ctx, check.error);
      if (check.kind === 'found') {
        applySnapshot(ctx, stream, check.snapshot, { epoch, myThreadEpoch, isCurrent });
        return;
      }
      if (!isCurrent()) return;
    }
    if (isAmbiguousError(failure)) {
      await handleStreamDisconnect(ctx, stream, { epoch, myThreadEpoch, allowResume: true });
      return;
    }
    if (!isCurrent()) return;
    ctx.clearRunning(threadId, turnState.id);
    ctx.activeStream = null;
    setTurnOutcome(turnState, {
      status: prevStatus,
      answer: body,
      citationStates,
      error: prevNote,
      progress: prevProgress,
      retryable: prevRetryable !== false && isRetryableStatus(prevStatus),
      onRetry: t => ctx.retryTurn(t),
    });
    ctx.onPatch({ busy: false, canStop: false, stopping: false, error: failure.message || '重新生成失败，请稍后重试。' });
  }
}

async function handleSubmitFailure(ctx, stream, { failure, text, targetThreadId, epoch, myThreadEpoch }) {
  if (failure?.name === 'AbortError' || epoch !== ctx.getEpoch()) return;
  if (failure.status === 401) return ctx.onLeave({ error: '登录会话已过期，请重新登录。' });
  const isCurrent = () => isStreamCurrent(ctx, stream, epoch, myThreadEpoch);
  if (isAmbiguousError(failure)) {
    const check = await reconcileRequest(stream.requestId);
    if (epoch !== ctx.getEpoch()) return;
    if (check.kind === 'unauthorized') return leaveUnauthorized(ctx, check.error);
    if (check.kind === 'found') {
      stream.accepted = true;
      stream.threadId = check.snapshot.request.threadId;
      clearMatchingUnconfirmed(ctx, check.snapshot.request.id || stream.requestId);
      applySnapshot(ctx, stream, check.snapshot, { epoch, myThreadEpoch, isCurrent });
      ctx.onRefreshThreads(epoch);
      return;
    }
    if (!isCurrent()) return;
    ctx.unconfirmedSubmit = {
      requestId: stream.requestId, threadId: targetThreadId ?? null, question: text,
    };
    const msg = check.kind === 'not_found'
      ? '连接中断，未能确认问题是否已提交。重新发送将沿用同一请求编号，不会重复生成。'
      : '发送状态未确认，请检查连接后重试（将沿用同一请求编号，不会重复生成）。';
    rollbackUnaccepted(ctx, stream, text, msg, { keepUnconfirmed: true });
    return;
  }
  if (!isCurrent()) return;
  rollbackUnaccepted(ctx, stream, text, failure.message || '发送失败，请稍后重试。');
  if (failure.status === 409 && targetThreadId) ctx.onReloadHistory(epoch, targetThreadId);
  if (failure.status === 404 || failure.status === 409) ctx.onRefreshThreads(epoch);
}

async function submitDurableQuestion(ctx, text) {
  const ui = ctx.getUiState();
  if (!text || ctx.activeStream || ui.busy || ui.historyState === 'loading' || !ctx.getAccount()) return;
  const epoch = ctx.getEpoch();
  const myThreadEpoch = ctx.getThreadEpoch();
  const targetThreadId = ui.activeThreadId || undefined;
  const reusing = ctx.unconfirmedSubmit
    && ctx.unconfirmedSubmit.threadId === (targetThreadId ?? null)
    && ctx.unconfirmedSubmit.question === text;
  const requestId = reusing ? ctx.unconfirmedSubmit.requestId : createRequestUuid();
  const dismissState = ['error', 'forbidden', 'not_found'].includes(ui.historyState);
  if (ui.showEmpty || !ui.hasTurns || dismissState) {
    ctx.onPatch({ showEmpty: false, hasTurns: true, ...(dismissState ? { historyState: 'idle', historyError: '' } : {}) });
  }
  const turn = createLiveTurn(ctx.messages, text, {
    onStatus: ctx.onPatch, onActionChange: ctx.onTurnActionChange, requestId, statusText: '正在等待回答…',
  });
  const stream = nextStream(ctx, {
    requestId, threadId: targetThreadId || null, targetThreadId: targetThreadId ?? null,
    turn, accepted: false, mode: 'send',
  });
  ctx.onPatch({ input: '', busy: true, canStop: false, stopping: false, error: '', status: '' });
  ctx.messages.scrollTop = ctx.messages.scrollHeight;
  try {
    const response = await openDurableChatStream({
      requestId, question: text, threadId: targetThreadId, signal: stream.controller.signal,
    });
    if (epoch !== ctx.getEpoch()) return;
    if (response.status === 401) return leaveUnauthorized(ctx, await readHttpError(response));
    await consumeDurableStream(ctx, response, stream, { epoch, myThreadEpoch, allowResume: true });
  } catch (failure) {
    await handleSubmitFailure(ctx, stream, { failure, text, targetThreadId, epoch, myThreadEpoch });
  }
}

async function submitActionApproval(ctx, { sourceRequestId, action, onAccepted, onReject, onDisconnect }) {
  const ui = ctx.getUiState();
  if (!sourceRequestId || !action || ctx.activeStream || ui.busy || ui.historyState === 'loading' || !ctx.getAccount()) {
    return false;
  }
  const epoch = ctx.getEpoch();
  const myThreadEpoch = ctx.getThreadEpoch();
  const eventId = createRequestUuid();
  const threadId = action.threadId || ui.activeThreadId || null;
  const turn = createLiveTurn(ctx.messages, '已确认本次操作。', {
    onStatus: ctx.onPatch,
    onActionChange: ctx.onTurnActionChange,
    requestId: eventId,
    noRetry: true,
    statusText: '正在执行已批准的操作…',
  });
  const stream = nextStream(ctx, {
    requestId: eventId,
    threadId,
    targetThreadId: threadId,
    turn,
    accepted: false,
    mode: 'action_approve',
    sourceRequestId,
    onAccepted,
    onDisconnect,
  });
  ctx.onPatch({ busy: true, canStop: false, stopping: false, error: '', status: '' });
  ctx.messages.scrollTop = ctx.messages.scrollHeight;
  try {
    const response = await openApproveWebActionStream(sourceRequestId, {
      actionId: action.id,
      expectedVersion: action.version,
      eventId,
    }, stream.controller.signal);
    if (epoch !== ctx.getEpoch()) return true;
    if (response.status === 401) {
      leaveUnauthorized(ctx, await readHttpError(response));
      return true;
    }
    await consumeDurableStream(ctx, response, stream, { epoch, myThreadEpoch, allowResume: true });
    return true;
  } catch (failure) {
    if (failure?.name === 'AbortError' || epoch !== ctx.getEpoch()) return true;
    if (failure.status === 401) {
      leaveUnauthorized(ctx, failure);
      return true;
    }
    if (!failure.status || failure.status >= 500 || failure.status === 408) {
      await onDisconnect?.(stream, { epoch, myThreadEpoch, allowResume: true });
      return true;
    }
    if (!isStreamCurrent(ctx, stream, epoch, myThreadEpoch)) return true;
    rollbackUnaccepted(ctx, stream, '', '', { restoreInput: false });
    onReject?.(failure);
    return true;
  }
}

async function reconcileApprovedActionStream(ctx, stream, decisionRequestId, { epoch, myThreadEpoch, allowResume }) {
  if (!isStreamCurrent(ctx, stream, epoch, myThreadEpoch)) return;
  const existing = decisionRequestId
    ? ctx.messages.querySelector(`article[data-request-id="${decisionRequestId}"]`)
    : null;
  if (existing && existing !== stream.turn.user.turn && existing !== stream.turn.reply.turn) {
    rollbackUnaccepted(ctx, stream, '', '', { restoreInput: false });
    return;
  }
  stream.accepted = true;
  stream.requestId = decisionRequestId;
  stream.turn.id = decisionRequestId;
  stream.turn.user.turn.dataset.requestId = decisionRequestId;
  stream.turn.reply.turn.dataset.requestId = decisionRequestId;
  await handleStreamDisconnect(ctx, stream, { epoch, myThreadEpoch, allowResume });
}

function rollbackApprovedActionStream(ctx, stream, epoch, myThreadEpoch) {
  if (!isStreamCurrent(ctx, stream, epoch, myThreadEpoch)) return;
  rollbackUnaccepted(ctx, stream, '', '', { restoreInput: false });
}

function reconcileRunningThreads(localRunning, activeStream, serverThreads) {
  const byId = new Map(serverThreads.map(item => [item.id, item]));
  for (const [threadId, reqId] of [...localRunning.entries()]) {
    const server = byId.get(threadId);
    if (!server) {
      if (!activeStream || activeStream.threadId !== threadId) localRunning.delete(threadId);
      continue;
    }
    if (server.status !== 'running' && (!reqId || server.requestId === reqId)) localRunning.delete(threadId);
  }
}

export function createStreamController(deps) {
  const localRunning = new Map();
  const computeRunningIds = (threads = deps.getUiState().threads) => {
    const ids = new Set(localRunning.keys());
    for (const item of threads) if (item.status === 'running') ids.add(item.id);
    return [...ids];
  };
  const ctx = {
    ...deps,
    activeStream: null,
    activeJobId: 0,
    jobSeq: 0,
    refreshSeq: 0,
    refreshing: false,
    unconfirmedSubmit: null,
    markRunning(threadId, requestId) {
      if (!threadId) return;
      localRunning.set(threadId, requestId || null);
      deps.onPatch({ runningThreadIds: computeRunningIds() });
    },
    clearRunning(threadId, requestId) {
      if (!threadId) return;
      if (!requestId || localRunning.get(threadId) === requestId) localRunning.delete(threadId);
      deps.onPatch({ runningThreadIds: computeRunningIds() });
    },
    detach({ forceAbort = false } = {}) {
      ctx.refreshSeq += 1;
      ctx.refreshing = false;
      if (!ctx.activeStream) return;
      const stream = ctx.activeStream;
      ctx.activeStream = null;
      ctx.activeJobId = ++ctx.jobSeq;
      stream.detached = true;
      if (forceAbort || stream.accepted) stream.controller.abort();
    },
    attachResume: (epoch, myThreadEpoch, threadId, requestId, turn, opts) =>
      attachResumeStream(ctx, epoch, myThreadEpoch, threadId, requestId, turn, opts),
    retryTurn: turnState => retryTurnRequest(ctx, turnState),
  };

  return {
    computeRunningIds,
    hasActiveStream: () => Boolean(ctx.activeStream),
    hasUnconfirmed: () => Boolean(ctx.unconfirmedSubmit),
    hasBackgroundRunning: (threads = deps.getUiState().threads) =>
      computeRunningIds(threads).some(id => !ctx.activeStream || ctx.activeStream.threadId !== id),
    clearRunning: ctx.clearRunning,
    removeThread(threadId) {
      localRunning.delete(threadId);
      if (ctx.activeStream?.threadId === threadId) ctx.detach({ forceAbort: true });
    },
    detach: ctx.detach,
    resetSession() {
      localRunning.clear();
      ctx.unconfirmedSubmit = null;
      ctx.refreshSeq += 1;
      ctx.refreshing = false;
      ctx.detach({ forceAbort: true });
    },
    clearUnconfirmedIfChanged(val) {
      if (ctx.unconfirmedSubmit && val.trim() !== ctx.unconfirmedSubmit.question) ctx.unconfirmedSubmit = null;
    },
    clearUnconfirmed() { ctx.unconfirmedSubmit = null; },
    reconcileLocalRunning: serverThreads => reconcileRunningThreads(localRunning, ctx.activeStream, serverThreads),
    attachResume: ctx.attachResume,
    stop: () => stopActiveStream(ctx),
    retryTurn: ctx.retryTurn,
    submit: text => submitDurableQuestion(ctx, text),
    approveAction: opts => submitActionApproval(ctx, opts),
    rollbackActionStream: (stream, epoch, myThreadEpoch) =>
      rollbackApprovedActionStream(ctx, stream, epoch, myThreadEpoch),
    reconcileApprovedStream: (stream, decisionRequestId, opts) =>
      reconcileApprovedActionStream(ctx, stream, decisionRequestId, opts),
  };
}
