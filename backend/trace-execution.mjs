import { amount, count, modelPurposeStage, tokenFields } from './model-execution.mjs';
import { validEffort } from './model-reasoning.mjs';
import { publicCnyEstimate } from './deepseek-pricing.mjs';

const reviewReasons = new Set([
  'role_change', 'unsupported', 'contradicted', 'insufficient_evidence', 'needs_knowledge', 'intent_denied', 'ambiguous_target',
  'missing_answer', 'incomplete_task', 'policy_violation', 'unauthorized', 'stale_binding', 'invalid_reference', 'invalid_receipt',
  'invalid_argument', 'cancelled', 'budget_exceeded', 'timeout', 'http_error', 'service_error', 'invalid_verdict', 'missing_check',
  'duplicate_check', 'unknown_check', 'refused', 'incomplete_response', 'unexpected_tool', 'not_applicable', 'off', 'not_run',
]);
const statuses = new Set(['unsupported', 'mismatch', 'confirmed', 'provider_default', 'unconfirmed']);
const mcpTimes = ['queueMs', 'dnsMs', 'tcpMs', 'tlsMs', 'initializeMs', 'initializedMs', 'permissionMs', 'callWaitMs', 'bodyMs'];
const transportCounts = ['requests', 'initializations', 'connections', 'socketReuses'];
const mcpCounts = [...transportCounts, 'businessRequests', 'handshakeRequests', 'charged'];
const queueStatuses = new Set(['not_entered', 'acquired', 'timeout', 'cancelled', 'failed']);
const settlements = new Set(['not_reserved', 'unknown', 'settled']);
const admissions = new Set(['dispatched', 'reused', 'invalid', 'denied']);
const knowledgeRoutes = new Set(['explicit', 'handoff', 'audit_recovery']);
const retrievalSources = new Set(['initial', 'supplemental']);
const validationPhases = new Set(['dispatch', 'post_review', 'save', 'delivery']);
const modelStages = ['model.request', 'model.http', 'model.response'];
const timingStages = ['tool.result', 'mcp.attempt', 'reply.review', 'knowledge.retrieval', 'knowledge.validation'];
export const executionEventStages = Object.freeze([...modelStages, ...timingStages,
  'knowledge.retrieval.timing', 'audit', 'review.result', 'chat.job', 'chat.transport']);
const statusGroups = new Map([
  ['review.check', new Set(['pass', 'reject', 'skipped'])],
  ['review.result', new Set(['pass', 'reject', 'error', 'skipped'])],
  ['model.request', new Set(['submitted'])], ['model.http', new Set(['http_error'])],
  ['model.response', new Set(['received', 'http_error', 'network_error', 'invalid_json', 'provider_error', 'partial', 'refused', 'timeout', 'cancelled'])],
  ['tool.result', new Set(['ok', 'rejected', 'failed', 'exception', 'timeout', 'cancelled', 'revoked'])],
  ['mcp.attempt', new Set(['completed', 'timeout', 'network', 'upstream', 'rate_limited', 'auth', 'auth_blocked', 'malformed', 'endpoint', 'protocol',
    'http', 'rpc_error', 'oversized', 'tool_error', 'revoked', 'unavailable', 'cancelled', 'duplicate', 'no_data', 'quota', 'cooldown', 'tool_paused',
    'turn_limit', 'session_expired'])],
  ['audit', new Set(['ALLOW', 'ROLE_CHANGE', 'POLICY_VIOLATION', 'UNSUPPORTED_TOOL_CLAIM', 'NEEDS_KNOWLEDGE', 'invalid_verdict', 'SUPPORTED',
    'CONTRADICTED', 'MISSING_ANSWER', 'INCOMPLETE_TASK', 'INSUFFICIENT_EVIDENCE', 'facts', 'conflict', 'clarify', 'evidence', 'failed'])],
]);
const evidenceFailures = ['failed', 'timeout', 'cancelled', 'revoked', 'source_changed'];
statusGroups.set('knowledge.retrieval', new Set(['matched', 'empty', ...evidenceFailures]));
statusGroups.set('knowledge.retrieval.timing', statusGroups.get('knowledge.retrieval'));
statusGroups.set('knowledge.validation', new Set(['valid', ...evidenceFailures]));

export const executionStatus = (stage, status) => statusGroups.get(stage)?.has(status) === false ? 'unknown' : status;

