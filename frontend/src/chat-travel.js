import { createRequestUuid } from './chat-api.js';
import { readDurableResponse } from './chat-durable.js';
import {
  applyTurnEvent, clearTurnRetry, ensureTravelSlot,
  resetTurnForRunning, setTurnOutcome,
} from './chat-transcript.js';
import {
  fetchTravelDraft, fetchTravelStatus, openTravelResumeStream,
  submitTravelDraftAction, TRAVEL_MODE, TRAVEL_RECEIPT_LABELS,
} from './chat-travel-api.js';

const COPY = {
  running: ['处理中', 'accent', '差旅任务正在后台处理，可随时刷新状态。'],
  'waiting:input': ['待补充凭证', 'warn', '可直接回复遗失的票据类型，或在此选择后点击继续办理，系统将沿用原请求编号。'],
  'waiting:confirmation': ['待员工确认', 'accent', '差旅草稿已生成，等待员工核对确认，工单尚未提交。'],
  'waiting:approval': ['待审批', 'accent', '草稿已由员工确认，等待指定审批人审核提交工单。'],
  'waiting:reconciliation': ['结果待核对', 'warn', '写入结果尚待核对，已暂停变更。请保留请求或草稿编号，切勿重复发起。'],
  completed: ['已完成', 'success', '差旅任务已完成。'],
  blocked: ['已暂停', 'danger', '当前条件不足，已暂停生成草稿。'],
  failed: ['执行失败', 'danger', '差旅任务未能完成，请勿重复提交。'],
  cancelled: ['已取消', 'neutral', '差旅任务已取消。'],
  missing_policy_evidence: '未找到可核对的补办规定，本次未生成草稿。',
  policy_conflict: '适用条款存在冲突，已暂停生成草稿。',
  approval_write_unknown: '审批写入结果尚待核对，已冻结后续操作。',
  budget_exhausted: '本任务执行额度已用完，无法继续处理。',
};

export function describeTravelStatus(snap) {
  if (!snap) return { label: '差旅任务', tone: 'neutral', summary: '' };
  const key = snap.status === 'waiting' && snap.waiting_reason
    ? `waiting:${snap.waiting_reason}`
    : snap.status;
  const [label, tone, fallback] = COPY[key] || COPY.cancelled;
  const stop = snap.status !== 'waiting' && snap.stop_reason
    ? (COPY[snap.stop_reason] || `停止原因：${snap.stop_reason}`)
    : '';
  const summary = snap.status === 'completed' && snap.draft_status === 'delivered'
    ? '差旅草稿已审批交付。'
    : (stop || fallback);
  return { label, tone, summary };
}

function classifyLoadError(err, entry) {
  if (err.status === 403) {
    return { state: 'forbidden', error: err.message || '当前账号无权查看该差旅任务。', dropSnapshot: true };
  }
  if (err.status === 404) {
    if (entry.turn.status === 'running') {
      return { state: 'initializing', error: '', dropSnapshot: false };
    }
    return { state: 'not_found', error: err.message || '未找到该差旅任务，可能授权已撤销或重新授予。', dropSnapshot: true };
  }
  return {
    state: entry.snapshot ? 'ready' : 'error',
    error: err.message || '读取差旅任务状态失败，请重试。',
    dropSnapshot: false,
  };
}

function createTaskEntry(turn, container, initial = {}) {
  return {
    key: turn.key,
    requestId: turn.id,
    turn,
    container,
    ctrl: null,
    state: 'idle',
    snapshot: null,
    error: '',
    selectedReceipt: '',
    submitting: false,
    resumeError: '',
    pendingEvent: null,
    draftCtrl: null,
    draftState: 'idle',
    draft: null,
    draftError: '',
    draftSubmitting: false,
    draftActionError: '',
    pendingDraftAction: null,
    reviseReceipt: '',
    revisionNotice: '',
    revisionExhausted: false,
    ...initial,
  };
}

function clearDraftFields() {
  return {
    draft: null, draftState: 'idle', draftError: '', pendingDraftAction: null,
    draftActionError: '', reviseReceipt: '', revisionNotice: '', revisionExhausted: false,
  };
}

