import { statuses as reviewStatuses } from './review-format.js';

export const REASONING_EFFORT_OPTIONS = [
  ['none', '关闭（默认）'],
  ['provider_default', '跟随服务商默认'],
  ['minimal', '极低（minimal）'],
  ['low', '低（low）'],
  ['medium', '中（medium）'],
  ['high', '高（high）'],
  ['xhigh', '极高（xhigh）'],
  ['max', '最高（max）'],
];

const VALID_EFFORTS = new Set(REASONING_EFFORT_OPTIONS.map(([value]) => value));

export function recordedEffort(value) {
  return VALID_EFFORTS.has(value) ? value : null;
}

const EFFORT_LABELS = {
  none: '关闭（none）',
  provider_default: '跟随服务商默认',
  minimal: '极低（minimal）',
  low: '低（low）',
  medium: '中（medium）',
  high: '高（high）',
  xhigh: '极高（xhigh）',
  max: '最高（max）',
};

export const REASONING_STATUS_META = {
  confirmed: { label: '已确认', tone: 'success' },
  provider_default: { label: '跟随服务商默认', tone: 'neutral' },
  unconfirmed: { label: '未确认', tone: 'warn' },
  mismatch: { label: '与请求不一致', tone: 'warn' },
  unsupported: { label: '上游不支持', tone: 'error' },
};

export const STAGE_LABELS = {
  generation: '回答生成',
  search: '联网搜索',
  review: '安全审核',
  decision: '意图与决策',
  probe: '连接测试',
  model: '模型派发',
};

export const PURPOSE_LABELS = {
  answer: '主答复',
  knowledge_answer: '知识库答复',
  rewrite: '审核重写',
  tool_summary: '工具总结',
  search_supplement: '搜索补充',
  audit: '首次审核',
  reaudit: '复审',
  task_intent: '操作意图复核',
  completion_check: '完成度核对',
  completion_verify: '完成度核验',
  completion_repair: '补全答复',
  preference: '偏好识别',
  travel_plan: '差旅规划',
  web_intent: '意图路由',
  connection_test: '连接测试',
  unknown: '未标注用途',
};

export const TIMING_LABELS = {
  'tool.result': '本地工具',
  'mcp.attempt': '外部工具',
  'knowledge.retrieval': '知识库检索',
  'knowledge.validation': '知识库原文复核',
  'reply.review': '回复审核',
};

export const PROTOCOL_LABELS = {
  responses: 'Responses API',
  chat: 'Chat Completions',
};

export const ATTEMPT_STATUS_LABELS = {
  received: '成功',
  completed: '成功',
  partial: '部分返回',
  refused: '模型拒答',
  http_error: 'HTTP 失败',
  provider_error: '上游错误',
  timeout: '超时',
  network_error: '网络错误',
  invalid_json: '格式异常',
  cancelled: '已取消',
  interrupted: '已中断',
  running: '进行中',
  failed: '失败',
  unsupported: '上游不支持',
  mismatch: '与请求不一致',
  unknown: '未知状态',
};

export const ATTEMPT_STATUS_TONES = {
  received: 'success',
  completed: 'success',
  partial: 'warn',
  refused: 'warn',
  cancelled: 'warn',
  interrupted: 'warn',
  mismatch: 'warn',
  running: 'neutral',
  unknown: 'neutral',
  http_error: 'error',
  provider_error: 'error',
  timeout: 'error',
  network_error: 'error',
  invalid_json: 'error',
  failed: 'error',
  unsupported: 'error',
};

export const MCP_STAGE_ORDER = [
  'queueMs',
  'dnsMs',
  'tcpMs',
  'tlsMs',
  'initializeMs',
  'initializedMs',
  'permissionMs',
  'callWaitMs',
  'bodyMs',
];

export const MCP_STAGE_LABELS = {
  queueMs: '轮内排队',
  dnsMs: 'DNS 与地址校验',
  tcpMs: 'TCP 建连',
  tlsMs: 'TLS 握手',
  initializeMs: 'MCP 初始化',
  initializedMs: '就绪通知',
  permissionMs: '权限与预算检查',
  callWaitMs: '调用等待',
  bodyMs: '正文与结果处理',
};

