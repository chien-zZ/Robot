import { requestJson } from './http.js';

const REQUIRED_DEFAULT_INT_FIELDS = [
  'connectMs', 'executionMs', 'resultBytes', 'healthDailyLimit',
];
const NULLABLE_DEFAULT_INT_FIELDS = [
  'callsPerTurn', 'consecutiveFailures', 'dailyLimit', 'monthlyLimit', 'healthIntervalSeconds',
];
const LIMIT_BOUND_FIELDS = [
  'connectMs', 'executionMs', 'resultBytes', 'callsPerTurn', 'consecutiveFailures',
  'dailyLimit', 'monthlyLimit', 'healthIntervalSeconds', 'healthDailyLimit',
];

function parseServerDefaults(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw Error('MCP 默认配置缺失或格式异常，请稍后重试。');
  }
  const result = {};
  for (const field of REQUIRED_DEFAULT_INT_FIELDS) {
    const val = raw[field];
    if (!Number.isInteger(val) || val < 1) {
      throw Error('MCP 默认配置返回格式异常，请稍后重试。');
    }
    result[field] = val;
  }
  for (const field of NULLABLE_DEFAULT_INT_FIELDS) {
    const val = raw[field];
    if (val !== null && (!Number.isInteger(val) || val < 1)) {
      throw Error('MCP 默认配置返回格式异常，请稍后重试。');
    }
    result[field] = val;
  }
  return result;
}

function parseLimitBounds(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw Error('MCP 限额边界缺失或格式异常，请稍后重试。');
  }
  const bounds = {};
  for (const field of LIMIT_BOUND_FIELDS) {
    const range = raw[field];
    if (!Array.isArray(range) || range.length !== 2
      || !Number.isInteger(range[0]) || !Number.isInteger(range[1])
      || range[0] < 1 || range[0] > range[1]) {
      throw Error('MCP 限额边界返回格式异常，请稍后重试。');
    }
    bounds[field] = [range[0], range[1]];
  }
  return bounds;
}

export const AUTH_MODES = [
  ['none', '匿名（无认证）'],
  ['bearer', 'Bearer 令牌'],
  ['header', '自定义请求头'],
  ['query', '查询参数'],
];

export const HEALTH_PRESETS = [
  ['manual', '手动检查（默认）'],
  ['900', '每 15 分钟'],
  ['1800', '每 30 分钟'],
  ['3600', '每小时'],
  ['21600', '每 6 小时'],
  ['43200', '每 12 小时'],
  ['86400', '每 24 小时'],
  ['custom', '自定义间隔（秒）'],
];

const PRESET_SECONDS = new Set([900, 1800, 3600, 21600, 43200, 86400]);

const HEALTH_STATUS_META = {
  ok: { label: '连接正常', tone: 'success' },
  unchecked: { label: '未检查', tone: 'neutral' },
  timeout: { label: '连接超时', tone: 'danger' },
  rate_limited: { label: '触发限流', tone: 'warn' },
  auth: { label: '认证失败', tone: 'danger' },
  unavailable: { label: '服务不可用', tone: 'danger' },
  upstream: { label: '上游异常', tone: 'danger' },
  malformed: { label: '响应格式异常', tone: 'danger' },
  oversized: { label: '响应超限', tone: 'warn' },
  cooldown: { label: '冷却中', tone: 'warn' },
  revoked: { label: '配置已变更', tone: 'warn' },
  cancelled: { label: '已取消', tone: 'neutral' },
};

const TOOL_STATE_META = {
  approved: { label: '已批准', tone: 'success' },
  off: { label: '未启用', tone: 'neutral' },
  held: { label: '待重新确认', tone: 'warn' },
  missing: { label: '已消失（不可用）', tone: 'danger' },
};

const READONLY_META = {
  declared: { label: '声明只读', tone: 'success' },
  attestation_required: { label: '需确认只读', tone: 'warn' },
  blocked: { label: '不可批准（非只读）', tone: 'danger' },
};

const METRIC_KIND_LABELS = {
  tool: '网页对话调用',
  manual: '手动健康检查',
  scheduled: '定时健康检查',
};

const METRIC_OUTCOME_LABELS = {
  ok: '成功',
  pending: '进行中',
  invalid_args: '参数无效',
  no_data: '无结果',
  timeout: '超时',
  rate_limited: '限流',
  auth: '认证失败',
  malformed: '格式异常',
  oversized: '结果超限',
  tool_error: '工具报错',
  upstream: '上游异常',
  unavailable: '不可用',
  cooldown: '冷却拦截',
  quota: '额度超限',
  duplicate: '重复拦截',
  revoked: '已撤销',
  cancelled: '已取消',
};