function pendingActionMatches(pending, draft) {
  if (!pending || !draft || draft.read_only) return false;
  const { expectedCheckpointVersion, draftVersion, digest, receiptType } = pending.body;
  const sameRef = draft.checkpoint_version === expectedCheckpointVersion
    && draft.draft_version === draftVersion
    && draft.digest === digest;
  if (!sameRef) return false;
  if (pending.action === 'revise') return draft.status === 'draft' && draft.receipt_type !== receiptType;
  return draft.status === (pending.action === 'confirm' ? 'draft' : 'confirmed');
}

function registerConfirmedTurn(ctx, turn, initial = {}) {
  turn.mode = TRAVEL_MODE;
  clearTurnRetry(turn);
  const container = ensureTravelSlot(turn);
  if (!container) return null;
  ctx.knownTurns.set(turn.id, turn);
  const next = ctx.map.has(turn.id)
    ? { ...ctx.map.get(turn.id), turn, container, ...initial }
    : createTaskEntry(turn, container, initial);
  ctx.map.set(turn.id, next);
  return next;
}

async function loadTravelDraft(ctx, id) {
  const entry = ctx.map.get(id);
  if (!ctx.enabled() || !entry || !ctx.getAccount()) return null;
  const [ep, te] = [ctx.getEpoch(), ctx.getThreadEpoch()];
  entry.draftCtrl?.abort();
  const ctrl = new AbortController();
  ctx.set(id, { draftCtrl: ctrl, draftState: entry.draft ? 'refreshing' : 'loading', draftError: '' });
  try {
    const draft = await fetchTravelDraft(id, ctrl.signal);
    if (!ctx.live(ep, te, id)) return null;
    const reset = entry.pendingDraftAction && !pendingActionMatches(entry.pendingDraftAction, draft)
      ? { pendingDraftAction: null, draftActionError: '' }
      : {};
    const clearRevise = draft.read_only || draft.status !== 'draft' || draft.draft_version > 1
      || entry.reviseReceipt === draft.receipt_type ? { reviseReceipt: '' } : {};
    ctx.set(id, { draftCtrl: null, draft, draftState: 'ready', draftError: '', ...reset, ...clearRevise });
    return draft;
  } catch (err) {
    if (err?.name === 'AbortError' || !ctx.live(ep, te, id)) return null;
    if (err.status === 401) return ctx.onLeave({ error: '登录会话已过期，请重新登录。' });
    if (err.status === 403 || err.status === 404) {
      const draftState = err.status === 403 ? 'forbidden' : 'not_found';
      const fallback = draftState === 'forbidden' ? '当前账号无权查看该差旅草稿。' : '未找到差旅草稿，可能授权或依据已失效。';
      ctx.set(id, { draftCtrl: null, draft: null, draftState, draftError: err.message || fallback, pendingDraftAction: null });
      return null;
    }
    ctx.set(id, { draftCtrl: null, draftState: entry.draft ? 'ready' : 'error', draftError: err.message || '读取差旅草稿失败，请重试。' });
    return null;
  }
}

async function loadTravelStatus(ctx, id, { reloadDraft = true } = {}) {
  const entry = ctx.map.get(id);
  if (!ctx.enabled() || !entry || !ctx.getAccount()) return null;
  const [ep, te] = [ctx.getEpoch(), ctx.getThreadEpoch()];
  entry.ctrl?.abort();
  const ctrl = new AbortController();
  ctx.set(id, { ctrl, state: entry.snapshot ? 'refreshing' : 'loading', error: '' });
  try {
    const snap = await fetchTravelStatus(id, ctrl.signal);
    if (!ctx.live(ep, te, id)) return null;
    const pending = entry.pendingEvent;
    const moved = Boolean(
      pending && (snap.checkpoint_version !== pending.expectedCheckpointVersion || snap.waiting_reason !== 'input'),
    );
    const clearSelection = snap.waiting_reason !== 'input' ? { selectedReceipt: '' } : {};
    ctx.set(id, {
      ctrl: null,
      snapshot: snap,
      state: 'ready',
      error: '',
      ...clearSelection,
      ...(!snap.draft_number ? clearDraftFields() : {}),
      ...(moved ? { pendingEvent: null, resumeError: '' } : {}),
    });
    if (reloadDraft && snap.draft_number) await loadTravelDraft(ctx, id);
    return snap;
  } catch (err) {
    if (err?.name === 'AbortError' || !ctx.live(ep, te, id)) return null;
    if (err.status === 401) return ctx.onLeave({ error: '登录会话已过期，请重新登录。' });
    const info = classifyLoadError(err, entry);
    ctx.set(id, {
      ctrl: null,
      state: info.state,
      error: info.error,
      ...(info.dropSnapshot ? { snapshot: null, ...clearDraftFields() } : {}),
    });
    return null;
  }
}