function mcpMetadata(source) {
  const metrics = {};
  for (const key of mcpTimes) {
    if (amount(source[key]) && count(Math.round(source[key]))) metrics[key] = Math.round(source[key]);
  }
  for (const key of transportCounts) if (count(source[key])) metrics[key] = source[key];
  if (count(source.businessRequests) && source.businessRequests <= 1) metrics.businessRequests = source.businessRequests;
  if (count(source.handshakeRequests) && source.handshakeRequests <= 2) metrics.handshakeRequests = source.handshakeRequests;
  if (source.charged === null || source.settlement === 'unknown') metrics.charged = null;
  else if (count(source.charged) && source.charged <= 1) metrics.charged = source.charged;
  if (queueStatuses.has(source.queueStatus)) metrics.queueStatus = source.queueStatus;
  if (settlements.has(source.settlement)) metrics.settlement = source.settlement;
  for (const key of ['sessionReused', 'stateful', 'queueTimeout']) if (typeof source[key] === 'boolean') metrics[key] = source[key];
  if (metrics.sessionReused) {
    const skipped = ['initializeMs', 'initializedMs'];
    if (metrics.socketReuses === 1) skipped.push('tcpMs', 'tlsMs');
    metrics.skipped = skipped.filter(key => metrics[key] === undefined);
  }
  return metrics;
}

export function executionMetadata(source, stage) {
  const detail = {};
  if ((executionEventStages.includes(stage) || stage.startsWith('model.') || stage === 'tool.guard') &&
      count(source.requestAttempt) && source.requestAttempt > 0) detail.requestAttempt = source.requestAttempt;
  if (stage === 'mcp.attempt' && source.mcp && typeof source.mcp === 'object') detail.mcp = mcpMetadata(source.mcp);
  if (stage === 'tool.result' && admissions.has(source.admission)) detail.admission = source.admission;
  if (stage === 'knowledge.retrieval' || stage === 'knowledge.validation') {
    if (knowledgeRoutes.has(source.route)) detail.route = source.route;
    if (stage === 'knowledge.retrieval' && retrievalSources.has(source.source)) detail.source = source.source;
    if (stage === 'knowledge.validation' && validationPhases.has(source.phase)) detail.phase = source.phase;
    const fields = stage === 'knowledge.retrieval' ? ['count', 'added'] : ['count', 'supplemental'];
    for (const field of fields) if (count(source[field])) detail[field] = source[field];
  }
  if ((stage.startsWith('model.') || stage === 'audit' || stage === 'knowledge.validation') && modelPurposeStage(source.purpose)) {
    detail.purpose = source.purpose;
  }
  if (['generation', 'review', 'probe'].includes(source.role)) detail.role = source.role;
  if (stage === 'review.check' || stage === 'review.result') {
    if (source.version === 1) detail.version = 1;
    for (const key of ['round', 'repairs']) if ([0, 1].includes(source[key])) detail[key] = source[key];
    if (['pre_action', 'completion', 'delivery'].includes(source.phase)) detail.phase = source.phase;
    if (['enforce', 'shadow', 'off'].includes(source.mode)) detail.mode = source.mode;
    if (['persona', 'grounding', 'intent', 'coverage', 'safety'].includes(source.check)) detail.check = source.check;
    if (['none', 'applied', 'unknown'].includes(source.effects)) detail.effects = source.effects;
    if (['task_intent', 'completion_check', 'audit', 'reaudit'].includes(source.purpose)) detail.purpose = source.purpose;
    if (count(source.requestAttempt)) detail.requestAttempt = source.requestAttempt;
    for (const key of ['ms', 'attempt']) detail[key] = count(source[key]) ? source[key] : null;
    detail.reason = reviewReasons.has(source.reason) ? source.reason : null;
  }
  if (!stage.startsWith('model.')) return detail;
  if (modelStages.includes(stage) && typeof source.protocolFallback === 'boolean') detail.protocolFallback = source.protocolFallback;
  for (const key of ['requestedEffort', 'sentEffort', 'reportedEffort']) {
    if (source[key] === null || validEffort(source[key])) detail[key] = source[key];
  }
  if (statuses.has(source.reasoningStatus)) detail.reasoningStatus = source.reasoningStatus;
  if (count(source.firstOutputMs)) detail.firstOutputMs = source.firstOutputMs;
  if (amount(source.costUsd)) detail.costUsd = source.costUsd;
  const estimatedCostCny = publicCnyEstimate(source.estimatedCostCny);
  if (estimatedCostCny) detail.estimatedCostCny = estimatedCostCny;
  if (source.usageConflict === true) detail.usageConflict = true;
  for (const key of [...tokenFields, 'prompt_tokens', 'completion_tokens']) {
    if (count(source.tokens?.[key])) detail[key] = source.tokens[key];
  }
  return detail;
}

