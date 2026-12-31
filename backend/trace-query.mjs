import { first, rows, withTransaction } from './storage-query.mjs';
import { assistantToolRegistry } from './assistant-tools.mjs';
import { problem } from './http-errors.mjs';
import { externalNamePattern } from './mcp-catalog.mjs';
import { createTraceExecution, executionEventStages, executionMetadata, executionStatus } from './trace-execution.mjs';
import { isProgressKind } from './web-progress.mjs';
import { tokenFields } from './model-execution.mjs';
import { agentPolicyBounds, toolBatchLimit } from './agent-policy.mjs';
import { proposalBytes } from './task-plan.mjs';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const eventId = new RegExp(uuid.source.slice(0, -1) + '(?::[1-9][0-9]{0,14})?$', 'u');
const identifier = /^[a-z0-9_.:-]{1,80}$/iu;
const pageSize = 30;
const eventLimit = 500;
const eventColumns = 'id,at::float8,stage,status,tool,detail,body_status AS "bodyStatus",seq';
const tools = new Set(assistantToolRegistry.names);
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

export async function traceList(pool, query, owner = null) {
  const clauses = owner ? ['t.web_account_id=$1'] : [];
  const params = owner ? [owner] : [];
  for (const [name, format] of [['platform', identifier], ['slot', identifier], ['id', uuid]]) {
    const value = filter(query, name, format);
    if (value) { clauses.push(`t.${name}=$${params.push(value)}`); }
  }
  const since = filter(query, 'since', /^\d{1,13}$/u);
  if (since) { clauses.push(`t.started>=$${params.push(Number(since))}`); }
  for (const name of ['stage', 'status', 'tool']) {
    const value = filter(query, name, identifier);
    if (value) {
      if (name === 'tool' && !tools.has(value) && !externalNamePattern.test(value)) return { rows: [], next: null };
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

const sharedRules = ['user_unmatched', 'result_not_dependency', 'missing_unknown'];
const inputRules = new Set([...sharedRules, 'input_malformed', 'input_duplicate', 'source_unknown']);
const argumentRules = new Set([...sharedRules, 'argument_unknown', 'binding_malformed', 'result_path', 'result_type']);
const stepRules = new Set(['binding_schema', 'arguments_malformed', 'argument_required', 'arguments_invalid']);
// Each entry before the first failure needs at least an empty key, the shortest valid binding and a comma.
const minPriorBindingBytes = Buffer.byteLength('"":{"source":"user","ref":"x"},');
const argumentIndexLimit = Math.ceil(proposalBytes / minPriorBindingBytes);

function planRejection(source, fullAdmin) {
  const detail = {};
  const position = (key, limit) => {
    const value = source[key];
    if (Number.isSafeInteger(value) && value >= 0 && value < limit) detail[key] = value;
  };
  if (Number.isSafeInteger(source.attempt) && source.attempt >= 0) detail.attempt = source.attempt;
  const { reason, rule } = source;
  if (!fullAdmin || !['references', 'bindings'].includes(reason)) return detail;
  detail.reason = reason;
  if (reason === 'references' && rule === 'missing_unused') {
    detail.rule = rule;
    position('missingIndex', toolBatchLimit);
    return detail;
  }
  if (reason === 'references' && inputRules.has(rule)) position('inputIndex', toolBatchLimit);
  else if (reason === 'bindings' && argumentRules.has(rule)) position('argumentIndex', argumentIndexLimit);
  else if (reason !== 'bindings' || !stepRules.has(rule)) return detail;
  detail.rule = rule;
  position('stepIndex', agentPolicyBounds.toolDispatches[1]);
  return detail;
}

function eventMetadata(row, fullAdmin = false) {
  let source;
  try { source = JSON.parse(row.detail) ?? {}; } catch { source = {}; }
  const { id, at, stage, status, tool, bodyStatus } = row;
  if (stage === 'task.plan' && status === 'rejected') {
    return { id, at, stage, status, tool: null, bodyStatus, detail: planRejection(source, fullAdmin) };
  }
  const detail = executionMetadata(source, row.stage);
  const numericFields = row.stage === 'mcp.attempt' ? ['ms', 'attempt'] : ['ms', 'http', 'attempt', 'attempts', 'nextAttempt'];
  for (const name of numericFields) {
    if (Number.isSafeInteger(source[name]) && source[name] >= 0) detail[name] = source[name];
  }
  if (row.stage.startsWith('model.')) {
    for (const name of ['candidateId', 'fromCandidateId']) {
      if (typeof source[name] === 'string' && identifier.test(source[name])) detail[name] = source[name];
    }
    if (['chat', 'responses'].includes(source.protocol)) detail.protocol = source.protocol;
  }
  if (['model.failover', 'reply', 'tool.guard', 'plan.proposal'].includes(row.stage) &&
      typeof source.reason === 'string' && identifier.test(source.reason)) detail.reason = source.reason;
  if (row.stage === 'web.progress' && /^(?:[1-9]\d*)\.[1-9]\d*$/u.test(source.stepId ?? '')) {
    detail.stepId = source.stepId;
    if (isProgressKind(source.kind)) detail.kind = source.kind;
  }
  if (/^s[1-9]\d?$/u.test(source.taskStep ?? '') && Number.isSafeInteger(source.proposalAttempt) && source.proposalAttempt > 0) {
    detail.taskStep = source.taskStep;
    detail.proposalAttempt = source.proposalAttempt;
  }
  if (row.stage === 'chat.job' && typeof source.requestId === 'string' && uuid.test(source.requestId)) detail.requestId = source.requestId;
  if (stage === 'tool.result' && (source.externalTool === true || externalNamePattern.test(tool ?? ''))) detail.externalTool = true;
  return { id, at, stage, status: executionStatus(stage, status), tool: tools.has(tool) ? tool : null, bodyStatus, detail };
}

export function traceDetail(pool, id, owner = null) {
  if (!uuid.test(id)) throw problem(400, '请求追踪编号无效');
  return withReader(() => withTransaction(pool, async db => {
    await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const trace = await first(db, `SELECT ${traceColumns}, ${outcome} AS outcome FROM trace t
      WHERE t.id=$1 AND ($2::uuid IS NULL OR t.web_account_id=$2)`, [id, owner]);
    if (!trace) throw problem(404, '该请求不存在或已超过留存期限');
    const events = await rows(db, `SELECT ${eventColumns} FROM event WHERE trace_id=$1 ORDER BY seq LIMIT $2`, [id, eventLimit + 1]);
    const visible = events.slice(0, eventLimit).map(row => eventMetadata(row, owner === null));
    const execution = createTraceExecution(trace.ended);
    for (const event of visible) execution.add(event);
    const truncated = events.length > eventLimit;
    if (truncated) await collectRemainingEvents(db, id, events[eventLimit - 1].seq, execution);
    const summary = execution.finish();
    if (owner) {
      for (const { detail } of visible) { delete detail.candidateId; delete detail.fromCandidateId; }
      for (const attempt of summary.attempts) attempt.candidateId = null;
    }
    return { ...trace, events: visible, execution: summary, truncated };
  }));
}

async function collectRemainingEvents(db, id, after, execution) {
  let batch;
  do {
    batch = await rows(db, `SELECT ${eventColumns} FROM event
      WHERE trace_id=$1 AND seq>$2 AND stage=ANY($3::text[]) ORDER BY seq LIMIT $4`, [id, after, executionEventStages, eventLimit]);
    for (const row of batch) execution.add(eventMetadata(row));
    after = batch.at(-1)?.seq;
  } while (batch.length === eventLimit);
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

function addMetrics(target, summary) {
  for (const stage of Object.values(summary.stages)) {
    target.modelAttempts += stage.attempts;
    for (const key of tokenFields) {
      const value = stage[key];
      if (!value.measured) continue;
      target.tokens[key].total = (target.tokens[key].total ?? 0) + value.total;
      target.tokens[key].measured += value.measured;
    }
    if (stage.estimatedCostCny) {
      const cost = target.estimatedCostCny ??= { min: 0, max: 0, measured: 0 };
      for (const key of Object.keys(cost)) cost[key] += stage.estimatedCostCny[key];
    }
  }
  target.localToolDispatches += summary.local.admissions.dispatched ?? 0;
  target.externalToolAttempts += summary.mcp?.count ?? 0;
  for (const [key, byRoute] of Object.entries(summary.knowledge)) {
    for (const bySource of Object.values(byRoute)) {
      for (const statuses of Object.values(bySource)) {
        for (const count of Object.values(statuses)) target.knowledge[key] += count;
      }
    }
  }
}

export async function temporaryUsage(db, account) {
  const chat = await first(db, `SELECT (SELECT count(*)::int FROM web_threads WHERE account_id=$1) AS threads,
    count(*)::int AS requests, count(*) FILTER (WHERE status='completed')::int AS completed
    FROM web_requests WHERE account_id=$1`, [account]);
  const usage = { chat: { ...chat, tracedAttempts: 0 }, modelAttempts: 0, localToolDispatches: 0, externalToolAttempts: 0,
    tokens: Object.fromEntries(tokenFields.map(key => [key, { total: null, measured: 0 }])),
    estimatedCostCny: null, knowledge: { retrieval: 0, validation: 0 } };
  let after = '';
  for (;;) {
    const traces = await rows(db, `SELECT t.id,t.ended,EXISTS (
      SELECT 1 FROM event e WHERE e.trace_id=t.id AND e.stage='delivery' AND e.status='http_response'
    ) AS "legacyCompleted"
      FROM trace t WHERE t.web_account_id=$1 AND t.id>$2 ORDER BY t.id LIMIT $3`, [account, after, pageSize]);
    usage.chat.tracedAttempts += traces.length;
    for (const { id, ended, legacyCompleted } of traces) {
      // Only legacy replies emit this delivery event. Durable requests are already counted by request ID.
      if (legacyCompleted) {
        usage.chat.requests++;
        usage.chat.completed++;
      }
      const execution = createTraceExecution(ended);
      await collectRemainingEvents(db, id, 0, execution);
      addMetrics(usage, execution.finish());
      after = id;
    }
    if (traces.length < pageSize) return usage;
  }
}