async function discoverTravelTurn(ctx, turn) {
  if (!ctx.enabled() || !turn?.id || !ctx.getAccount()) return null;
  ctx.knownTurns.set(turn.id, turn);
  if (ctx.map.has(turn.id)) return loadTravelStatus(ctx, turn.id);
  const [ep, te] = [ctx.getEpoch(), ctx.getThreadEpoch()];
  const ctrl = new AbortController();
  ctx.probes.add(ctrl);
  try {
    const snap = await fetchTravelStatus(turn.id, ctrl.signal);
    if (ep !== ctx.getEpoch() || te !== ctx.getThreadEpoch() || !turn.reply?.turn?.isConnected) {
      return null;
    }
    registerConfirmedTurn(ctx, turn, { snapshot: snap, state: 'ready', error: '' });
    ctx.emit();
    if (snap.draft_number) await loadTravelDraft(ctx, turn.id);
    return snap;
  } catch (err) {
    if (err?.name === 'AbortError' || ep !== ctx.getEpoch() || te !== ctx.getThreadEpoch()) {
      return null;
    }
    if (err.status === 401) return ctx.onLeave({ error: '登录会话已过期，请重新登录。' });
    return null;
  } finally {
    ctx.probes.delete(ctrl);
  }
}

async function submitTravelResume(ctx, id) {
  const entry = ctx.map.get(id);
  const snap = entry?.snapshot;
  const ui = ctx.getUiState();
  if (!ctx.enabled() || !entry || !ctx.getAccount() || entry.submitting || ui.busy || ui.historyState === 'loading') return;
  if (snap?.status !== 'waiting' || snap.waiting_reason !== 'input' || !entry.selectedReceipt) return;
  const canReuse = entry.pendingEvent?.expectedCheckpointVersion === snap.checkpoint_version
    && entry.pendingEvent?.receiptType === entry.selectedReceipt;
  const body = canReuse
    ? entry.pendingEvent
    : { eventId: createRequestUuid(), expectedCheckpointVersion: snap.checkpoint_version, receiptType: entry.selectedReceipt };
  const [ep, te] = [ctx.getEpoch(), ctx.getThreadEpoch()];
  const prev = {
    status: entry.turn.status || 'completed',
    answer: entry.turn.body || null,
    citationStates: entry.turn.citationStates,
    error: entry.turn.note.textContent,
    retryable: false,
  };
  const ctrl = new AbortController();
  resetTurnForRunning(entry.turn, '正在继续办理差旅草稿…');
  ctx.setBusy(true);
  ctx.set(id, { ctrl, pendingEvent: body, submitting: true, resumeError: '' });
  try {
    const res = await openTravelResumeStream(id, body, ctrl.signal);
    const out = ctx.live(ep, te, id) ? await readDurableResponse(res, {
      isStillCurrent: () => ctx.live(ep, te, id),
      onEvent: item => applyTurnEvent(entry.turn, item),
      onSnapshot: s => setTurnOutcome(entry.turn, {
        status: s.request.status, answer: s.request.answer, error: s.request.error, retryable: false,
        citationStates: s.request.citationStates,
      }),
    }) : null;
    if (!ctx.live(ep, te, id)) return;
    if (out?.outcome === 'disconnected') throw Object.assign(Error('连接中断'), { kind: 'network' });
    ctx.set(id, { ctrl: null, submitting: false, pendingEvent: null, resumeError: '' });
    ctx.onRefreshThreads?.(ep);
    await loadTravelStatus(ctx, id);
  } catch (err) {
    if (err?.name === 'AbortError' || !ctx.live(ep, te, id)) return;
    if (err.status === 401) return ctx.onLeave({ error: '登录会话已过期，请重新登录。' });
    if (!entry.turn.body.trim()) setTurnOutcome(entry.turn, prev);
    const ambiguous = err?.kind === 'network' || err?.status === 502 || err?.status === 504;
    const keepPending = ambiguous || err.status === 503;
    ctx.set(id, {
      ctrl: null,
      submitting: false,
      ...(keepPending ? {} : { pendingEvent: null }),
      resumeError: ambiguous ? '' : (err.message || '提交失败，请重试。'),
    });
    if (err.status === 409 || err.status === 404 || ambiguous) {
      const fresh = await loadTravelStatus(ctx, id);
      const unchanged = !fresh
        || (fresh.checkpoint_version === body.expectedCheckpointVersion && fresh.waiting_reason === 'input');
      if (ambiguous && ctx.live(ep, te, id) && unchanged) {
        ctx.set(id, { resumeError: '连接中断，未能确认补充提交结果。重试将沿用同一事件编号，不会重复执行。' });
      }
    }
  } finally {
    if (ctx.live(ep, te, id)) ctx.setBusy(false);
  }
}

