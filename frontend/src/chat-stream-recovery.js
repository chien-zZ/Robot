import { readDurableResponse, reconcileRequest } from './chat-durable.js';
import { applyTurnEvent, clearTurnRetry, resetTurnForRunning, setTurnOutcome } from './chat-transcript.js';
import { authErrorReason, isTemporaryAccount, isTemporaryAuthError } from './temporary-access.js';

export function leaveUnauthorized(ctx, err) {
  const mode = isTemporaryAccount(ctx.getAccount?.()) || isTemporaryAuthError(err) ? 'pass' : 'login';
  ctx.onLeave({ mode, error: authErrorReason(err) });
}

export function isStreamCurrent(ctx, stream, epoch, myThreadEpoch) {
  return epoch === ctx.getEpoch()
    && myThreadEpoch === ctx.getThreadEpoch()
    && ctx.activeStream === stream
    && stream.jobId === ctx.activeJobId;
}

export function clearMatchingUnconfirmed(ctx, requestId) {
  if (requestId && ctx.unconfirmedSubmit?.requestId === requestId) {
    ctx.unconfirmedSubmit = null;
  }
}

export function bindThreadIfDraft(ctx, stream, threadId, isCurrent) {
  if (!threadId) return;
  if (stream) stream.threadId = threadId;
  if (isCurrent() && ctx.getUiState().activeThreadId !== threadId) {
    ctx.onBindThread?.(threadId);
    ctx.onWriteHash(threadId);
    ctx.onPatch({ activeThreadId: threadId });
  }
}

export function rollbackUnaccepted(ctx, stream, text, errorMessage, { keepUnconfirmed = false, restoreInput = true } = {}) {
  if (ctx.activeStream === stream) ctx.activeStream = null;
  if (!keepUnconfirmed) clearMatchingUnconfirmed(ctx, stream.requestId);
  ctx.removeTurnAction(stream.turn);
  stream.turn.user.turn.remove();
  stream.turn.reply.turn.remove();
  const hasRemaining = Boolean(ctx.messages.querySelector('article'));
  const ui = ctx.getUiState();
  ctx.onPatch({
    ...(restoreInput ? { input: !ui.input.trim() ? text : ui.input } : {}),
    busy: false, canStop: false, stopping: false,
    hasTurns: hasRemaining,
    showEmpty: !hasRemaining && !ui.activeThreadId,
    status: '', error: errorMessage,
  });
}

export function applySnapshot(ctx, stream, snapshot, { epoch, myThreadEpoch, isCurrent }) {
  const { request, thread, retryable } = snapshot;
  const travelDemo = ctx.getUiState?.()?.travelDemo === true;
  const resolvedThreadId = thread?.id || request.threadId;
  if (request.mode !== undefined) stream.turn.mode = request.mode || null;
  if (request.travelRequestId) stream.turn.travelRequestId = request.travelRequestId;
  bindThreadIfDraft(ctx, stream, resolvedThreadId, isCurrent);
  if (request.status === 'running') {
    ctx.markRunning(resolvedThreadId, request.id);
    if (isCurrent()) {
      resetTurnForRunning(stream.turn, '正在后台生成回答…', { progress: request.progress, clearProgress: false });
      ctx.onPatch({ busy: true, canStop: true, stopping: false, status: '' });
      if (travelDemo) {
        if (request.travelRequestId) ctx.onTravelLinked?.(request.travelRequestId);
        else if (request.mode === 'travel_draft') ctx.onTravelSettled?.(stream.turn, { confirmed: true });
      }
      ctx.attachResume(epoch, myThreadEpoch, resolvedThreadId, request.id, stream.turn);
    }
    if (epoch === ctx.getEpoch()) ctx.onRefreshThreads(epoch);
    return;
  }
  ctx.clearRunning(resolvedThreadId, request.id);
  if (isCurrent()) {
    if (ctx.activeStream === stream) ctx.activeStream = null;
    const allowRetry = Boolean(retryable) && request.retryable !== false
      && request.mode !== 'travel_draft' && !request.travelRequestId;
    setTurnOutcome(stream.turn, {
      status: request.status,
      answer: request.answer,
      citationStates: request.citationStates,
      error: request.error,
      progress: request.progress,
      retryable: allowRetry,
      onRetry: turn => ctx.retryTurn(turn),
    });
    ctx.onPatch({ busy: false, canStop: false, stopping: false, status: '' });
    ctx.onActionStreamSettled?.(stream, {
      status: request.status,
      actionAvailable: Boolean(request.actionAvailable),
    });
    if (travelDemo) {
      if (request.travelRequestId) ctx.onTravelLinked?.(request.travelRequestId);
      else if (request.mode === 'travel_draft') ctx.onTravelSettled?.(stream.turn, { confirmed: true });
    }
  }
  if (epoch === ctx.getEpoch()) ctx.onRefreshThreads(epoch);
}