const DATE_FMT = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

function postJson(path, body, signal) {
  return requestJson(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
}

export function formatMcpTime(iso, emptyText = '暂无记录') {
  if (!iso) return emptyText;
  const date = new Date(iso);
  if (Number.isNaN(date.valueOf())) return String(iso);
  return DATE_FMT.format(date);
}

export function healthMeta(health) {
  const status = health?.status || 'unchecked';
  const cooldownMs = health?.cooldownUntil ? Date.parse(health.cooldownUntil) : NaN;
  if (Number.isFinite(cooldownMs) && cooldownMs > Date.now()) {
    const base = HEALTH_STATUS_META[status]?.label;
    return {
      label: base && status !== 'ok' ? `${base} · 冷却中` : '冷却中',
      tone: 'warn',
      inCooldown: true,
    };
  }
  const meta = Object.hasOwn(HEALTH_STATUS_META, status)
    ? HEALTH_STATUS_META[status]
    : { label: status, tone: 'neutral' };
  return { ...meta, inCooldown: false };
}

export function toolStateMeta(state) {
  return Object.hasOwn(TOOL_STATE_META, state)
    ? TOOL_STATE_META[state]
    : { label: state || '未知', tone: 'neutral' };
}

export function readOnlyMeta(kind) {
  return Object.hasOwn(READONLY_META, kind)
    ? READONLY_META[kind]
    : { label: kind || '未知', tone: 'neutral' };
}

export function metricKindLabel(kind) {
  return Object.hasOwn(METRIC_KIND_LABELS, kind) ? METRIC_KIND_LABELS[kind] : (kind || '其他');
}

export function metricOutcomeLabel(outcome) {
  return Object.hasOwn(METRIC_OUTCOME_LABELS, outcome) ? METRIC_OUTCOME_LABELS[outcome] : (outcome || '未知');
}

export function formatAuthSummary(auth) {
  const mode = auth?.mode || 'none';
  if (mode === 'none') return '匿名（无认证）';
  const state = auth?.configured ? '已加密配置凭据' : '未配置凭据';
  if (mode === 'bearer') return `Bearer 令牌（${state}）`;
  if (mode === 'header') return `请求头 ${auth?.name || '—'}（${state}）`;
  if (mode === 'query') return `查询参数 ${auth?.name || '—'}（${state}）`;
  return `${mode}（${state}）`;
}

export function healthPresetFor(seconds) {
  if (seconds == null) return 'manual';
  return PRESET_SECONDS.has(seconds) ? String(seconds) : 'custom';
}

export function formatHealthSchedule(limits) {
  const sec = limits?.healthIntervalSeconds;
  const cap = Number.isInteger(limits?.healthDailyLimit) ? `${limits.healthDailyLimit} 次` : '—';
  if (sec == null) return `手动检查（每日检查上限 ${cap}）`;
  const preset = HEALTH_PRESETS.find(([value]) => value === String(sec));
  const freq = preset ? preset[1] : `每 ${sec} 秒`;
  return `${freq}（每日上限 ${cap}）`;
}

function unwrapPolicyState(source) {
  if (!source || typeof source !== 'object') return { status: 'error', policy: null };
  if (typeof source.status === 'string') return source;
  return { status: 'ready', policy: source };
}

export function resolveMcpOverrideInfo(field, overrideValue, globalPolicySource = null) {
  const { status, policy: globalPolicy } = unwrapPolicyState(globalPolicySource);
  const isCalls = field === 'callsPerTurn';
  const unit = isCalls ? '次/轮' : '次';
  const rawGlobal = isCalls ? globalPolicy?.toolDispatchesPerTool : globalPolicy?.consecutiveFailures;
  const globalPerTool = status === 'ready' && Number.isInteger(rawGlobal) ? rawGlobal : null;
  const globalTotal = status === 'ready' && isCalls && Number.isInteger(globalPolicy?.toolDispatches)
    ? globalPolicy.toolDispatches
    : null;
  const effectiveGlobal = globalPerTool === null
    ? null
    : (globalTotal !== null ? Math.min(globalPerTool, globalTotal) : globalPerTool);
  const totalClamped = Boolean(isCalls && globalPerTool !== null && globalTotal !== null && globalPerTool > globalTotal);

  if (overrideValue === null) {
    let summary;
    if (effectiveGlobal !== null) {
      summary = totalClamped
        ? `继承全局（当前生效 ${effectiveGlobal} ${unit}，受每轮总量 ${globalTotal} 次约束）`
        : `继承全局（当前生效 ${effectiveGlobal} ${unit}）`;
    } else if (status === 'loading') {
      summary = '继承全局（正在加载全局上限…）';
    } else if (status === 'forbidden') {
      summary = '继承全局策略（无权读取全局上限）';
    } else {
      summary = '继承全局策略（全局上限未加载）';
    }
    return { inherited: true, effective: effectiveGlobal, globalCap: effectiveGlobal, clamped: false, summary };
  }
  if (!Number.isInteger(overrideValue)) {
    return { inherited: false, effective: null, globalCap: effectiveGlobal, clamped: false, summary: '—' };
  }
  if (effectiveGlobal === null) {
    const note = status === 'loading'
      ? '正在加载全局上限…'
      : (status === 'forbidden' ? '无权核对全局上限' : '全局上限未加载，以较小值为准');
    return {
      inherited: false,
      effective: null,
      globalCap: null,
      clamped: false,
      summary: `单独限制 ${overrideValue} ${unit}（${note}）`,
    };
  }
  const effective = Math.min(overrideValue, effectiveGlobal);
  const clamped = overrideValue > effectiveGlobal;
  const summary = clamped
    ? `已设 ${overrideValue} 次，实际生效 ${effective} ${unit}（受全局上限约束，不可扩大）`
    : `单独收紧为 ${effective} ${unit}（全局 ${effectiveGlobal} 次）`;
  return { inherited: false, effective, globalCap: effectiveGlobal, clamped, summary };
}

export function formatCoreLimitsSummary(limits) {
  if (!limits || typeof limits !== 'object') return '限额配置缺失';
  const connect = Number.isInteger(limits.connectMs) ? `${limits.connectMs} ms` : '—';
  const exec = Number.isInteger(limits.executionMs) ? `${limits.executionMs} ms` : '—';
  const kib = Number.isInteger(limits.resultBytes)
    ? `${Math.round((limits.resultBytes / 1024) * 10) / 10} KiB`
    : '—';
  const daily = limits.dailyLimit === null ? '不限'
    : (Number.isInteger(limits.dailyLimit) ? `${limits.dailyLimit} 次/日` : '—');
  const monthly = limits.monthlyLimit === null ? '不限'
    : (Number.isInteger(limits.monthlyLimit) ? `${limits.monthlyLimit} 次/月` : '—');
  return [
    `建连 ${connect}`,
    `执行 ${exec}`,
    `单次结果 ${kib}`,
    `日额 ${daily}`,
    `月额 ${monthly}`,
  ].join(' · ');
}

export function formatLimitsSummary(limits, globalPolicy = null) {
  if (!limits || typeof limits !== 'object') return '限额配置缺失';
  const calls = resolveMcpOverrideInfo('callsPerTurn', limits.callsPerTurn, globalPolicy);
  const fails = resolveMcpOverrideInfo('consecutiveFailures', limits.consecutiveFailures, globalPolicy);
  return [
    formatCoreLimitsSummary(limits),
    `单工具派发 ${calls.summary}`,
    `连续故障 ${fails.summary}`,
  ].join(' · ');
}

function parseOAuthHourOptions(rawOptions, rawDefault) {
  if (!Array.isArray(rawOptions) || !rawOptions.length) {
    throw Error('MCP OAuth 有效期选项缺失或格式异常，请稍后重试。');
  }
  const seen = new Set();
  const options = [];
  for (const item of rawOptions) {
    if (!item || typeof item !== 'object') {
      throw Error('MCP OAuth 有效期选项缺失或格式异常，请稍后重试。');
    }
    const hours = item.hours;
    const label = typeof item.label === 'string' ? item.label.trim() : '';
    if (!Number.isInteger(hours) || hours < 1 || !label || seen.has(hours)) {
      throw Error('MCP OAuth 有效期选项缺失或格式异常，请稍后重试。');
    }
    seen.add(hours);
    options.push({ hours, label });
  }
  if (!Number.isInteger(rawDefault) || !seen.has(rawDefault)) {
    throw Error('MCP OAuth 默认有效期缺失或格式异常，请稍后重试。');
  }
  return { oauthHourOptions: options, defaultOAuthHours: rawDefault };
}

export function formatOAuthHours(hours, oauthHourOptions = []) {
  const match = Array.isArray(oauthHourOptions)
    ? oauthHourOptions.find(opt => opt.hours === hours)
    : null;
  if (match?.label) return match.label;
  return Number.isInteger(hours) ? `${hours} 小时` : '—';
}

export async function listMcpServers(signal) {
  const data = await requestJson('/api/mcp', { signal });
  if (!Array.isArray(data?.servers)) {
    throw Error('MCP 服务列表返回格式异常，请稍后重试。');
  }
  return {
    servers: data.servers,
    defaults: parseServerDefaults(data.defaults),
    limitBounds: parseLimitBounds(data.limitBounds),
    ...parseOAuthHourOptions(data.oauthHourOptions, data.defaultOAuthHours),
  };
}

export async function getGlobalAgentPolicy(signal) {
  const data = await requestJson('/api/model', { signal });
  const policy = data?.agentPolicy;
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
    throw Object.assign(Error('全局智能体策略返回格式异常，请稍后重试。'), { kind: 'invalid_response' });
  }
  const validPerTool = Number.isInteger(policy.toolDispatchesPerTool) && policy.toolDispatchesPerTool >= 1;
  const validFails = Number.isInteger(policy.consecutiveFailures) && policy.consecutiveFailures >= 1;
  const validTotal = policy.toolDispatches === undefined
    || (Number.isInteger(policy.toolDispatches) && policy.toolDispatches >= 1);
  if (!validPerTool || !validFails || !validTotal) {
    throw Object.assign(Error('全局智能体策略字段格式异常，请稍后重试。'), { kind: 'invalid_response' });
  }
  return policy;
}

