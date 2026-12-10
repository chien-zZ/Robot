import { first, rows } from './storage-query.mjs';
import { calculatorTools } from './calculator.mjs';
import { problem } from './http-errors.mjs';
import { reminderTools } from './reminders.mjs';
import { urlReaderTool } from './url-reader.mjs';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const eventId = new RegExp(uuid.source.slice(0, -1) + '(?::[1-9][0-9]{0,14})?$', 'u');
const identifier = /^[a-z0-9_.:-]{1,80}$/iu;
const pageSize = 30;
const tools = new Set(['get_current_time', ...[...calculatorTools, ...reminderTools, urlReaderTool].map(tool => tool.name)]);
const traceColumns = 't.id, t.started::float8 AS started, t.ended::float8 AS ended, t.platform, t.slot';
const outcome = `coalesce((SELECT e.status FROM event e WHERE e.trace_id=t.id AND (
  (e.stage='delivery' AND e.status IN ('confirmed','rejected','unconfirmed','accepted','queued','submitting','http_response','authorization_changed'))
  OR (e.stage='reminder.delivery' AND e.status IN ('sent','revoked','unconfirmed','prepare_failed'))
  OR (e.stage='routing' AND e.status IN ('not_authorized','not_eligible','duplicate'))
  OR (e.stage='reply' AND e.status='blocked')
  OR (e.stage='audit' AND e.status<>'ALLOW' AND t.ended IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM event a WHERE a.trace_id=t.id AND (a.stage='reply' OR (a.stage='audit' AND a.seq>e.seq))))
  OR (e.stage='request' AND e.status='failed')
  OR (e.stage='chat.job' AND e.status='failed')
  OR (e.stage LIKE 'model.%' AND e.status IN ('http_error','timeout','network_error','invalid_json') AND EXISTS (
    SELECT 1 FROM event f WHERE f.trace_id=t.id AND f.stage='request' AND f.status='failed'))
) ORDER BY CASE e.stage WHEN 'delivery' THEN 0 WHEN 'reminder.delivery' THEN 0 WHEN 'routing' THEN 1
  WHEN 'reply' THEN 1 WHEN 'audit' THEN 2 WHEN 'request' THEN 4 WHEN 'chat.job' THEN 5 ELSE 3 END, e.seq DESC LIMIT 1),
  CASE WHEN t.ended IS NULL THEN 'running' ELSE 'ended' END)`;

function filter(query, name, format) {
  const value = query.get(name);
  if (!value) return null;
  if (!format.test(value)) throw problem(400, '请求追踪筛选条件无效');
  return value;
}

async function withReader(read) {
  try { return await read(); }
  catch (error) {
    if (error.status) throw error;
    throw problem(503, '请求追踪数据暂不可用，请稍后重试');
  }
}

export async function traceList(pool, query) {
  const clauses = [];
  const params = [];
  for (const [name, format] of [['platform', identifier], ['slot', identifier], ['id', uuid]]) {
    const value = filter(query, name, format);
    if (value) { clauses.push(`t.${name}=$${params.push(value)}`); }
  }
  const since = filter(query, 'since', /^\d{1,13}$/u);
  if (since) { clauses.push(`t.started>=$${params.push(Number(since))}`); }
  for (const name of ['stage', 'status', 'tool']) {
    const value = filter(query, name, identifier);
    if (value) {
      if (name === 'tool' && !tools.has(value)) return { rows: [], next: null };
      clauses.push(`EXISTS (SELECT 1 FROM event e WHERE e.trace_id=t.id AND e.${name}=$${params.push(value)})`);
    }
  }
  const cursor = filter(query, 'cursor', /^\d{1,13}:[0-9a-f-]{36}$/u);
  if (cursor) {
    const [at, id] = cursor.split(':');
    if (!uuid.test(id)) throw problem(400, '请求追踪分页位置无效');
    clauses.push(`(t.started,t.id)<($${params.push(Number(at))},$${params.push(id)})`);
  }
  const records = await withReader(() => rows(pool, `SELECT ${traceColumns}, ${outcome} AS outcome FROM trace t
    ${clauses.length ? 'WHERE ' + clauses.join(' AND ') : ''} ORDER BY t.started DESC,t.id DESC LIMIT $${params.length + 1}`,
  [...params, pageSize + 1]));
  const more = records.length > pageSize;
  if (more) records.pop();
  const last = records.at(-1);
  return { rows: records, next: more ? `${last.started}:${last.id}` : null };
}

function eventMetadata(row) {
  let source;
  try { source = JSON.parse(row.detail) ?? {}; } catch { source = {}; }
  const detail = {};
  for (const name of ['ms', 'http', 'attempt', 'attempts', 'nextAttempt']) {
    if (Number.isSafeInteger(source[name]) && source[name] >= 0) detail[name] = source[name];
  }
  for (const name of ['candidateId', 'fromCandidateId', 'protocol', 'reason']) {
    if (typeof source[name] === 'string' && identifier.test(source[name])) detail[name] = source[name];
  }
  for (const name of ['input_tokens', 'output_tokens', 'total_tokens', 'prompt_tokens', 'completion_tokens']) {
    if (Number.isSafeInteger(source.tokens?.[name]) && source.tokens[name] >= 0) detail[name] = source.tokens[name];
  }
  const { id, at, stage, status, tool, bodyStatus } = row;
  return { id, at, stage, status, tool: tools.has(tool) ? tool : null, bodyStatus, detail };
}

export function traceDetail(pool, id) {
  if (!uuid.test(id)) throw problem(400, '请求追踪编号无效');
  return withReader(async () => {
    const trace = await first(pool, `SELECT ${traceColumns}, ${outcome} AS outcome FROM trace t WHERE t.id=$1`, [id]);
    if (!trace) throw problem(404, '该请求不存在或已超过留存期限');
    const events = await rows(pool, `SELECT id,at::float8,stage,status,tool,detail,body_status AS "bodyStatus" FROM event
      WHERE trace_id=$1 ORDER BY seq LIMIT 501`, [id]);
    return { ...trace, events: events.slice(0, 500).map(eventMetadata), truncated: events.length > 500 };
  });
}

export function traceEventBody(pool, traceId, id) {
  if (!uuid.test(traceId) || !eventId.test(id)) throw problem(400, '请求或事件编号无效');
  return withReader(async () => {
    const row = await first(pool, `SELECT e.body_status AS "bodyStatus", b.content
      FROM event e LEFT JOIN body b ON b.id=e.id
      WHERE e.trace_id=$1 AND e.id=$2`, [traceId, id]);
    if (!row) throw problem(404, '该事件不存在或已超过留存期限');
    if (row.bodyStatus !== 'stored') return { bodyStatus: row.bodyStatus };
    if (row.content === null) return { bodyStatus: 'unreadable' };
    try { return { bodyStatus: 'stored', body: JSON.parse(row.content) }; }
    catch { return { bodyStatus: 'unreadable' }; }
  });
}
