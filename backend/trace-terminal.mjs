import { localTerminalEnabled, shellLog } from './console-listener.mjs';
import { externalNamePattern } from './mcp-tool-name.mjs';
import { modelPurposeStage } from './model-execution.mjs';
import { toolFailureReason } from './tool-result.mjs';
import { localDisplayHint } from './web-progress-display.mjs';

const toolDenials = { TOOL_PAUSED: 'WARN 工具已暂停', TOOL_TURN_LIMIT: 'WARN 本轮工具预算已用尽', TOOL_DUPLICATE: 'WARN 重复调用' };
const stages = new Map(Object.entries({
  request: ['会话处理', { started: 'DEBUG 开始', completed: 'INFO 处理结束', failed: 'ERROR 处理异常' }],
  routing: ['回复路由', { model: 'INFO 进入模型问答', knowledge: 'INFO 进入知识库问答', fixed: 'INFO 使用固定回复',
    not_authorized: 'WARN 未获授权', not_eligible: 'DEBUG 未满足回复条件', duplicate: 'DEBUG 跳过重复消息', unknown: 'WARN 未识别回复模式' }],
  'model.request': ['模型派发', { submitted: 'DEBUG 请求已发起' }],
  'model.response': ['模型响应', { received: 'INFO 已收到响应', http_error: 'ERROR 上游拒绝请求', network_error: 'ERROR 传输失败',
    timeout: 'ERROR 请求超时', cancelled: 'WARN 请求取消', provider_error: 'ERROR 上游返回错误', invalid_json: 'ERROR 响应格式无效',
    refused: 'WARN 上游拒答', partial: 'WARN 响应不完整' }],
  'model.failover': ['模型切换', { attempt_failed: 'WARN 候选不可用', switched: 'INFO 已切换候选' }],
  'model.route': ['模型协议', { responses_unavailable: 'WARN Responses 接口不可用', search_results_include_rejected: 'WARN 上游拒绝搜索摘录参数',
    chat_only: 'WARN 上游仅支持 Chat 接口', tools_rejected: 'WARN 上游拒绝工具', chat_fallback: 'INFO 改用 Chat 接口' }],
  'model.budget': ['模型预算', { exhausted: 'WARN 已用尽' }],
  'tool.request': ['工具请求', { requested: 'DEBUG 模型请求调用工具' }],
  'tool.guard': ['工具派发', { dispatched: 'DEBUG 已派发工具', reused: 'INFO 复用本轮结果', ...toolDenials }],
  'tool.result': ['工具结果', { ok: 'SUCCESS 已取得结果', failed: 'ERROR 执行失败', rejected: 'WARN 未执行', revoked: 'WARN 授权已失效',
    timeout: 'ERROR 执行超时', cancelled: 'WARN 执行已取消' }],
  'mcp.attempt': ['外部工具尝试', { started: 'DEBUG 开始尝试', completed: 'SUCCESS 执行完成', timeout: 'ERROR 执行超时', no_data: 'WARN 未找到数据',
    rate_limited: 'WARN 上游限流', auth: 'ERROR 上游认证失败', auth_blocked: 'WARN 认证受阻', invalid_arguments: 'WARN 参数无效',
    malformed: 'ERROR 响应无效', oversized: 'ERROR 响应超限', tool_error: 'ERROR 工具返回错误', rpc_error: 'ERROR 远端调用失败',
    http: 'ERROR 上游拒绝请求', upstream: 'ERROR 上游服务失败', network: 'ERROR 网络故障', endpoint: 'ERROR 端点校验失败',
    protocol: 'ERROR 协议不兼容', session_expired: 'WARN 上游会话已失效', cooldown: 'WARN 工具冷却中', quota: 'WARN 额度已用尽',
    unavailable: 'ERROR 服务不可用', revoked: 'WARN 授权已失效', cancelled: 'WARN 执行已取消',
    turn_limit: 'WARN 本轮预算已用尽', duplicate: 'WARN 重复调用', tool_paused: 'WARN 工具已暂停' }],
  'knowledge.retrieval': ['知识库检索', { started: 'DEBUG 开始检索', matched: 'SUCCESS 找到资料', empty: 'WARN 未找到资料' }],
  'knowledge.validation': ['知识库复核', { started: 'DEBUG 开始复核原文', valid: 'SUCCESS 原文复核通过' }],
  'search.evidence': ['搜索取证', { collected: 'INFO 摘录已收集' }],
  'search.supplement': ['搜索补查', { started: 'DEBUG 开始补查', received: 'SUCCESS 找到新摘录', no_new_evidence: 'WARN 未找到新摘录' }],
  audit: ['答复审核', { started: 'DEBUG 开始审核', ALLOW: 'SUCCESS 审核通过', SUPPORTED: 'SUCCESS 证据支持', ROLE_CHANGE: 'WARN 草稿接受角色切换',
    POLICY_VIOLATION: 'WARN 草稿违反规则', UNSUPPORTED_TOOL_CLAIM: 'WARN 工具结果无法支持草稿', NEEDS_KNOWLEDGE: 'WARN 需查询知识库',
    CONTRADICTED: 'WARN 草稿与证据不符', MISSING_ANSWER: 'WARN 草稿遗漏答案', INSUFFICIENT_EVIDENCE: 'WARN 证据不足',
    clarify: 'WARN 缺少需由用户补充的条件', conflict: 'WARN 资料冲突', evidence: 'WARN 证据不足', facts: 'WARN 原文或事实核对未通过',
    invalid_verdict: 'ERROR 审核判定无效', failed: 'ERROR 审核流程异常' }],
  'reply.review': ['审核流程', { approved: 'SUCCESS 答复已通过审核', completed: 'INFO 证据审核结束',
    needs_knowledge: 'INFO 待知识库补证', blocked: 'WARN 答复未通过', failed: 'WARN 审核未通过' }],
  'reply.correction': ['答复重写', { supplemented: 'INFO 依据补查结果重写', existing_evidence: 'INFO 依据已有证据重写',
    policy: 'INFO 按审核规则重写' }],
  'reply.calendar': ['日期核对', { conflicting_evidence_date: 'WARN 证据日期冲突', conflicting_answer_date: 'WARN 答复日期冲突' }],
  reply: ['答复处理', { ready: 'INFO 答复已准备', fallback: 'WARN 使用兜底答复' }],
  delivery: ['答复交付', { submitted: 'DEBUG 正在提交', confirmed: 'SUCCESS 发送已确认', accepted: 'INFO 已受理', queued: 'INFO 已排队',
    submitting: 'INFO 正在发送', unconfirmed: 'WARN 送达未确认', rejected: 'ERROR 交付被拒绝',
    authorization_changed: 'WARN 交付授权已变更', http_response: 'INFO 网页响应已准备' }],
}));

