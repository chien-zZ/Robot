import { record } from './agent-trace.mjs';
import { labelProgress, progressHint, progressReason } from './web-progress-display.mjs';
import { toolFailureReason } from './tool-result.mjs';

const kinds = new Set(['generation', 'local_tool', 'external_tool', 'external_retry', 'retrieval', 'search', 'review']);
export const isProgressKind = kind => kinds.has(kind);
const statuses = new Set(['running', 'completed', 'failed', 'cancelled', 'revoked', 'interrupted']);
const staleStatus = new Map([['completed', 'interrupted'], ['interrupted', 'interrupted'], ['failed', 'failed'], ['cancelled', 'cancelled']]);
const limit = 128;

export function publicProgress(attempt, steps, requestStatus, { labels = true } = {}) {
  if (!Number.isSafeInteger(attempt) || attempt < 1 || !Array.isArray(steps)) return { attempt: null, steps: [] };
  const current = new Map();
  for (const { id, kind, status, durationMs, displayHint, failureReason } of steps.slice(0, limit)
    .filter(item => item && typeof item === 'object')) {
    if (typeof id !== 'string' || !id.startsWith(attempt + '.') || !/^\d+\.[1-9]\d{0,2}$/u.test(id) ||
        !kinds.has(kind) || !statuses.has(status)) continue;
    const finalStatus = status === 'running' ? staleStatus.get(requestStatus) ?? status : status;
    const step = { id, kind, status: finalStatus, ...progressHint(kind, displayHint), ...progressReason(kind, status, failureReason),
      durationMs: status !== 'running' && Number.isSafeInteger(durationMs) && durationMs >= 0 ? durationMs : null };
    current.set(id, labels ? labelProgress(step) : step);
  }
  return { attempt, steps: [...current.values()] };
}

export function progressFailure(signal, error) {
  if (error?.details?.code === 'MCP_REVOKED' || error?.code === 'revoked' || error?.error?.code === 'MCP_REVOKED') return 'revoked';
  if (signal?.aborted && signal.reason?.name !== 'TimeoutError') return 'cancelled';
  return 'failed';
}

export function toolTraceOutcome(signal, failure, admission) {
  if (signal?.aborted) return signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled';
  if (toolFailureReason(failure) === 'timeout') return 'timeout';
  if (failure?.name === 'AbortError' || ['CANCELLED', 'MCP_CANCELLED'].includes(failure?.error?.code)) return 'cancelled';
  if (progressFailure(signal, failure) === 'revoked' || [401, 403, 404, 409].includes(failure?.status)) return 'revoked';
  return admission === 'dispatched' ? 'failed' : 'rejected';
}

export function finishToolProgress(step, signal, failure) {
  if (!step) return;
  const status = progressFailure(signal, failure);
  const reason = signal?.reason?.name === 'TimeoutError' ? 'timeout' : toolFailureReason(failure);
  return step.finish(status, true, reason);
}

export async function withProgress(progress, kind, signal, work, outcome = () => 'completed', hint) {
  if (!progress) return work();
  const step = progress.begin(kind, hint);
  await step?.ready;
  try {
    const result = await work(step);
    const status = outcome(result);
    if (status === 'failed' && result?.ok === false) await finishToolProgress(step, signal, result);
    else await step?.finish(status);
    return result;
  } catch (error) {
    await finishToolProgress(step, signal, error);
    throw error;
  }
}

export function trackWebProgress(attempt, persist, emit) {
  const steps = new Map();
  let nextId = 0;
  let pending = Promise.resolve();
  let stepsOnWire = [];
  function publish(snapshot) {
    const previous = new Map(stepsOnWire.map(step => [step.id, step]));
    stepsOnWire = snapshot.map(labelProgress);
    for (const step of stepsOnWire) {
      const before = previous.get(step.id);
      if (!before || before.status !== step.status || before.durationMs !== step.durationMs) emit({ attempt, step });
    }
  }
  function update(step) {
    steps.set(step.id, step);
    const snapshot = [...steps.values()];
    pending = pending.then(async () => {
      if (!await persist(snapshot)) return;
      record('web.progress', step.status, { stepId: step.id, kind: step.kind, ms: step.durationMs });
      publish(snapshot);
    }).catch(() => { record('web.progress', 'unavailable'); });
    return pending;
  }
  return {
    get current() { return stepsOnWire; },
    sync(progress) {
      if (progress?.attempt === attempt) publish(progress.steps);
    },
    begin(kind, hint) {
      if (!kinds.has(kind) || steps.size >= limit) return;
      const id = `${attempt}.${++nextId}`;
      const start = performance.now();
      const initial = { id, kind, status: 'running', durationMs: null, ...progressHint(kind, hint) };
      const ready = update(initial);
      return { ready, finish(status, measured = true, failureReason) {
        if (steps.get(id).status !== 'running') return pending;
        return update({ ...initial, status, ...progressReason(kind, status, failureReason),
          durationMs: measured ? Math.round(performance.now() - start) : null });
      } };
    },
    async settle(status) {
      for (const step of steps.values()) {
        if (step.status === 'running') update({ ...step, status, durationMs: null });
      }
      await pending;
    },
  };
}
