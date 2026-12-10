import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { linkRequestTrace } from './http-access-log.mjs';

const context = new AsyncLocalStorage();
const attempts = new WeakMap();
const activeTraces = new Set();
const day = 86400000;
const hour = 3600000;
const limit = 2 * 1024 * 1024;
const schema = `
    PRAGMA busy_timeout=200;
    PRAGMA foreign_keys=ON;
    PRAGMA secure_delete=ON;
    PRAGMA auto_vacuum=INCREMENTAL;
    CREATE TABLE IF NOT EXISTS trace (
      id TEXT PRIMARY KEY, started INTEGER, ended INTEGER, platform TEXT, slot TEXT, scope TEXT
    );
    CREATE INDEX IF NOT EXISTS trace_scope ON trace(scope);
    CREATE INDEX IF NOT EXISTS trace_started ON trace(started);
    CREATE TABLE IF NOT EXISTS event (
      id TEXT PRIMARY KEY, trace_id TEXT REFERENCES trace(id) ON DELETE CASCADE,
      at INTEGER, stage TEXT, status TEXT, tool TEXT, detail TEXT, body_status TEXT
    );
    CREATE INDEX IF NOT EXISTS event_trace ON event(trace_id);
    CREATE INDEX IF NOT EXISTS event_search ON event(stage,status,tool,at);
    CREATE TABLE IF NOT EXISTS body (id TEXT PRIMARY KEY REFERENCES event(id) ON DELETE CASCADE, content TEXT, bytes INTEGER);
    CREATE TABLE IF NOT EXISTS knowledge_trace (
      id TEXT PRIMARY KEY REFERENCES trace(id) ON DELETE CASCADE, revoked INTEGER DEFAULT 0
    );
`;
let store;
let warned = false;
let unavailable = false;

export class TraceCleanupUnavailable extends Error {
  status = 503;

  constructor(cause) {
    super('诊断正文暂时无法清理，请稍后重试。', { cause });
  }
}

function safely(work) {
  try { return work(); }
  catch {
    if (!warned) console.warn('Agent 追踪存储不可用，可能缺少排查记录');
    warned = true;
  }
}

export function openTraceStore(path, { now = Date.now, ttl = 72 * hour, capacity = 64 * 1024 * 1024 } = {}) {
  if (path !== ':memory:') closeSync(openSync(path, 'a', 0o600));
  const db = new DatabaseSync(path);
  db.exec(schema);
  const expire = (where, reason, ...args) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (reason === 'cleared') {
        db.prepare(`UPDATE knowledge_trace SET revoked=1 WHERE id IN (${where})`).run(...args);
      }
      db.prepare(`UPDATE event SET body_status=? WHERE body_status='stored' AND trace_id IN (${where})`).run(reason, ...args);
      db.prepare(`DELETE FROM body WHERE id IN (SELECT id FROM event WHERE trace_id IN (${where}))`).run(...args);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  const purge = () => {
    expire('SELECT id FROM trace WHERE ended<=?', 'expired', now() - ttl);
    db.prepare('DELETE FROM trace WHERE ended<=?').run(now() - 30 * day);
    db.exec('PRAGMA incremental_vacuum(256)');
  };
  // Recover unfinished console traces and stale knowledge-service traces.
  const start = () => {
    db.prepare("UPDATE trace SET ended=? WHERE ended IS NULL AND (platform<>'knowledge' OR started<?)")
      .run(now(), now() - day);
    purge();
  };
  const bytes = () => db.prepare('SELECT coalesce(sum(bytes),0) AS n FROM body').get().n;
  return {
    start, purge, close: () => db.close(),
    clear(scope) {
      if (scope) expire('SELECT id FROM trace WHERE scope=?', 'cleared', scope);
    },
    begin(platform, slot, scope, capture) {
      const id = randomUUID();
      db.prepare('INSERT INTO trace VALUES (?,?,NULL,?,?,?)').run(id, now(), platform, slot, scope);
      return { id, scope, capture, sequence: 0, secrets: new Set() };
    },
    knowledge(id) { db.prepare('INSERT OR IGNORE INTO knowledge_trace(id) VALUES (?)').run(id); },
    end(id) { db.prepare('UPDATE trace SET ended=? WHERE id=?').run(now(), id); },
    write(trace, stage, status, detail, payload) {
      const id = trace.id + ':' + ++trace.sequence;
      const content = trace.capture && payload !== undefined
        ? JSON.stringify(payload, (name, value) => redact(name, value, trace.secrets)) : undefined;
      const size = content === undefined ? 0 : Buffer.byteLength(content);
      if (size) {
        detail = { ...detail, bytes: size, originalBytes: Buffer.byteLength(JSON.stringify(payload)),
          fields: payload && typeof payload === 'object' ? Object.keys(payload).filter(field =>
            /^(?:model|messages|instructions|input|tools|include|choices|output|arguments|data|error)$/u.test(field)) : undefined };
      }
      const state = content === undefined ? 'not_captured'
        : size > limit ? 'over_limit' : 'write_failed';
      db.prepare('INSERT INTO event VALUES (?,?,?,?,?,?,?,?)')
        .run(id, trace.id, now(), stage, status, safeIdentifier(redact('', detail.tool, trace.secrets)) ?? null,
          JSON.stringify(detail, (name, value) => redact(name, value, trace.secrets)), state);
      if (state === 'write_failed') {
        db.exec('BEGIN IMMEDIATE');
        try {
          const revoked = db.prepare('SELECT revoked FROM knowledge_trace WHERE id=?').get(trace.id)?.revoked;
          let outcome = revoked ? 'cleared' : 'over_limit';
          if (!revoked && bytes() + size <= capacity) {
            db.prepare('INSERT INTO body VALUES (?,?,?)').run(id, content, size);
            outcome = 'stored';
          }
          db.prepare('UPDATE event SET body_status=? WHERE id=?').run(outcome, id);
          db.exec('COMMIT');
        } catch (error) { db.exec('ROLLBACK'); throw error; }
      }
      return id;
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

export function installTracing(factory) {
  const installed = safely(() => {
    const instance = factory();
    instance.start();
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
  if (active) return safely(() => active.store.write(active.trace, stage, status, detail, payload));
}

export function markKnowledgeTrace() {
  const active = context.getStore();
  if (!active) return;
  if (!safely(() => { active.store.knowledge(active.trace.id); return true; })) active.trace.capture = false;
}

export function clearTraceScope(scope) {
  for (const trace of activeTraces) if (trace.scope === scope) trace.capture = false;
  try {
    if (unavailable) throw Error('Agent trace store unavailable');
    store?.clear(scope);
  } catch (cause) {
    throw new TraceCleanupUnavailable(cause);
  }
}

export async function traced(platform, slot, scope, work, { capture = true } = {}) {
  if (!store || traceId()) return work();
  const trace = safely(() => store.begin(platform, slot, scope, capture));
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
    finally { activeTraces.delete(trace); safely(() => store.end(trace.id)); }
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