function aggregate(records, fields) {
  return Object.fromEntries(fields.map(key => {
    const measured = records.map(record => record[key]).filter(amount);
    // Keep the number of observations alongside partial sums.
    return [key, { total: measured.length ? measured.reduce((sum, value) => sum + value, 0) : null, measured: measured.length }];
  }));
}

function estimatedTotal(records) {
  const estimates = records.map(record => record.estimatedCostCny).filter(Boolean);
  if (!estimates.length) return null;
  return {
    min: estimates.reduce((sum, estimate) => sum + estimate.min, 0),
    max: estimates.reduce((sum, estimate) => sum + estimate.max, 0),
    measured: estimates.length,
  };
}

function increment(group, key) {
  group[key] = (group[key] ?? 0) + 1;
}

const booleanCount = value => typeof value === 'boolean' ? Number(value) : null;

function observeMcp(mcp, id, status, detail) {
  const row = { eventId: id, status, attempt: detail.attempt ?? null, ms: detail.ms ?? null,
    requestAttempt: detail.requestAttempt ?? null, ...(detail.mcp ?? {}) };
  if (mcp.attempts.length < 500) mcp.attempts.push(row);
  mcp.count++;
  increment(mcp.statuses, status);
  increment(mcp.queueStatuses, queueStatuses.has(row.queueStatus) ? row.queueStatus : 'unknown');
  const retries = count(row.attempt) && row.attempt > 0 ? Number(row.attempt > 1) : null;
  const values = { ...row, retries, sessionReuses: booleanCount(row.sessionReused) };
  for (const [key, metric] of Object.entries(mcp.totals)) {
    if (!amount(values[key])) continue;
    metric.total = (metric.total ?? 0) + values[key];
    metric.measured++;
  }
}

function observeKnowledge(knowledge, operation, status, detail) {
  const phase = operation === 'knowledge.retrieval' ? 'retrieval' : 'validation';
  // Older failures wrote a timing event and a separate unmeasured failure marker.
  if (phase === 'retrieval' && status === 'failed' && detail.ms == null && !detail.source) return;
  const route = knowledgeRoutes.has(detail.route) ? detail.route : 'unknown';
  const label = phase === 'retrieval' ? detail.source : detail.phase;
  const allowed = phase === 'retrieval' ? retrievalSources : validationPhases;
  const byRoute = knowledge[phase][route] ??= {};
  increment(byRoute[allowed.has(label) ? label : 'unknown'] ??= {}, status);
}

function modelExecutionSummary(grouped, ended) {
  const attempts = [...grouped].map(([attempt, entry]) => {
    const terminal = entry['model.response'] ?? entry['model.http'];
    const detail = { ...entry['model.request']?.detail, ...terminal?.detail };
    const legacy = detail.role !== 'generation';
    const stage = legacy && detail.purpose === 'task_intent' ? 'decision'
      : legacy && detail.purpose === 'completion_check' ? 'review' : modelPurposeStage(detail.purpose);
    const metrics = Object.fromEntries(tokenFields.map(key => [key,
      detail[key] ?? (key === 'input_tokens' ? detail.prompt_tokens : key === 'output_tokens' ? detail.completion_tokens : null) ?? null]));
    return {
      attempt, stage: stage ?? 'model', status: terminal?.status ?? (ended ? 'interrupted' : 'running'),
      ...(detail.role && { role: detail.role }), candidateId: detail.candidateId ?? null,
      protocol: detail.protocol ?? null, purpose: stage ? detail.purpose : null,
      requestAttempt: detail.requestAttempt ?? null, protocolFallback: typeof detail.protocolFallback === 'boolean' ? detail.protocolFallback : null,
      http: detail.http ?? null,
      requestedEffort: detail.requestedEffort ?? null, sentEffort: detail.sentEffort ?? null, reportedEffort: detail.reportedEffort ?? null,
      reasoningStatus: detail.reasoningStatus ?? null, usageConflict: detail.usageConflict === true,
      ms: terminal ? detail.ms ?? null : null, firstOutputMs: terminal ? detail.firstOutputMs ?? null : null,
      costUsd: terminal ? detail.costUsd ?? null : null,
      estimatedCostCny: terminal ? detail.estimatedCostCny ?? null : null, ...metrics,
    };
  });
  const stages = Object.fromEntries([...Map.groupBy(attempts, item => item.stage)].map(([stage, matching]) =>
    [stage, { attempts: matching.length, estimatedCostCny: estimatedTotal(matching), ...aggregate(matching, ['ms', 'costUsd', ...tokenFields]) }]));
  const purposes = Object.fromEntries([...Map.groupBy(attempts, item => item.purpose ?? 'unknown')].map(([purpose, matching]) => {
    const statuses = {};
    for (const item of matching) increment(statuses, item.status);
    const measured = matching.map(item => ({ protocolFallbacks: booleanCount(item.protocolFallback) }));
    return [purpose, { stage: matching[0].stage, attempts: matching.length, statuses, ...aggregate(measured, ['protocolFallbacks']) }];
  }));
  return { attempts: attempts.slice(0, 500), stages, purposes, attemptsTruncated: attempts.length > 500 };
}