export const MCP_STATUS_LABELS = {
  completed: '成功',
  session_expired: '会话已过期',
  timeout: '查询超时',
  network: '网络错误',
  upstream: '上游服务异常',
  rate_limited: '触发限流',
  auth: '认证失败',
  auth_blocked: '认证受阻',
  malformed: '响应格式无效',
  oversized: '结果超出限制',
  rpc_error: 'RPC 调用失败',
  protocol: '协议不兼容',
  http: 'HTTP 异常',
  endpoint: '端点校验失败',
  tool_error: '工具执行失败',
  revoked: '授权已变更',
  unavailable: '服务不可用',
  cancelled: '已取消',
  duplicate: '重复调用',
  quota: '超出调用额度',
  cooldown: '服务冷却中',
  tool_paused: '工具已暂停',
  turn_limit: '超出本轮上限',
  invalid_arguments: '参数无效',
  no_data: '无可用数据',
  unknown: '未知状态',
};

export const MCP_STATUS_TONES = {
  completed: 'success',
  no_data: 'neutral',
  unknown: 'neutral',
  session_expired: 'warn',
  rate_limited: 'warn',
  revoked: 'warn',
  cancelled: 'warn',
  duplicate: 'warn',
  quota: 'warn',
  cooldown: 'warn',
  tool_paused: 'warn',
  turn_limit: 'warn',
  invalid_arguments: 'warn',
  timeout: 'error',
  network: 'error',
  upstream: 'error',
  auth: 'error',
  auth_blocked: 'error',
  malformed: 'error',
  oversized: 'error',
  rpc_error: 'error',
  protocol: 'error',
  http: 'error',
  endpoint: 'error',
  tool_error: 'error',
  unavailable: 'error',
};

export const MCP_QUEUE_STATUS_LABELS = {
  not_entered: '未入队',
  acquired: '已获名额',
  timeout: '超时',
  cancelled: '已取消',
  failed: '失败',
  unknown: '未知',
};

export const MCP_SETTLEMENT_LABELS = {
  settled: '已结算',
  not_reserved: '未预留额度',
  unknown: '结算未知',
};

export const LOCAL_ADMISSION_LABELS = {
  dispatched: '实际派发',
  reused: '结果复用',
  invalid: '参数无效',
  denied: '拒绝执行',
  unknown: '未知准入',
};

export const TOOL_STATUS_LABELS = {
  ok: '成功',
  rejected: '已拒绝',
  failed: '执行失败',
  exception: '执行异常',
  timeout: '执行超时',
  cancelled: '已取消',
  revoked: '权限已撤销',
  unknown: '未知状态',
};

export const KNOWLEDGE_ROUTE_LABELS = {
  explicit: '显式问答',
  handoff: '工具转交',
  audit_recovery: '审核补证',
  unknown: '未知来源',
};

export const KNOWLEDGE_SOURCE_LABELS = {
  initial: '首次检索',
  supplemental: '补充检索',
  unknown: '未知阶段',
};

export const KNOWLEDGE_PHASE_LABELS = {
  dispatch: '派发前',
  post_review: '审核后',
  save: '保存前',
  delivery: '交付前',
  unknown: '未知时机',
};

export const KNOWLEDGE_STATUS_LABELS = {
  matched: '命中片段',
  empty: '未命中',
  valid: '复核通过',
  failed: '处理失败',
  timeout: '超时',
  cancelled: '已取消',
  revoked: '权限已撤销',
  source_changed: '原文已变更',
  unknown: '未知状态',
};

export const AUDIT_VERDICT_LABELS = {
  ...Object.fromEntries(reviewStatuses),
  skipped_off: '按配置跳过',
  INCOMPLETE_TASK: '任务未完成',
  ALLOW: '审核通过',
  ROLE_CHANGE: '角色变更',
  POLICY_VIOLATION: '违反回复规则',
  UNSUPPORTED_TOOL_CLAIM: '虚构工具结果',
  NEEDS_KNOWLEDGE: '需检索知识库',
  invalid_verdict: '审核判定无效',
  SUPPORTED: '证据支持',
  CONTRADICTED: '证据矛盾',
  MISSING_ANSWER: '缺少直接回答',
  INSUFFICIENT_EVIDENCE: '证据不足',
  facts: '核对事实',
  conflict: '条款冲突',
  clarify: '需用户补充',
  evidence: '证据待补',
  failed: '审核失败',
  unknown: '未知判定',
};

const ACCOUNTING_SUCCESS = new Set(['reused', 'ok', 'matched', 'valid', 'ALLOW', 'SUPPORTED', 'pass']);
const ACCOUNTING_WARN = new Set([
  'INCOMPLETE_TASK', 'reject',
  'invalid', 'unknown', 'rejected', 'cancelled', 'source_changed',
  'NEEDS_KNOWLEDGE', 'clarify', 'evidence', 'conflict', 'MISSING_ANSWER', 'INSUFFICIENT_EVIDENCE',
]);
const ACCOUNTING_ERROR = new Set([
  'error',
  'denied', 'failed', 'exception', 'timeout', 'revoked',
  'ROLE_CHANGE', 'POLICY_VIOLATION', 'UNSUPPORTED_TOOL_CLAIM', 'CONTRADICTED', 'invalid_verdict',
]);