async function submitTravelDraftDecision(ctx, id, action) {
  const entry = ctx.map.get(id);
  const draft = entry?.draft;
  const ui = ctx.getUiState();
  if (!ctx.enabled() || !entry || !draft || !ctx.getAccount() || entry.draftSubmitting || entry.submitting || ui.busy || ui.historyState === 'loading') return;
  if (draft.read_only || !['confirm', 'withdraw', 'revise'].includes(action)) return;
  if ((action === 'confirm' && draft.status !== 'draft') || (action === 'withdraw' && draft.status !== 'confirmed')) return;
  if (action === 'revise' && (draft.status !== 'draft' || draft.draft_version > 1 || entry.revisionExhausted
    || !entry.reviseReceipt || entry.reviseReceipt === draft.receipt_type)) return;
  const sameReceipt = action !== 'revise' || entry.pendingDraftAction?.body.receiptType === entry.reviseReceipt;
  const reuse = entry.pendingDraftAction?.action === action && sameReceipt && pendingActionMatches(entry.pendingDraftAction, draft);
  const body = reuse ? entry.pendingDraftAction.body : {
    eventId: createRequestUuid(),
    expectedCheckpointVersion: draft.checkpoint_version,
    draftVersion: draft.draft_version,
    digest: draft.digest,
    ...(action === 'revise' ? { receiptType: entry.reviseReceipt } : {}),
  };
  const [ep, te] = [ctx.getEpoch(), ctx.getThreadEpoch()];
  entry.draftCtrl?.abort();
  const ctrl = new AbortController();
  ctx.set(id, { draftCtrl: ctrl, pendingDraftAction: { action, body }, draftSubmitting: true, draftActionError: '' });
  try {
    const nextDraft = await submitTravelDraftAction(id, action, body, ctrl.signal);
    if (!ctx.live(ep, te, id)) return;
    const label = TRAVEL_RECEIPT_LABELS[nextDraft.receipt_type] || nextDraft.receipt_type;
    const revisionNotice = action === 'revise'
      ? `已更正为「${label}」（v${draft.draft_version} → v${nextDraft.draft_version}），请重新核对后确认草稿。`
      : '';
    ctx.set(id, {
      draftCtrl: null, draft: nextDraft, draftState: 'ready', draftError: '', draftSubmitting: false,
      pendingDraftAction: null, draftActionError: '', reviseReceipt: '', revisionNotice,
    });
    ctx.onRefreshThreads?.(ep);
    await loadTravelStatus(ctx, id, { reloadDraft: false });
  } catch (err) {
    if (err?.name === 'AbortError' || !ctx.live(ep, te, id)) return;
    if (err.status === 401) return ctx.onLeave({ error: '登录会话已过期，请重新登录。' });
    const ambiguous = err?.kind === 'network' || err?.status === 502 || err?.status === 504 || err?.status === 503;
    if (ambiguous) {
      ctx.set(id, { draftCtrl: null, draftSubmitting: false, draftActionError: '' });
      await loadTravelStatus(ctx, id);
      if (ctx.live(ep, te, id) && ctx.map.get(id)?.pendingDraftAction?.body.eventId === body.eventId) {
        ctx.set(id, { draftActionError: '连接中断，未能确认操作结果。重试将沿用同一事件编号，不会重复提交。' });
      }
      return;
    }
    const keepUnchanged = err.status === 409 && (err.code === 'TRAVEL_REVISION_EVIDENCE' || err.code === 'TRAVEL_REVISION_BUDGET');
    const exhausted = err.status === 409 && err.code === 'TRAVEL_REVISION_BUDGET';
    ctx.set(id, {
      draftCtrl: null, draftSubmitting: false, pendingDraftAction: null,
      ...(exhausted ? { revisionExhausted: true, reviseReceipt: '' } : {}),
      draftActionError: err.message || '操作失败，请刷新后重试。',
    });
    if (!keepUnchanged && (err.status === 409 || err.status === 404)) await loadTravelStatus(ctx, id);
  }
}