const knowledgeFailures = new Map(Object.entries({ failed: 'ERROR 服务异常', source_changed: 'WARN 原文已变更或不可读',
  revoked: 'WARN 授权已失效', timeout: 'ERROR 操作超时', cancelled: 'WARN 操作已取消' }));
const reasons = new Set(['timeout', 'cancelled', 'network_error', 'invalid_json', 'upstream_error_payload', 'upstream_stream_error',
  'malformed_envelope', 'non_sse', 'http_error', 'service_error', 'invalid_verdict', 'invalid_envelope', 'missing', 'invalid_type', 'invalid_value',
  'unknown_reference', 'missing_reference', 'invalid_quote', 'deadline', 'policy', 'facts', 'date', 'evidence', 'service', 'local_validation',
  'review_length_limit', 'unexpected_tool', 'ambiguous_response', 'invalid_choice_index', 'incomplete_response', 'invalid_role', 'invalid_content',
  'missing_message', 'empty_response', 'refused']);
const reviewFields = new Set(['json', 'response', 'policy', 'evidence', 'sourceIds', 'issue', 'needsSearch', 'query', 'toolQuotes']);
const coverageReasons = new Set(['invalid_fact', 'invalid_requirement_status', 'invalid_proof', 'unknown_proof_source', 'quote_mismatch',
  'incomplete_numeric_quote', 'invalid_calculation_receipt', 'missing_answer_span', 'draft_mismatch', 'insufficient_conflict_proof',
  'missing_proof', 'missing_citation',
  'empty_answer', 'misplaced_citation', 'mismatched_citation', 'numeric_fact_mismatch', 'missing_requirements', 'duplicate_requirement',
  'missing_required_fact', 'conflicting_requirement', 'missing_user_fact', 'invalid_search_gap', 'missing_evidence', 'unsupported_requirement',
  'unbacked_citation', 'invalid_calculation_coverage', 'overlapping_answer_spans', 'uncovered_numbers', 'uncovered_draft']);