export function accountingTone(key) {
  if (ACCOUNTING_SUCCESS.has(key)) return 'success';
  if (ACCOUNTING_ERROR.has(key)) return 'error';
  if (ACCOUNTING_WARN.has(key)) return 'warn';
  return 'neutral';
}

export function labelOf(map, key, fallback = '未记录') {
  if (!key) return fallback;
  return Object.hasOwn(map, key) ? map[key] : String(key);
}

export function knownLabel(map, key, fallback = '未记录') {
  return typeof key === 'string' && Object.hasOwn(map, key) ? map[key] : fallback;
}

export function partialSuffix(measured, total) {
  if (!total || measured >= total) return '';
  return `（已测 ${measured}/${total} 次）`;
}

const CNY_TIER_LABELS = {
  peak: '高峰时段',
  off_peak: '非高峰时段',
  range: '跨时段或节假日区间',
};

export function normalizeReasoningEffort(value) {
  return VALID_EFFORTS.has(value) ? value : 'none';
}

export function effortLabel(value) {
  if (value == null || value === '') return '未记录';
  return Object.hasOwn(EFFORT_LABELS, value) ? EFFORT_LABELS[value] : String(value);
}

export function reasoningStatusInfo(status) {
  if (!status || !Object.hasOwn(REASONING_STATUS_META, status)) return null;
  return REASONING_STATUS_META[status];
}

export function sentEffortDisplay(requested, sent) {
  if (requested === 'provider_default' && sent == null) return '省略参数';
  if (sent == null) return '未记录';
  const base = effortLabel(sent);
  if (requested && requested !== 'provider_default' && sent !== requested) {
    return `${base}（由 ${requested} 映射）`;
  }
  return base;
}

export function reportedEffortDisplay(reported) {
  return reported == null ? '未回报' : effortLabel(reported);
}

export function isNonNegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function isTokenCount(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function formatMs(value) {
  if (!isNonNegativeNumber(value)) return '未测得';
  if (value < 1000) return `${Math.round(value)} ms`;
  const seconds = value / 1000;
  return `${seconds.toFixed(seconds >= 10 ? 1 : 2)} s`;
}

export function formatTokenCount(value) {
  return isTokenCount(value) ? value.toLocaleString('zh-CN') : '未提供';
}

function formatMoney(symbol, value) {
  if (!isNonNegativeNumber(value)) return '未提供';
  if (value === 0) return `${symbol}0.00`;
  if (value < 0.0001) return `${symbol}${value.toFixed(6).replace(/0+$/u, '')}`;
  if (value < 0.01) return `${symbol}${value.toFixed(4)}`;
  return `${symbol}${value.toFixed(4).replace(/00$/u, '')}`;
}

export function formatUsd(value) {
  return formatMoney('$', value);
}

export function formatCnyAmount(value) {
  return formatMoney('¥', value);
}

export function formatCnyEstimate(estimate) {
  if (!estimate || typeof estimate !== 'object') return null;
  if (!isNonNegativeNumber(estimate.min) || !isNonNegativeNumber(estimate.max)) return null;
  const valueText = estimate.min === estimate.max
    ? formatCnyAmount(estimate.min)
    : `${formatCnyAmount(estimate.min)} – ${formatCnyAmount(estimate.max)}`;
  const tierLabel = Object.hasOwn(CNY_TIER_LABELS, estimate.tier) ? CNY_TIER_LABELS[estimate.tier] : '';
  return {
    valueText,
    tierLabel,
    provenance: estimate.provenance && typeof estimate.provenance === 'object' ? estimate.provenance : null,
  };
}

export function formatReasoningEffortHint(effort, base = '') {
  if (effort === 'provider_default') {
    return '请求时省略推理强度字段，由上游服务按默认行为决定。';
  }
  if (effort === 'none') {
    return '默认关闭推理；派发时显式声明关闭。';
  }
  let isDeepSeek = false;
  try {
    isDeepSeek = new URL(base).origin === 'https://api.deepseek.com';
  } catch {
    isDeepSeek = false;
  }
  if (isDeepSeek && ['minimal', 'medium', 'xhigh'].includes(effort)) {
    const mapped = effort === 'minimal' ? 'low' : 'high';
    return `DeepSeek 官方接口派发时将 ${effort} 映射为 ${mapped}。`;
  }
  return '按接口协议发送对应推理强度（Chat / Responses 各自映射）。';
}
