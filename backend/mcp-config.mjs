import { validEndpoint } from './mcp-endpoint.mjs';
import { isDeepStrictEqual } from 'node:util';
import { problem } from './http-errors.mjs';
import { agentPolicyBounds } from './agent-policy.mjs';
import { policyHours } from './session-policy.mjs';

export const defaultOAuthHours = 720;

export const mcpDefaults = Object.freeze({
  connectMs: 10000, executionMs: 30000, callsPerTurn: null, consecutiveFailures: null, resultBytes: 32768,
  dailyLimit: null, monthlyLimit: null, healthIntervalSeconds: null, healthDailyLimit: 24,
});

export const mcpLimitBounds = Object.freeze({
  connectMs: [100, 30000], executionMs: [100, 120000], resultBytes: [1024, 32768],
  callsPerTurn: agentPolicyBounds.toolDispatchesPerTool, consecutiveFailures: agentPolicyBounds.consecutiveFailures,
  dailyLimit: [1, 2147483647], monthlyLimit: [1, 2147483647], healthIntervalSeconds: [900, 604800], healthDailyLimit: [1, 96],
});

export function storedMcpLimits(row) {
  return {
    connectMs: row.connect_ms, executionMs: row.execution_ms, resultBytes: row.result_bytes, callsPerTurn: row.calls_per_turn,
    consecutiveFailures: row.consecutive_failures, dailyLimit: row.daily_limit, monthlyLimit: row.monthly_limit,
    healthIntervalSeconds: row.health_interval_seconds, healthDailyLimit: row.health_daily_limit,
  };
}
const token = /^[a-z][a-z0-9_-]{0,63}$/iu;
const sensitive = /api.?key|access.?key|authorization|cookie|token|secret|password|credential|(?:^|[-_])(?:key|sig|signature)(?:$|[-_])/iu;
const control = /[\p{Cc}\p{Cf}]/u;
const customHeader = /^x-(?!forwarded(?:-|$)|real-ip$|http-method|method-|override-|original-|rewrite-|host$|proxy-|mcp-|envoy-)/iu;

export function mcpInvalid(field) {
  return problem(422, 'MCP 配置字段无效。', { field });
}

function extraSettings(raw = {}, field, headers = false) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw mcpInvalid(field);
  const entries = Object.entries(raw).map(([name, value]) => [headers ? name.toLowerCase() : name, value]);
  if (entries.length > 12 || new Set(entries.map(([name]) => name)).size !== entries.length
    || entries.some(([name, value]) => !token.test(name) || sensitive.test(name) || typeof value !== 'string'
      || value.length > 256 || control.test(value)
      || (headers && (!(customHeader.test(name) || name === 'accept-language') || !/^[\x20-\x7E]*$/u.test(value))))) {
    throw mcpInvalid(field);
  }
  return Object.fromEntries(entries.sort(([left], [right]) => left.localeCompare(right)));
}

function authSettings(raw, params) {
  const mode = raw?.mode ?? 'none';
  if (!['none', 'bearer', 'header', 'query'].includes(mode)) throw mcpInvalid('auth');
  let name = null;
  if (mode === 'header' || mode === 'query') {
    name = raw.name;
    if (typeof name !== 'string' || !token.test(name) || (mode === 'header' && !customHeader.test(name) && !/^api-key$/iu.test(name))
      || (mode === 'query' && Object.keys(params).some(key => key.toLowerCase() === name.toLowerCase()))) throw mcpInvalid('auth');
    if (mode === 'header') name = name.toLowerCase();
  }
  const value = raw?.secret;
  if (value !== undefined && (mode === 'none' || typeof value !== 'string' || !/^[\x21-\x7E]{1,4096}$/u.test(value))) {
    throw mcpInvalid('auth.secret');
  }
  return { mode, name, value };
}

export const validResponsibility = value => typeof value === 'string' && value.isWellFormed() && !value.includes('\0') && [...value].length <= 500;

export function mcpConfig(data, previous) {
  const { endpoint, name, notes = '', responsibility = previous?.responsibility ?? '' } = data;
  if (!validResponsibility(responsibility)) throw mcpInvalid('responsibility');
  if (!validEndpoint(endpoint)) throw mcpInvalid('endpoint');
  const url = new URL(endpoint);
  const oauth = oauthConfig(data.oauth === undefined ? previous?.oauth : data.oauth);
  const oauthHours = policyHours(data.oauthHours === undefined ? previous?.oauth_hours ?? defaultOAuthHours : data.oauthHours, 'oauthHours');
  if (typeof name !== 'string' || !name.trim() || name.length > 100 || control.test(name)) throw mcpInvalid('name');
  if (typeof notes !== 'string' || notes.length > 2000) throw mcpInvalid('notes');
  const queryParams = extraSettings(data.queryParams, 'queryParams');
  const extraHeaders = extraSettings(data.extraHeaders, 'extraHeaders', true);
  const auth = authSettings(data.auth, queryParams);
  if (auth.mode === 'header' && Object.hasOwn(extraHeaders, auth.name)) throw mcpInvalid('extraHeaders');
  const values = data.limits ?? {};
  if (typeof values !== 'object' || Array.isArray(values)) throw mcpInvalid('limits');
  const settings = { ...(previous ? storedMcpLimits(previous) : mcpDefaults), ...values };
  for (const [field, value] of Object.entries(settings)) {
    if (!Object.hasOwn(mcpLimitBounds, field)) throw mcpInvalid('limits');
    const [min, max] = mcpLimitBounds[field];
    if (value === null && mcpDefaults[field] === null) continue;
    if (!Number.isInteger(value) || value < min || value > max) throw mcpInvalid(field);
  }
  const targetChanged = !previous || url.href !== previous.endpoint || auth.mode !== previous.auth_mode || auth.name !== previous.auth_name
    || JSON.stringify(queryParams) !== JSON.stringify(extraSettings(previous.query_params, 'queryParams'))
    || JSON.stringify(extraHeaders) !== JSON.stringify(extraSettings(previous.extra_headers, 'extraHeaders', true));
  if (auth.mode !== 'none' && auth.value === undefined && (targetChanged || !previous.secret)) throw mcpInvalid('auth.secret');
  return { endpoint: url.href, name: name.trim(), notes, responsibility, auth, queryParams, extraHeaders, limits: settings,
    oauth, oauthHours, hardChange: targetChanged || auth.value !== undefined || !isDeepStrictEqual(oauth, previous?.oauth ?? null) };
}

function oauthConfig(input) {
  if (input == null) return null;
  const { authorizationEndpoint, tokenEndpoint, clientId, redirectUri, scope = '' } = input;
  if (![authorizationEndpoint, tokenEndpoint].every(validEndpoint) ||
      typeof clientId !== 'string' || !clientId.trim() || clientId.length > 512 || control.test(clientId) ||
      typeof scope !== 'string' || scope.length > 1024 || control.test(scope) ||
      typeof redirectUri !== 'string' || !URL.canParse(redirectUri)) throw mcpInvalid('oauth');
  const redirect = new URL(redirectUri);
  if (redirect.username || redirect.password || redirectUri !== redirect.origin + '/api/me/mcp/oauth/callback' ||
      !(redirect.protocol === 'https:' || redirect.protocol === 'http:' && redirect.hostname === '127.0.0.1' && redirect.port)) {
    throw mcpInvalid('oauth.redirectUri');
  }
  return { authorizationEndpoint, tokenEndpoint, clientId, redirectUri, scope };
}