export async function refreshUnconfirmedTurn(ctx, turnState) {
  if (!turnState?.id || !ctx.getAccount() || ctx.getUiState().busy || ctx.activeStream || ctx.refreshing) return;
  const epoch = ctx.getEpoch();
  const myThreadEpoch = ctx.getThreadEpoch();
  const refreshId = ++ctx.refreshSeq;
  ctx.refreshing = true;
  ctx.onPatch({ status: '正在查询回答状态…', error: '' });
  const isRefreshCurrent = () => epoch === ctx.getEpoch()
    && myThreadEpoch === ctx.getThreadEpoch()
    && refreshId === ctx.refreshSeq
    && !ctx.activeStream
    && Boolean(turnState.user.turn.isConnected);
  try {
    const result = await reconcileRequest(turnState.id);
    if (!isRefreshCurrent()) return;
    if (result.kind === 'unauthorized') return leaveUnauthorized(ctx, result.error);
    if (result.kind === 'found') {
      const stub = { requestId: turnState.id, threadId: ctx.getUiState().activeThreadId, turn: turnState };
      applySnapshot(ctx, stub, result.snapshot, { epoch, myThreadEpoch, isCurrent: isRefreshCurrent });
      return;
    }
    ctx.onPatch({ status: '', error: result.error?.message || '仍无法确认回答状态，请稍后再试。' });
  } finally {
    if (refreshId === ctx.refreshSeq) ctx.refreshing = false;
  }
}

export async function handleStreamDisconnect(ctx, stream, { epoch, myThreadEpoch, allowResume }) {
  const isCurrent = () => isStreamCurrent(ctx, stream, epoch, myThreadEpoch);
  const result = await reconcileRequest(stream.requestId);
  if (epoch !== ctx.getEpoch()) return;
  if (result.kind === 'unauthorized') return leaveUnauthorized(ctx, result.error);
  if (result.kind === 'found') {
    const { request, thread } = result.snapshot;
    const resolvedThreadId = thread?.id || request.threadId;
    stream.accepted = true;
    clearMatchingUnconfirmed(ctx, request.id || stream.requestId);
    if (request.status === 'running' && allowResume) {
      bindThreadIfDraft(ctx, stream, resolvedThreadId, isCurrent);
      ctx.markRunning(resolvedThreadId, request.id);
      if (isCurrent()) {
        resetTurnForRunning(stream.turn, '正在后台生成回答…', { progress: request.progress, clearProgress: false });
        ctx.attachResume(epoch, myThreadEpoch, resolvedThreadId, request.id, stream.turn, { allowResume: false });
      }
      ctx.onRefreshThreads(epoch);
      return;
    }
    if (request.status === 'running' && !allowResume && isCurrent()) {
      bindThreadIfDraft(ctx, stream, resolvedThreadId, isCurrent);
      ctx.activeStream = null;
      setTurnOutcome(stream.turn, {
        status: 'failed',
        unconfirmed: true,
        progress: request.progress,
        error: '流连接多次中断，任务仍在后台运行，可点击刷新状态查看结果。',
        onRefreshStatus: turn => refreshUnconfirmedTurn(ctx, turn),
      });
      ctx.onPatch({ busy: false, canStop: false, stopping: false, status: '' });
      ctx.onEnsurePoll(epoch);
      return;
    }
    applySnapshot(ctx, stream, result.snapshot, { epoch, myThreadEpoch, isCurrent });
    return;
  }
  if (!isCurrent()) return;
  if (!stream.accepted && stream.mode === 'send') {
    ctx.unconfirmedSubmit = {
      requestId: stream.requestId,
      threadId: stream.targetThreadId ?? null,
      question: stream.turn.question,
    };
    const msg = result.kind === 'not_found'
      ? '连接中断，未能确认问题是否已提交。重新发送将沿用同一请求编号，不会重复生成。'
      : '发送状态未确认，请检查连接后重试（将沿用同一请求编号，不会重复生成）。';
    rollbackUnaccepted(ctx, stream, stream.turn.question, msg, { keepUnconfirmed: true });
    return;
  }
  ctx.activeStream = null;
  setTurnOutcome(stream.turn, {
    status: 'failed',
    unconfirmed: true,
    error: '连接中断，暂无法确认回答状态。',
    onRefreshStatus: turn => refreshUnconfirmedTurn(ctx, turn),
  });
  ctx.onPatch({ busy: false, canStop: false, stopping: false, status: '' });
  ctx.onRefreshThreads(epoch);
}

