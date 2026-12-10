import { readDurableResponse, reconcileRequest } from './chat-durable.js';
import { applyTurnEvent, resetTurnForRunning, setTurnOutcome } from './chat-transcript.js';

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

export function rollbackUnaccepted(ctx, stream, text, errorMessage, { keepUnconfirmed = false } = {}) {
  if (ctx.activeStream === stream) ctx.activeStream = null;
  if (!keepUnconfirmed) clearMatchingUnconfirmed(ctx, stream.requestId);
  ctx.removeTurnAction(stream.turn);
  stream.turn.user.turn.remove();
  stream.turn.reply.turn.remove();
  const hasRemaining = Boolean(ctx.messages.querySelector('article'));
  const ui = ctx.getUiState();
  ctx.onPatch({
    input: !ui.input.trim() ? text : ui.input,
    busy: false, canStop: false, stopping: false,
    hasTurns: hasRemaining,
    showEmpty: !hasRemaining && !ui.activeThreadId,
    status: '', error: errorMessage,
  });
}

export function applySnapshot(ctx, stream, snapshot, { epoch, myThreadEpoch, isCurrent }) {
  const { request, thread, retryable } = snapshot;
  const resolvedThreadId = thread?.id || request.threadId;
  bindThreadIfDraft(ctx, stream, resolvedThreadId, isCurrent);
  if (request.status === 'running') {
    ctx.markRunning(resolvedThreadId, request.id);
    if (isCurrent()) {
      resetTurnForRunning(stream.turn, '正在后台生成回答…');
      ctx.onPatch({ busy: true, canStop: true, stopping: false, status: '' });
      ctx.attachResume(epoch, myThreadEpoch, resolvedThreadId, request.id, stream.turn);
    }
    if (epoch === ctx.getEpoch()) ctx.onRefreshThreads(epoch);
    return;
  }
  ctx.clearRunning(resolvedThreadId, request.id);
  if (isCurrent()) {
    if (ctx.activeStream === stream) ctx.activeStream = null;
    setTurnOutcome(stream.turn, {
      status: request.status,
      answer: request.answer,
      error: request.error,
      retryable,
      onRetry: turn => ctx.retryTurn(turn),
    });
    ctx.onPatch({ busy: false, canStop: false, stopping: false, status: '' });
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
    if (result.kind === 'unauthorized') return ctx.onLeave({ error: '登录会话已过期，请重新登录。' });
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
  if (result.kind === 'unauthorized') return ctx.onLeave({ error: '登录会话已过期，请重新登录。' });
  if (result.kind === 'found') {
    const { request, thread } = result.snapshot;
    const resolvedThreadId = thread?.id || request.threadId;
    stream.accepted = true;
    clearMatchingUnconfirmed(ctx, request.id || stream.requestId);
    if (request.status === 'running' && allowResume) {
      bindThreadIfDraft(ctx, stream, resolvedThreadId, isCurrent);
      ctx.markRunning(resolvedThreadId, request.id);
      if (isCurrent()) {
        resetTurnForRunning(stream.turn, '正在后台生成回答…');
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
          ctx.onPatch({ busy: true, canStop: true, stopping: false });
        }
        ctx.onRefreshThreads(epoch);
      }
    },
    onEvent: item => {
      if (!isCurrent()) return;
      const following = ctx.messages.scrollHeight - ctx.messages.scrollTop - ctx.messages.clientHeight < 48;
      applyTurnEvent(stream.turn, item, { onRetry: turn => ctx.retryTurn(turn) });
      if (following) ctx.messages.scrollTop = ctx.messages.scrollHeight;
    },
    onSnapshot: snapshot => {
      stream.accepted = true;
      stream.threadId = snapshot.request.threadId;
      stream.requestId = snapshot.request.id;
      clearMatchingUnconfirmed(ctx, stream.requestId);
      applySnapshot(ctx, stream, snapshot, { epoch, myThreadEpoch, isCurrent });
    },
  });
  if (outcome.outcome === 'done' || outcome.outcome === 'error') {
    stream.transportEnded = true;
    ctx.clearRunning(stream.threadId, stream.requestId);
    if (isCurrent()) {
      ctx.activeStream = null;
      ctx.onPatch({ busy: false, canStop: false, stopping: false, status: '' });
    }
    if (epoch === ctx.getEpoch()) ctx.onRefreshThreads(epoch);
    return;
  }
  if (outcome.outcome === 'disconnected') {
    stream.transportEnded = true;
    if (!stream.stopping) {
      await handleStreamDisconnect(ctx, stream, { epoch, myThreadEpoch, allowResume });
    }
  }
}