export async function getMcpServer(id, signal) {
  const data = await requestJson(`/api/mcp/${encodeURIComponent(id)}`, { signal });
  if (!data?.server) throw Error('MCP 服务详情返回格式异常，请稍后重试。');
  return data.server;
}

export async function getMcpTools(id, signal) {
  const data = await requestJson(`/api/mcp/${encodeURIComponent(id)}/tools`, { signal });
  if (!Array.isArray(data?.tools)) throw Error('MCP 工具目录返回格式异常，请稍后重试。');
  return { revision: data.revision, tools: data.tools };
}

export async function getMcpMetrics(id, signal) {
  const data = await requestJson(`/api/mcp/${encodeURIComponent(id)}/metrics`, { signal });
  if (!Array.isArray(data?.records)) throw Error('MCP 统计数据返回格式异常，请稍后重试。');
  return data.records;
}

export const MAX_RESPONSIBILITY_CHARS = 500;

export function countResponsibilityChars(value) {
  return [...String(value ?? '')].length;
}

export function testMcpServer(payload, signal) {
  return postJson('/api/mcp/test', payload, signal);
}

export async function generateMcpResponsibility(payload, signal) {
  const data = await postJson('/api/mcp/responsibility/generate', payload, signal);
  if (typeof data?.responsibility !== 'string' || !data.responsibility.trim()) {
    throw Object.assign(Error('生成主要职责返回格式异常，请稍后重试。'), { kind: 'invalid_response' });
  }
  return data.responsibility;
}

export async function saveMcpServer(payload, signal) {
  const data = await postJson('/api/mcp/save', payload, signal);
  if (!data?.server) throw Error('保存 MCP 服务返回格式异常，请稍后重试。');
  return data.server;
}

export function saveMcpTools(id, revision, selections, signal) {
  return postJson(`/api/mcp/${encodeURIComponent(id)}/tools/save`, { revision, selections }, signal);
}

export function refreshMcpTools(id, revision, signal) {
  return postJson(`/api/mcp/${encodeURIComponent(id)}/refresh`, { revision }, signal);
}

export function checkMcpHealth(id, revision, signal) {
  return postJson(`/api/mcp/${encodeURIComponent(id)}/health`, { revision }, signal);
}

export async function setMcpStatus(id, revision, enabled, signal) {
  const data = await postJson(`/api/mcp/${encodeURIComponent(id)}/status`, { revision, enabled }, signal);
  if (!data?.server) throw Error('更新 MCP 服务状态返回格式异常，请稍后重试。');
  return data.server;
}

export function deleteMcpServer(id, revision, signal) {
  return postJson(`/api/mcp/${encodeURIComponent(id)}/delete`, { revision }, signal);
}
