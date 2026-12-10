import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { first, withTransaction } from './storage-query.mjs';
import { linkRequestTrace } from './http-access-log.mjs';

const context = new AsyncLocalStorage();
const attempts = new WeakMap();
const activeTraces = new Set();
const day = 86400000;
const hour = 3600000;
const limit = 2 * 1024 * 1024;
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

async function expire(db, where, reason, value) {
  await lockTraceBodies(db);
  if (reason === 'cleared') await db.query(`UPDATE trace SET revoked=true WHERE ${where}`, [value]);
  const selection = `SELECT id FROM trace WHERE ${where}`;
  await db.query(`UPDATE event SET body_status=$2 WHERE body_status='stored' AND trace_id IN (${selection})`, [value, reason]);
  await db.query(`DELETE FROM body USING event WHERE body.id=event.id AND trace_id IN (${selection})`, [value]);
}

function traceEvent(trace, stage, status, detail, payload, now) {
  const id = trace.id + ':' + ++trace.sequence;
  const content = trace.capture && payload !== undefined
    ? JSON.stringify(payload, (name, value) => redact(name, value, trace.secrets)) : undefined;
  const size = content === undefined ? 0 : Buffer.byteLength(content);
  if (size) {
    detail = { ...detail, bytes: size, originalBytes: Buffer.byteLength(JSON.stringify(payload)),
      fields: payload && typeof payload === 'object' ? Object.keys(payload).filter(field =>
        /^(?:model|messages|instructions|input|tools|include|choices|output|arguments|data|error)$/u.test(field)) : undefined };
  }
  const tool = safeIdentifier(redact('', detail.tool, trace.secrets)) ?? null;
  const meta = JSON.stringify(detail, (name, value) => redact(name, value, trace.secrets));
  return { id, content, size, params: [id, trace.id, now, stage, status, tool, meta] };
}

export function openTraceStore(pool, { now = Date.now, ttl = 72 * hour, capacity = 64 * 1024 * 1024 } = {}) {
  const purge = () => withTransaction(pool, async db => {
    await expire(db, 'ended<=$1', 'expired', now() - ttl);
    await db.query('DELETE FROM trace WHERE ended<=$1', [now() - 30 * day]);
  });
  return {
    async start() {
      await pool.query('UPDATE trace SET ended=$1 WHERE ended IS NULL AND started<$2', [now(), now() - day]);
      await purge();
    },
    purge,
    clear(scope, client) {
      if (!scope) return;
      return client ? expire(client, 'scope=$1', 'cleared', scope)
        : withTransaction(pool, db => expire(db, 'scope=$1', 'cleared', scope));
    },
    async begin(platform, slot, scope, capture) {
      const id = randomUUID();
      await pool.query('INSERT INTO trace(id,started,platform,slot,scope) VALUES ($1,$2,$3,$4,$5)', [id, now(), platform, slot, scope]);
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
  if (/authorization|cookie|api.?key|secret|password|qr.?code|token$/iu.test(key)) {
    return typeof value === 'number' && /_tokens?$/iu.test(key) ? value : '[redacted]';
  }
  if (key === 'encrypted_content') return undefined;
  if (typeof value !== 'string') return value;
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
export function record(stage, status, detail = {}, payload) {
  const active = context.getStore();
  if (!active) return;
  const { trace } = active;
  try {
    const write = active.store.write(trace, stage, status, detail, payload);
    trace.pending = trace.pending.then(() => safely(write));
    return trace.pending;
  } catch (error) {
    return safely(() => { throw error; });
  }
}

export async function markKnowledgeTrace() {
  const active = context.getStore();
  if (!active) return;
  await active.trace.pending;
  if (!await safely(() => active.store.knowledge(active.trace.id))) active.trace.capture = false;
}

export async function clearTraceScope(scope, db) {
  for (const trace of activeTraces) if (trace.scope === scope) trace.capture = false;
  try {
    if (unavailable) throw Error('Agent trace store unavailable');
    await store?.clear(scope, db);
  } catch (cause) {
    throw new TraceCleanupUnavailable(cause);
  }
}

export async function traced(platform, slot, scope, work, { capture = true } = {}) {
  if (!store || traceId()) return work();
  const trace = await safely(() => store.begin(platform, slot, scope, capture));
  if (!trace) return work();
  linkRequestTrace(trace.id);
  activeTraces.add(trace);
  return context.run({ store, trace }, async () => {
    record('request', 'started');
    try {
      const result = await work();
      record('request', 'completed');
      return result;
    } catch (error) {
      record('request', 'failed');
      console.warn('Agent 请求处理失败 trace_id=' + trace.id);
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

export async function modelPost(path, data, purpose, send, secret, metaExtra = {}) {
  const active = context.getStore();
  if (!active) return send();
  const start = performance.now();
  const attempt = active.trace.attempt = (active.trace.attempt ?? 0) + 1;
  const secrets = Array.isArray(secret) ? secret.filter(Boolean) : (secret ? [secret] : []);
  for (const value of secrets) active.trace.secrets.add(value);
  let safeModel = data.model;
  for (const value of secrets) {
    if (typeof safeModel === 'string') safeModel = safeModel.replaceAll(value, '[redacted]');
  }
  const detail = {
    attempt, path, purpose, model: safeModel,
    ...(safeIdentifier(metaExtra.candidateId) ? { candidateId: safeIdentifier(metaExtra.candidateId) } : {}),
    ...(safeIdentifier(metaExtra.protocol) ? { protocol: safeIdentifier(metaExtra.protocol) } : {}),
  };
  if (Array.isArray(data.tools) && data.tools.length) {
    detail.tools = data.tools.map(tool => tool.function?.name ?? tool.name ?? tool.type);
  }
  record('model.request', 'submitted', detail, data);
  let response;
  try { response = await send(); }
  catch (error) {
    record('model.response', ['TimeoutError', 'AbortError'].includes(error.name) ? 'timeout' : 'network_error', {
      ...detail, ms: Math.round(performance.now() - start),
    });
    throw error;
  }
  const read = response.json.bind(response);
  const meta = { ...detail, http: response.status, providerRequest: safeIdentifier(response.headers?.get('x-request-id')) };
  response.json = async () => {
    try {
      const result = await read();
      const { id, status, usage, choices } = result ?? {};
      const tokens = Object.fromEntries(Object.entries(usage ?? {})
        .filter(([name, value]) => /^(?:input|output|total|prompt|completion)_tokens$/u.test(name) && typeof value === 'number'));
      record('model.response', response.ok ? 'received' : 'http_error', {
        ...meta, ms: Math.round(performance.now() - start), providerResponse: safeIdentifier(id), tokens,
        finish: safeIdentifier(choices?.[0]?.finish_reason), responseStatus: safeIdentifier(status),
      }, response.ok ? result : undefined);
      return result;
    } catch (error) {
      const failure = ['TimeoutError', 'AbortError'].includes(error.name) ? 'timeout' : 'invalid_json';
      record('model.response', failure, { ...meta, ms: Math.round(performance.now() - start) });
      throw error;
    }
  };
  attempts.set(response, attempt);
  if (!response.ok) record('model.http', 'http_error', { ...meta, ms: Math.round(performance.now() - start) });
  return response;
}