function description(stage, status) {
  const outcomes = stages.get(stage)?.[1];
  if (outcomes && Object.hasOwn(outcomes, status)) return outcomes[status];
  if (stage === 'knowledge.retrieval' || stage === 'knowledge.validation') return knowledgeFailures.get(status);
}

function diagnosticFields(stage, status, detail) {
  const fields = [];
  for (const [key, value] of [['duration_ms', detail.ms], ['attempt', detail.attempt], ['attempts', detail.attempts],
    ['request_attempt', detail.requestAttempt], ['count', detail.count], ['evidence_count', detail.evidenceCount]]) {
    if (Number.isSafeInteger(value) && value >= 0) fields.push(`${key}=${value}`);
  }
  if (Number.isInteger(detail.http) && detail.http >= 100 && detail.http <= 599) fields.push(`http=${detail.http}`);
  if (modelPurposeStage(detail.purpose)) fields.push(`purpose=${detail.purpose}`);
  if (detail.protocol === 'chat' || detail.protocol === 'responses') fields.push(`protocol=${detail.protocol}`);
  if (detail.protocolFallback === true) fields.push('protocol_fallback=true');
  if (reviewFields.has(detail.field)) fields.push(`field=${detail.field}`);
  if (stage === 'audit' && status === 'failed' && detail.field === 'response' && detail.reason === 'review_length_limit') {
    const { length, limit } = detail;
    if (Number.isSafeInteger(length) && Number.isSafeInteger(limit) && length > limit && limit > 0) {
      fields.push(`length=${length}`, `limit=${limit}`);
    }
  }
  if (stage === 'audit' && coverageReasons.has(detail.reason)) {
    if (Number.isSafeInteger(detail.requirementIndex) && detail.requirementIndex > 0) {
      fields.push(`requirement_index=${detail.requirementIndex}`);
    }
    fields.push(`reason=${detail.reason}`);
  }
  if (stage === 'mcp.attempt') fields.push('tool=external');
  if (stage.startsWith('tool.')) {
    const { tool } = detail;
    const label = localDisplayHint(tool) || tool === 'consult_knowledge' ? tool
      : detail.externalTool === true || (typeof tool === 'string' && externalNamePattern.test(tool)) ? 'external' : 'unknown';
    fields.push(`tool=${label}`);
  }
  const { code } = detail;
  if (stage === 'tool.result' && typeof code === 'string' && Object.hasOwn(toolDenials, code)) fields.push(`reason=${code}`);
  else {
    const reason = stage === 'tool.result' && ['failed', 'rejected'].includes(status) ? toolFailureReason({ code }) : detail.reason;
    if (reasons.has(reason) || ['no_data', 'invalid_arguments', 'unavailable'].includes(reason)) fields.push(`reason=${reason}`);
  }
  return fields;
}

export function traceTerminal(traceId, stage, status, detail) {
  if (!localTerminalEnabled || typeof traceId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(traceId)) return;
  // Durable jobs and HTTP already have their own lifecycle log lines.
  if (stage === 'request' && detail.requestAttempt !== undefined && status !== 'failed') return;
  const outcome = stage === 'audit' && status === 'failed' && reviewFields.has(detail.field)
    ? description(stage, 'invalid_verdict') : description(stage, status);
  if (!outcome) return;
  const [level, label] = outcome.split(' ');
  const fields = diagnosticFields(stage, status, detail);
  shellLog(level, stages.get(stage)[0], [label, `stage=${stage}`, `status=${status}`, `trace_id=${traceId}`, ...fields].join(' '));
}