export function createTraceExecution(ended) {
  const grouped = new Map(), timing = {}, delivery = {};
  const local = { admissions: {}, statuses: {} }, knowledge = { retrieval: {}, validation: {} }, review = {};
  const mcp = { count: 0, attempts: [], statuses: {}, queueStatuses: {}, totals: aggregate([], ['ms', ...mcpTimes, ...mcpCounts,
    'sessionReuses', 'retries']) };
  let requestAttempt;
  return {
    add({ id, stage, status: stored, detail }) {
      const attempt = detail.requestAttempt ?? (['chat.job', 'chat.transport'].includes(stage) ? detail.attempt : undefined);
      if (count(attempt) && attempt > 0) requestAttempt = requestAttempt === undefined || requestAttempt === attempt ? attempt : null;
      const status = executionStatus(stage, stored);
      if (modelStages.includes(stage) && count(detail.attempt) && detail.attempt > 0) {
        const entry = grouped.get(detail.attempt) ?? {};
        entry[stage] = { status, detail };
        grouped.set(detail.attempt, entry);
      }
      if (stage === 'mcp.attempt') observeMcp(mcp, id, status, detail);
      if (stage === 'review.result' && detail.purpose && detail.role !== 'generation') {
        if (detail.phase !== 'delivery') increment(review[detail.purpose] ??= {}, status);
        else {
          const coverage = ['missing_answer', 'incomplete_task'].includes(detail.reason);
          increment(delivery[detail.purpose] ??= {}, coverage ? 'INCOMPLETE_TASK' : status);
        }
      }
      if (stage === 'audit') increment(review[modelPurposeStage(detail.purpose) === 'review' ? detail.purpose : 'unknown'] ??= {}, status);
      if (stage === 'tool.result') {
        if (detail.externalTool) return;
        increment(local.admissions, admissions.has(detail.admission) ? detail.admission : 'unknown');
        increment(local.statuses, status);
        if (admissions.has(detail.admission) && detail.admission !== 'dispatched') return;
      }
      const operation = stage === 'knowledge.retrieval.timing' ? 'knowledge.retrieval' : stage;
      if (['knowledge.retrieval', 'knowledge.validation'].includes(operation)) observeKnowledge(knowledge, operation, status, detail);
      if (timingStages.includes(operation) && count(detail.ms)) {
        const entry = timing[operation] ??= { ms: 0, measured: 0 };
        entry.ms += detail.ms;
        entry.measured++;
      }
    },
    finish() {
      for (const [purpose, totals] of Object.entries(delivery)) {
        if (!review[purpose]) review[purpose] = totals;
        else if (totals.INCOMPLETE_TASK) {
          review[purpose].INCOMPLETE_TASK = Math.max(review[purpose].INCOMPLETE_TASK ?? 0, totals.INCOMPLETE_TASK);
        }
      }
      return { ...modelExecutionSummary(grouped, ended), timing, local, knowledge, review, requestAttempt: requestAttempt ?? null,
        ...(mcp.count && { mcp: { ...mcp, attemptsTruncated: mcp.count > 500, unknownCharges: mcp.count - mcp.totals.charged.measured } }) };
    },
  };
}

export function traceExecution(events, ended) {
  const execution = createTraceExecution(ended);
  for (const event of events) execution.add(event);
  return execution.finish();
}
