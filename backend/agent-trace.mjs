import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { first, withTransaction } from './storage-query.mjs';
import { linkRequestTrace } from './http-access-log.mjs';
import { chatRefused, primaryChatChoice, responsesRefused, upstreamErrorPayload, stripThinking } from './model-adapter.mjs';
import { modelPurposeStage } from './model-execution.mjs';
import { rejectedEffort } from './model-reasoning.mjs';
import { extractContentText, hasInlineThought } from './model-content.mjs';
import { hasTaskProposal } from './task-plan.mjs';
import { localTerminalEnabled } from './console-listener.mjs';
import { traceTerminal } from './trace-terminal.mjs';

const context = new AsyncLocalStorage();
const attempts = new WeakMap();
const activeTraces = new Set();
const day = 86400000;
const hour = 3600000;
const limit = 2 * 1024 * 1024;
const accountingStages = new Set(['model.request', 'model.response', 'model.http', 'model.budget', 'model.failover',
  'model.route', 'tool.result', 'tool.guard', 'mcp.attempt', 'knowledge.retrieval', 'knowledge.validation']);
let store;
let warned = false;
let unavailable = false;

export class TraceCleanupUnavailable extends Error {
  status = 503;

  constructor(cause) {
    super('诊断正文暂时无法清理，请稍后重试。', { cause });
  }
}

async function safely(work) {
  try { return await work(); }
  catch {
    if (!warned) console.warn('Agent 追踪存储不可用，可能缺少排查记录');
    warned = true;
  }
}

function lockTraceBodies(db) {
  return db.query('SELECT pg_advisory_xact_lock(4411083)');
}

async function expire(db, where, reason, value, signal) {
  await lockTraceBodies(db);
  signal?.throwIfAborted();
  if (reason === 'cleared') await db.query(`UPDATE trace SET revoked=true WHERE ${where}`, [value]);
  const selection = `SELECT id FROM trace WHERE ${where}`;
  await db.query(`UPDATE event SET body_status=$2 WHERE body_status='stored' AND trace_id IN (${selection})`, [value, reason]);
  await db.query(`DELETE FROM body USING event WHERE body.id=event.id AND trace_id IN (${selection})`, [value]);
}

function traceJson(data, secrets) {
  return JSON.stringify(data, function (key, value) {
    // Omit secret-bearing properties before serialization. Array indices are implicit.
    if (key && !Array.isArray(this)) {
      for (const secret of secrets) if (key.includes(secret)) return undefined;
    }
    return redact(key, value, secrets);
  });
}

function traceEvent(trace, stage, status, detail, payload, now) {
  const id = trace.id + ':' + ++trace.sequence;
  const secrets = new Set([...trace.secrets].sort((a, b) => b.length - a.length));
  const content = trace.capture && payload !== undefined
    ? traceJson(payload, secrets) : undefined;
  const size = content === undefined ? 0 : Buffer.byteLength(content);
  if (size) {
    detail = { ...detail, bytes: size, originalBytes: Buffer.byteLength(JSON.stringify(payload)),
      fields: payload && typeof payload === 'object' ? Object.keys(payload).filter(field =>
        /^(?:model|messages|instructions|input|tools|include|choices|output|arguments|data|error)$/u.test(field)) : undefined };
  }
  const tool = safeIdentifier(redact('', detail.tool, secrets)) ?? null;
  const meta = traceJson(detail, secrets);
  return { id, content, size, params: [id, trace.id, now, stage, status, tool, meta] };
}

