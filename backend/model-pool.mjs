import { record } from './agent-trace.mjs';
import { ModelBudgetExceeded } from './model-budget.mjs';
import { isNbilitySol, normalizeEffort } from './model-reasoning.mjs';

export const DEFAULT_TTFT_TIMEOUT_MS = 15000;
export const DEFAULT_NON_STREAM_TIMEOUT_MS = 45000;
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 20000;
export const DEFAULT_COOLDOWN_MS = 60000;
export const AUTH_COOLDOWN_MS = 300000;
export const MAX_FAILOVER_ATTEMPTS = 5;
const NBILITY_SOL_STREAM_TTFT_MS = 60000;

const networkErrorCodes = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
]);

function safeOrigin(url) {
  try { return new URL(url).origin; } catch { return ''; }
}

function normalizeCandidate(item, index) {
  const base = typeof item?.base === 'string' ? item.base.trim().replace(/\/+$/, '') : '';
  const model = typeof item?.model === 'string' ? item.model.trim() : '';
  const protocol = item?.protocol === 'responses' ? 'responses' : 'chat';
  const ttft = Number.isInteger(item?.ttftTimeoutMs) && item.ttftTimeoutMs > 0 ? item.ttftTimeoutMs : undefined;
  return {
    id: typeof item?.id === 'string' && item.id.trim() ? item.id.trim() : `candidate-${index + 1}`,
    label: typeof item?.label === 'string' && item.label.trim() ? item.label.trim() : (model || `候选 ${index + 1}`),
    base,
    model,
    apiKey: typeof item?.apiKey === 'string' ? item.apiKey : '',
    secret: typeof item?.secret === 'string' ? item.secret : '',
    protocol,
    reasoningEffort: normalizeEffort(item?.reasoningEffort),
    webSearch: protocol === 'responses' && Boolean(item?.webSearch),
    enabled: item?.enabled !== false,
    ...(ttft ? { ttftTimeoutMs: ttft } : {}),
  };
}

export function normalizePool(settings = {}) {
  if (Array.isArray(settings?.pool)) {
    return settings.pool.map(normalizeCandidate).filter(item => item.base && item.model);
  }
  const rawBase = settings?.LLM_BASE_URL ?? settings?.base ?? '';
  const rawModel = settings?.LLM_MODEL ?? settings?.model ?? '';
  const base = typeof rawBase === 'string' ? rawBase.trim().replace(/\/+$/, '') : '';
  const model = typeof rawModel === 'string' ? rawModel.trim() : '';
  if (!base || !model) return [];
  const isNbility = safeOrigin(base) === 'https://api.nbility.ai';
  const protocol = settings?.protocol === 'responses' || settings?.protocol === 'chat'
    ? settings.protocol
    : (isNbility ? 'responses' : 'chat');
  const webSearch = protocol === 'responses' &&
    (typeof settings?.webSearch === 'boolean' ? settings.webSearch : isNbility);
  return [{
    id: 'primary',
    label: '主模型',
    base,
    model,
    apiKey: typeof settings?.LLM_API_KEY === 'string' ? settings.LLM_API_KEY : (settings?.apiKey ?? ''),
    secret: typeof settings?.secret === 'string' ? settings.secret : '',
    protocol,
    reasoningEffort: normalizeEffort(settings?.reasoningEffort),
    webSearch,
    enabled: true,
  }];
}

export function isFailoverHttpStatus(status) {
  return status === 401 || status === 403 || status === 408 || status === 429 || (status >= 500 && status <= 599);
}

export function parseRetryAfter(value, now = Date.now()) {
  if (value == null) return null;
  const text = String(value).trim();
  if (!text) return null;
  if (/^\d+$/u.test(text)) {
    return Math.min(300000, Math.max(5000, Number(text) * 1000));
  }
  const at = Date.parse(text);
  if (!Number.isNaN(at)) {
    return Math.min(300000, Math.max(5000, at - now));
  }
  return null;
}

export function createCooldownStore() {
  const entries = new Map();
  const keyOf = candidate => `${candidate.id}::${candidate.base}::${candidate.model}`;

  function until(candidate, now = Date.now()) {
    const key = keyOf(candidate);
    const entry = entries.get(key);
    if (!entry) return 0;
    if (entry.until <= now) {
      entries.delete(key);
      return 0;
    }
    return entry.until;
  }

  function markFailure(candidate, classification, now = Date.now()) {
    const key = keyOf(candidate);
    const previous = entries.get(key);
    let duration = DEFAULT_COOLDOWN_MS;
    if (classification?.status === 401 || classification?.status === 403) {
      duration = AUTH_COOLDOWN_MS;
    } else if (classification?.status === 429 && classification.retryAfter) {
      duration = parseRetryAfter(classification.retryAfter, now) ?? DEFAULT_COOLDOWN_MS;
    }
    entries.set(key, {
      until: now + duration,
      reason: classification?.reason ?? 'upstream_error',
      failures: (previous?.failures ?? 0) + 1,
    });
  }

  function markSuccess(candidate) {
    entries.delete(keyOf(candidate));
  }

  function reset() {
    entries.clear();
  }

  function snapshot(now = Date.now()) {
    const active = {};
    for (const [key, entry] of entries) {
      if (entry.until > now) active[key] = { ...entry };
      else entries.delete(key);
    }
    return active;
  }

  return { until, markFailure, markSuccess, reset, snapshot };
}

export const poolCooldown = createCooldownStore();
export function resetPoolCooldown() { poolCooldown.reset(); }