export async function consumeDurableStream(ctx, response, stream, { epoch, myThreadEpoch, allowResume = true }) {
  const isCurrent = () => isStreamCurrent(ctx, stream, epoch, myThreadEpoch);
  const outcome = await readDurableResponse(response, {
    isStillCurrent: isCurrent,
    onStart: item => {
      stream.accepted = true;
      if (item.id) stream.requestId = item.id;
      if (item.threadId) stream.threadId = item.threadId;
      clearMatchingUnconfirmed(ctx, stream.requestId);
      if (epoch === ctx.getEpoch() && stream.threadId) {
        ctx.markRunning(stream.threadId, stream.requestId);
        if (isCurrent()) {
          applyTurnEvent(stream.turn, item);
          bindThreadIfDraft(ctx, stream, stream.threadId, isCurrent);
          stream.onAccepted?.(stream.requestId);
          ctx.onPatch({ busy: true, canStop: true, stopping: false });
        }
        ctx.onRefreshThreads(epoch);
      }
    },
    onEvent: item => {
      if (!isCurrent()) return;
      if (item.type === 'error' && isTemporaryAuthError(item)) return;
      const following = ctx.messages.scrollHeight - ctx.messages.scrollTop - ctx.messages.clientHeight < 48;
      applyTurnEvent(stream.turn, item, { onRetry: turn => ctx.retryTurn(turn) });
      if (following) ctx.messages.scrollTop = ctx.messages.scrollHeight;
    },
    onSnapshot: snapshot => {
      stream.accepted = true;
      stream.threadId = snapshot.request.threadId;
      stream.requestId = snapshot.request.id;
      clearMatchingUnconfirmed(ctx, stream.requestId);
      if (isCurrent()) stream.onAccepted?.(stream.requestId);
      applySnapshot(ctx, stream, snapshot, { epoch, myThreadEpoch, isCurrent });
    },
  });
  if (outcome.outcome === 'error' && isTemporaryAuthError(outcome)) {
    stream.transportEnded = true;
    ctx.clearRunning(stream.threadId, stream.requestId);
    if (ctx.activeStream === stream) ctx.activeStream = null;
    if (epoch === ctx.getEpoch()) leaveUnauthorized(ctx, outcome);
    return;
  }
  if (outcome.outcome === 'done' || outcome.outcome === 'error') {
    stream.transportEnded = true;
    ctx.clearRunning(stream.threadId, stream.requestId);
    if (isCurrent()) {
      ctx.activeStream = null;
      ctx.onPatch({ busy: false, canStop: false, stopping: false, status: '' });
      ctx.onActionStreamSettled?.(stream, outcome);
      const travelDemo = ctx.getUiState?.()?.travelDemo === true;
      const linkedId = outcome.travelRequestId || stream.turn?.travelRequestId || null;
      if (linkedId) {
        stream.turn.travelRequestId = linkedId;
        stream.turn.retryable = false;
        clearTurnRetry(stream.turn);
        if (travelDemo) ctx.onTravelLinked?.(linkedId);
      } else if (travelDemo && stream.turn?.mode === 'travel_draft') {
        ctx.onTravelSettled?.(stream.turn, { confirmed: true });
      } else if (travelDemo) {
        ctx.onTravelSettled?.(stream.turn, { confirmed: false });
      }
    }
    if (epoch === ctx.getEpoch()) ctx.onRefreshThreads(epoch);
    return;
  }
  if (outcome.outcome === 'disconnected') {
    stream.transportEnded = true;
    if (!stream.stopping) {
      if (stream.mode === 'action_approve' && stream.onDisconnect) {
        await stream.onDisconnect(stream, { epoch, myThreadEpoch, allowResume });
      } else {
        await handleStreamDisconnect(ctx, stream, { epoch, myThreadEpoch, allowResume });
      }
    }
  }
}
