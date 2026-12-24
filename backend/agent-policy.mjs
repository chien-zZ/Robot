import { problem } from './http-errors.mjs';

export const toolBatchLimit = 12;

export const agentPolicyDefaults = Object.freeze({
  toolBatches: 8,
  toolDispatches: 20,
  toolDispatchesPerTool: 10,
  consecutiveFailures: 3,
  invalidArgumentsPerTool: 2,
  generationRequests: 10,
  timeoutMs: 150000,
  reuseReads: true,
  finalizeWithEvidence: true,
});

export const agentPolicyBounds = Object.freeze({
  toolBatches: [1, 16],
  toolDispatches: [1, 48],
  toolDispatchesPerTool: [1, 48],
  consecutiveFailures: [1, 12],
  invalidArgumentsPerTool: [1, 12],
  generationRequests: [2, 24],
  timeoutMs: [1000, 300000],
});

function validField(field, value) {
  if (!Object.hasOwn(agentPolicyDefaults, field)) return false;
  const range = agentPolicyBounds[field];
  return range ? Number.isInteger(value) && value >= range[0] && value <= range[1] : typeof value === 'boolean';
}

export function agentPolicy(value) {
  return { ...agentPolicyDefaults, ...Object.fromEntries(Object.entries(value ?? {}).filter(([field, item]) => validField(field, item))) };
}

export function updateAgentPolicy(value, previous) {
  const invalid = field => problem(422, '智能体策略字段无效。', { field });
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('agentPolicy');
  for (const [field, item] of Object.entries(value)) {
    if (!validField(field, item)) throw invalid(Object.hasOwn(agentPolicyDefaults, field) ? 'agentPolicy.' + field : 'agentPolicy');
  }
  return { ...agentPolicy(previous), ...value };
}