export function orderCandidates(candidates, cooldown = poolCooldown, now = Date.now()) {
  const enabled = candidates.filter(candidate => candidate.enabled !== false);
  const healthy = [];
  const cooled = [];
  enabled.forEach((candidate, priority) => {
    const expiresAt = cooldown.until(candidate, now);
    if (expiresAt > 0) cooled.push({ candidate, expiresAt, priority });
    else healthy.push(candidate);
  });
  cooled.sort((a, b) => (a.expiresAt - b.expiresAt) || (a.priority - b.priority));
  return [...healthy, ...cooled.map(item => item.candidate)];
}

export function createModelSession() {
  return { candidate: null, pinned: false };
}

export function classifyFailoverError(error, parentSignal) {
  if (parentSignal?.aborted) return { eligible: false, reason: 'parent_aborted' };
  if (!error) return { eligible: false, reason: 'unknown' };
  if (error instanceof ModelBudgetExceeded || error.name === 'ModelBudgetExceeded') {
    return { eligible: false, reason: 'budget_exceeded' };
  }
  if (error.name === 'UpstreamFailoverError') {
    return {
      eligible: Boolean(error.failoverEligible && !error.hasOutput),
      reason: error.code || 'upstream_error',
      status: error.status,
      retryAfter: error.retryAfter,
    };
  }
  if (error.name === 'TimeoutError' || error.code === 'ATTEMPT_TIMEOUT') {
    return { eligible: !error.hasOutput, reason: 'timeout' };
  }
  if (error.name === 'AbortError') {
    return { eligible: !error.hasOutput, reason: 'timeout' };
  }
  const causeCode = error.cause?.code ?? error.code;
  const isFetchTypeError = error instanceof TypeError &&
    (/fetch|network|connect|socket|econn|enotfound|dns|tls|ssl|abort|timeout/iu.test(error.message) || Boolean(error.cause));
  if (isFetchTypeError || (typeof causeCode === 'string' && networkErrorCodes.has(causeCode))) {
    return { eligible: !error.hasOutput, reason: 'network_error' };
  }
  return { eligible: false, reason: 'non_failover' };
}

async function runAttempt(candidate, { parentSignal, stream: mode, pinned, pin, runCandidate }) {
  const stream = typeof mode === 'function' ? mode(candidate) : mode;
  const controller = new AbortController();
  const signal = parentSignal ? AbortSignal.any([parentSignal, controller.signal]) : controller.signal;
  const ttftTimeoutMs = candidate.ttftTimeoutMs ??
    (stream && isNbilitySol(candidate) ? NBILITY_SOL_STREAM_TTFT_MS : DEFAULT_TTFT_TIMEOUT_MS);
  const nonStreamTimeoutMs = Math.max(candidate.ttftTimeoutMs ?? DEFAULT_TTFT_TIMEOUT_MS, DEFAULT_NON_STREAM_TIMEOUT_MS);
  let timer = null;

  const armTimer = (ms, label) => {
    if (timer) clearTimeout(timer);
    if (!ms || ms <= 0) return;
    timer = setTimeout(() => {
      const err = new DOMException(`${label} timeout`, 'TimeoutError');
      controller.abort(err);
    }, ms);
    timer.unref?.();
  };

  const initialMs = stream ? ttftTimeoutMs : (pinned ? nonStreamTimeoutMs : (candidate.ttftTimeoutMs ?? nonStreamTimeoutMs));
  armTimer(initialMs, stream ? 'TTFT' : 'Attempt');

  const clearTtft = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!stream) armTimer(nonStreamTimeoutMs, 'Attempt');
  };

  try {
    return await runCandidate(candidate, {
      signal,
      stream,
      ttftTimeoutMs,
      idleTimeoutMs: DEFAULT_STREAM_IDLE_TIMEOUT_MS,
      nonStreamTimeoutMs,
      clearTtft,
      pin,
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function executeWithPool({
  pool,
  session = createModelSession(),
  parentSignal,
  cooldown = poolCooldown,
  now = Date.now,
  stream = false,
  maxAttempts = MAX_FAILOVER_ATTEMPTS,
  runCandidate,
}) {
  parentSignal?.throwIfAborted();
  if (session.pinned && session.candidate) {
    try {
      return await runAttempt(session.candidate, {
        parentSignal, stream, pinned: true, pin: () => {}, runCandidate,
      });
    } catch (error) {
      const info = classifyFailoverError(error, parentSignal);
      if (info.eligible) cooldown.markFailure(session.candidate, info, now());
      throw error;
    }
  }
  const ordered = orderCandidates(pool, cooldown, now()).slice(0, maxAttempts);
  if (!ordered.length) throw Error('没有可用的候选模型');
  let lastFailure = null;
  for (let i = 0; i < ordered.length; i++) {
    parentSignal?.throwIfAborted();
    const candidate = ordered[i];
    const pin = () => {
      session.candidate = candidate;
      session.pinned = true;
    };
    try {
      const result = await runAttempt(candidate, {
        parentSignal, stream, pinned: false, pin, runCandidate,
      });
      cooldown.markSuccess(candidate);
      pin();
      if (lastFailure) {
        record('model.failover', 'switched', {
          fromCandidateId: lastFailure.candidateId,
          candidateId: candidate.id,
          protocol: candidate.protocol,
          reason: lastFailure.reason,
          attempts: i + 1,
        });
      }
      return result;
    } catch (error) {
      if (parentSignal?.aborted || session.pinned) throw error;
      const info = classifyFailoverError(error, parentSignal);
      if (!info.eligible) {
        pin();
        throw error;
      }
      cooldown.markFailure(candidate, info, now());
      record('model.failover', 'attempt_failed', {
        candidateId: candidate.id,
        protocol: candidate.protocol,
        reason: info.reason,
        ...(info.status ? { http: info.status } : {}),
      });
      lastFailure = { candidateId: candidate.id, reason: info.reason };
      if (i === ordered.length - 1) throw error;
    }
  }
}