function createTravelContext(deps) {
  const ctx = {
    ...deps,
    map: new Map(),
    knownTurns: new Map(),
    probes: new Set(),
    enabled: () => deps.getUiState?.()?.travelDemo === true,
    live: (ep, te, id) => ctx.enabled() && ep === deps.getEpoch() && te === deps.getThreadEpoch() && ctx.map.has(id),
    emit() {
      const box = deps.messages;
      const following = box && (box.scrollHeight - box.scrollTop - box.clientHeight < 64);
      const travelTasks = [...ctx.map.values()].map(({ turn, ctrl, draftCtrl, ...rest }) => rest);
      deps.onPatch({ travelTasks });
      if (following && travelTasks.length) box.scrollTop = box.scrollHeight;
    },
    set(id, patch) {
      if (!ctx.map.has(id)) return;
      Object.assign(ctx.map.get(id), patch);
      ctx.emit();
    },
    setBusy: busy => deps.onPatch({ busy, canStop: false, stopping: false, error: '', status: '' }),
  };
  return ctx;
}

function abortTravelContext(ctx) {
  ctx.map.forEach(entry => {
    entry.ctrl?.abort();
    entry.ctrl = null;
    entry.draftCtrl?.abort();
    entry.draftCtrl = null;
  });
  ctx.probes.forEach(ctrl => ctrl.abort());
  ctx.probes.clear();
}

function selectTravelReceipt(ctx, id, receiptType) {
  if (!ctx.enabled()) return;
  const entry = ctx.map.get(id);
  if (!entry || entry.submitting) return;
  const resetPending = entry.pendingEvent?.receiptType !== receiptType ? { pendingEvent: null } : {};
  ctx.set(id, { selectedReceipt: receiptType, resumeError: '', ...resetPending });
}

function selectTravelReviseReceipt(ctx, id, receiptType) {
  if (!ctx.enabled()) return;
  const entry = ctx.map.get(id);
  if (!entry || entry.draftSubmitting || receiptType === entry.draft?.receipt_type) return;
  const resetPending = entry.pendingDraftAction?.action === 'revise'
    && entry.pendingDraftAction.body.receiptType !== receiptType ? { pendingDraftAction: null } : {};
  ctx.set(id, { reviseReceipt: receiptType, draftActionError: '', ...resetPending });
}

export function createTravelController(deps) {
  const ctx = createTravelContext(deps);

  function syncTurn(turn) {
    if (!ctx.enabled() || !turn?.id || !registerConfirmedTurn(ctx, turn)) return null;
    return loadTravelStatus(ctx, turn.id);
  }

  function refreshTask(requestId) {
    if (!ctx.enabled() || !requestId || !deps.getAccount()) return null;
    if (ctx.map.has(requestId)) return loadTravelStatus(ctx, requestId);
    const known = ctx.knownTurns.get(requestId);
    return known ? syncTurn(known) : null;
  }

  return {
    loadStatus: id => loadTravelStatus(ctx, id),
    loadDraft: id => loadTravelDraft(ctx, id),
    confirmDraft: id => submitTravelDraftDecision(ctx, id, 'confirm'),
    withdrawDraft: id => submitTravelDraftDecision(ctx, id, 'withdraw'),
    reviseDraft: id => submitTravelDraftDecision(ctx, id, 'revise'),
    selectReviseReceipt: (id, receiptType) => selectTravelReviseReceipt(ctx, id, receiptType),
    discoverTurn: turn => discoverTravelTurn(ctx, turn),
    syncTurn,
    refreshTask,
    submitResume: id => submitTravelResume(ctx, id),
    onLeave: deps.onLeave,
    abort: () => abortTravelContext(ctx),
    clear() {
      abortTravelContext(ctx);
      ctx.map.clear();
      ctx.knownTurns.clear();
      ctx.emit();
    },
    selectReceipt: (id, receiptType) => selectTravelReceipt(ctx, id, receiptType),
  };
}