export function openTraceStore(pool, { now = Date.now, ttl = 72 * hour, capacity = 64 * 1024 * 1024 } = {}) {
  const purge = () => withTransaction(pool, async db => {
    await expire(db, 'ended<=$1', 'expired', now() - ttl);
    await db.query('DELETE FROM trace WHERE ended<=$1 AND web_account_id IS NULL', [now() - 30 * day]);
  });
  return {
    async start() {
      await pool.query('UPDATE trace SET ended=$1 WHERE ended IS NULL AND started<$2', [now(), now() - day]);
      await purge();
    },
    purge,
    clear(scope, client, signal) {
      if (!scope) return;
      return client ? expire(client, 'scope=$1', 'cleared', scope, signal)
        : withTransaction(pool, db => expire(db, 'scope=$1', 'cleared', scope, signal));
    },
    async begin(platform, slot, scope, capture, webAccountId = null) {
      const id = randomUUID();
      await pool.query(`INSERT INTO trace(id,started,platform,slot,scope,web_account_id,revoked)
        VALUES ($1,$2,$3,$4,$5,$6,$6::uuid IS NOT NULL)`, [id, now(), platform, slot, scope, webAccountId]);
      return { id, scope, capture, sequence: 0, secrets: new Set(), pending: Promise.resolve() };
    },
    knowledge: id => pool.query('INSERT INTO knowledge_trace(id) VALUES ($1) ON CONFLICT DO NOTHING', [id]),
    end: id => pool.query('UPDATE trace SET ended=$1 WHERE id=$2', [now(), id]),
    write(trace, stage, status, detail, payload) {
      const { id, content, size, params } = traceEvent(trace, stage, status, detail, payload, now());
      const insert = (db, state) => db.query(`INSERT INTO event(id,trace_id,at,stage,status,tool,detail,body_status)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [...params, state]);
      return async () => {
        if (content === undefined || size > limit) {
          await insert(pool, content === undefined ? 'not_captured' : 'over_limit');
          return id;
        }
        await insert(pool, 'write_failed');
        await withTransaction(pool, async db => {
          await lockTraceBodies(db);
          const { revoked } = await first(db, 'SELECT revoked FROM trace WHERE id=$1', [trace.id]);
          const usage = await first(db, 'SELECT coalesce(sum(bytes),0) AS total FROM body');
          const state = revoked ? 'cleared' : Number(usage.total) + size > capacity ? 'over_limit' : 'stored';
          if (state === 'stored') await db.query('INSERT INTO body VALUES ($1,$2,$3)', [id, content, size]);
          await db.query('UPDATE event SET body_status=$1 WHERE id=$2', [state, id]);
        });
        return id;
      };
    },
  };
}

function redact(key, value, secrets) {
  if (typeof value === 'number' && secrets.has(String(value))) return '[redacted]';
  if (/^(?:encrypted_content|reasoning_content|reasoning_text|reasoning_details|thinking_content|analysis)$/u.test(key)) return undefined;
  if (value && typeof value === 'object' && ['reasoning', 'thinking', 'thought'].includes(value.type)) return { type: value.type };
  if (['reasoning', 'thinking'].includes(key) && typeof value === 'string') return undefined;
  if (key === 'content' && Array.isArray(value) && hasInlineThought(extractContentText(value))) return ['[redacted]'];
  if (/authorization|cookie|api.?key|secret|password|qr.?code|token$/iu.test(key)) {
    return typeof value === 'number' && /_tokens?$/iu.test(key) ? value : '[redacted]';
  }
  if (typeof value !== 'string') return value;
  if (/<\/?think\b/iu.test(value)) value = stripThinking(value);
  for (const secret of secrets) value = value.replaceAll(secret, '[redacted]');
  return value.replace(/https?:\/\/[^\s"'<>\\]+/giu, url => url.replace(/\/\/[^/]+@/u, '//[redacted]@').replace(/[?#].*$/u, '[redacted]'))
    .replace(/("(?:authorization|cookie|api.?key|secret|password|qr.?code|[^"]*token)"\s*:\s*)"[^"]*"/giu, '$1"[redacted]"')
    .replace(/\bBearer\s+[\w.~/+=-]+/giu, 'Bearer [redacted]');
}

export async function installTracing(factory) {
  const installed = await safely(async () => {
    const instance = factory();
    await instance.start();
    return instance;
  });
  unavailable = !installed;
  if (!installed) return () => { unavailable = false; };
  store = installed;
  const timer = setInterval(() => safely(() => installed.purge()), 60000);
  timer.unref();
  return () => {
    clearInterval(timer);
    if (store === installed) store = undefined;
  };
}

export const traceScope = value => createHash('sha256').update(value).digest('hex');
export const traceId = () => context.getStore()?.trace.id;
export const safeIdentifier = value => typeof value === 'string' && /^[a-z0-9_.:-]{1,160}$/iu.test(value) ? value : undefined;
export const attemptId = response => attempts.get(response);
export function suppressTraceBodies() {
  const trace = context.getStore()?.trace;
  if (trace) {
    trace.capture = false;
    trace.metadataOnly = true;
  }
}

export function withTaskStepTrace(taskStep, proposalAttempt, work) {
  const active = context.getStore();
  return active ? context.run({ ...active, taskStep, proposalAttempt }, work) : work();
}

export function diagnose(stage, status, detail = {}) {
  if (!localTerminalEnabled) return;
  const active = context.getStore();
  if (active) traceTerminal(active.trace.id, stage, status, { ...detail, requestAttempt: active.requestAttempt });
}

export function record(stage, status, detail = {}, payload, diagnostic) {
  const active = context.getStore();
  if (!active) return;
  const { trace, requestAttempt } = active;
  if (active.taskStep) detail = { ...detail, taskStep: active.taskStep, proposalAttempt: active.proposalAttempt };
  if (localTerminalEnabled) diagnose(stage, status, diagnostic ? { ...detail, ...diagnostic } : detail);
  if (requestAttempt !== undefined && accountingStages.has(stage)) detail = { ...detail, requestAttempt };
  try {
    const write = active.store.write(trace, stage, status, detail, payload);
    trace.pending = trace.pending.then(() => safely(write));
    return trace.pending;
  } catch (error) {
    return safely(() => { throw error; });
  }
}

export async function markKnowledgeTrace({ metadataOnly = false } = {}) {
  const active = context.getStore();
  if (!active) return;
  if (metadataOnly) suppressTraceBodies();
  await active.trace.pending;
  if (!await safely(() => active.store.knowledge(active.trace.id))) active.trace.capture = false;
}

export async function flushTraceWrites() {
  await context.getStore()?.trace.pending;
}

export async function clearTraceScope(scope, db, signal) {
  signal?.throwIfAborted();
  const stopCapture = () => {
    for (const trace of activeTraces) if (trace.scope === scope) trace.capture = false;
  };
  // Transactional callers stop in-memory capture only after their clear commits.
  if (!signal) stopCapture();
  try {
    if (unavailable) throw Error('Agent trace store unavailable');
    await store?.clear(scope, db, signal);
  } catch (cause) {
    signal?.throwIfAborted();
    throw new TraceCleanupUnavailable(cause);
  }
  return stopCapture;
}

export async function traced(platform, slot, scope, work, { capture = true, requestAttempt, webAccountId } = {}) {
  if (!store || traceId()) return work();
  const trace = await safely(() => store.begin(platform, slot, scope, capture && !webAccountId, webAccountId));
  if (!trace) return work();
  linkRequestTrace(trace.id);
  activeTraces.add(trace);
  const durableAttempt = Number.isSafeInteger(requestAttempt) && requestAttempt > 0 ? requestAttempt : undefined;
  return context.run({ store, trace, requestAttempt: durableAttempt }, async () => {
    record('request', 'started');
    try {
      const result = await work();
      record('request', 'completed');
      return result;
    } catch (error) {
      record('request', 'failed');
      if (!localTerminalEnabled) console.warn('Agent 请求处理失败 trace_id=' + trace.id);
      throw error;
    }
    finally {
      activeTraces.delete(trace);
      await trace.pending;
      await safely(() => store.end(trace.id));
    }
  });
}

export function registerTraceSecrets(secrets = []) {
  const active = context.getStore();
  if (!active) return;
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret) active.trace.secrets.add(secret);
  }
}

export function lastModelAttempt() {
  return context.getStore()?.trace.attempt ?? null;
}

export async function modelPost(path, data, purpose, send, secret, metaExtra = {}) {
  const active = context.getStore();
  const attempt = active && (active.trace.attempt = (active.trace.attempt ?? 0) + 1);
  const secrets = Array.isArray(secret) ? secret.filter(Boolean) : (secret ? [secret] : []);
  registerTraceSecrets(secrets);
  const detail = {
    attempt, path, role: metaExtra.role, purpose: modelPurposeStage(purpose) ? purpose : null,
    model: data.model, protocolFallback: metaExtra.protocolFallback === true,
    ...metaExtra.execution.snapshot(),
    ...(safeIdentifier(metaExtra.candidateId) ? { candidateId: safeIdentifier(metaExtra.candidateId) } : {}),
    ...(safeIdentifier(metaExtra.protocol) ? { protocol: safeIdentifier(metaExtra.protocol) } : {}),
  };
  if (Array.isArray(data.tools) && data.tools.length) {
    detail.tools = data.tools.map(tool => tool.function?.name ?? tool.name ?? tool.type);
  }
  record('model.request', 'submitted', detail, metaExtra.captureBody === false ? undefined : data);
  let finished = false;
  const finish = (status, meta, result, unsupported) => {
    if (finished) return;
    finished = true;
    const execution = metaExtra.execution.snapshot(unsupported, status === 'received');
    const http = meta?.http ?? null;
    record('model.response', status, { ...detail, ...meta, http, ...execution },
      metaExtra.captureBody === false || hasTaskProposal(result) ? undefined : result);
    metaExtra.onModelExecution?.({ ...execution, status, http });
  };
  let response;
  try { response = await send(); }
  catch (error) {
    finish(modelFailure(error, metaExtra.signal, 'network_error'));
    throw error;
  }
  const read = response.json.bind(response);
  const providerMeta = !active?.trace.metadataOnly;
  const meta = { http: response.status, ...(providerMeta && { providerRequest: safeIdentifier(response.headers?.get('x-request-id')) }) };
  if (attempt) attempts.set(response, attempt);
  if (!response.ok) {
    let error;
    if ([400, 422].includes(response.status)) {
      error = await read().catch(() => ({}));
      response.json = async () => error;
    }
    record('model.http', 'http_error', { ...detail, ...meta, ...metaExtra.execution.snapshot() });
    finish('http_error', meta, undefined, rejectedEffort(error));
    return response;
  }
  let resultPromise;
  response.json = () => resultPromise ??= (async () => {
    try {
      const result = await read();
      metaExtra.execution.observe(result, true);
      const { id, status, choices, output } = result ?? {};
      const failed = upstreamErrorPayload(result);
      const responses = path === '/responses';
      const choice = Array.isArray(choices) ? primaryChatChoice(choices) : undefined;
      const shaped = responses ? typeof status === 'string' && Array.isArray(output) : Boolean(choices?.length && Array.isArray(choices));
      const refused = shaped && (responses ? responsesRefused(result) : chatRefused(choice));
      const incomplete = responses ? status !== 'completed' : choice?.finish_reason === 'length';
      finish(failed ? 'provider_error' : !shaped ? 'invalid_json' : refused ? 'refused' : incomplete ? 'partial' : 'received', {
        ...meta, ...(providerMeta && { providerResponse: safeIdentifier(id),
          finish: safeIdentifier(choice?.finish_reason), responseStatus: safeIdentifier(status) }),
      }, result, Boolean(failed && rejectedEffort(result)));
      return result;
    } catch (error) {
      const fallback = metaExtra.execution.snapshot().firstOutputMs === null ? 'invalid_json' : 'partial';
      const status = modelFailure(error, metaExtra.signal, fallback);
      finish(status, meta, undefined, status === 'provider_error' && rejectedEffort({ error }));
      throw error;
    }
  })();
  return response;
}

function modelFailure(error, signal, otherwise) {
  if (signal?.aborted) return signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled';
  if (error?.name === 'TimeoutError') return 'timeout';
  if (error?.name === 'AbortError') return 'cancelled';
  if (error?.code === 'upstream_stream_error' || error?.code === 'upstream_error_payload') return 'provider_error';
  if (error?.code === 'non_sse' || (error?.code === 'malformed_envelope' && !error.hasOutput)) return 'invalid_json';
  return otherwise;
}
