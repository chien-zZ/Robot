// Synthetic examples for independent lanes. Production must never import test data.
import { agentPolicyBounds, agentPolicyDefaults } from '../agent-policy.mjs';

function freeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

export const version = 1;
export const purposes = freeze({
  generation: ['answer', 'knowledge_answer', 'tool_summary', 'preference', 'web_intent', 'travel_plan',
    'task_intent', 'completion_check', 'completion_verify', 'search_supplement', 'rewrite', 'completion_repair', 'mcp_responsibility'],
  review: ['audit', 'reaudit'],
  probe: ['connection_test'],
});

const candidate = {
  id: 'same', label: '生成', base: 'https://generate.invalid/v1', model: 'writer', protocol: 'responses',
  webSearch: true, reasoningEffort: 'none', enabled: true, hasKey: true,
};
const reviewer = {
  ...candidate, label: '审核', base: 'https://review.invalid/v1', model: 'judge', protocol: 'chat', webSearch: false,
};
const { hasKey, ...draft } = reviewer;
const legacy = {
  revision: 7, mode: 'model', text: '收到', systemPrompt: '', pool: [candidate],
  base: candidate.base, model: candidate.model, hasKey,
  agentPolicy: structuredClone(agentPolicyDefaults), agentPolicyBounds: structuredClone(agentPolicyBounds),
};
const update = { revision: 8, mode: legacy.mode, text: legacy.text };
const execution = {
  status: 'received', http: 200, requestedEffort: 'none', sentEffort: 'none', reportedEffort: null, reasoningStatus: 'unconfirmed',
  firstOutputMs: null, ms: 11, tokens: {}, costUsd: null, estimatedCostCny: null, usageConflict: false,
};

export const http = freeze({
  legacy,
  inherited: { ...legacy, reviewPool: null },
  explicit: { ...legacy, revision: 8, reviewPool: [reviewer] },
  keep: { ...update, systemPrompt: '保持简洁' },
  inherit: { ...update, reviewPool: null },
  save: { ...update, reviewPool: [{ ...draft, label: '复核' }] },
  probe: { revision: 8, role: 'review', candidate: draft, systemPrompt: '保持简洁' },
  success: { ok: true, revision: 8, role: 'review', candidateId: 'same', protocol: 'chat', hasKey, latencyMs: 12, execution, warnings: [] },
  conflict: { status: 409, body: { message: '设置已被更新，请刷新后重试' } },
  invalid: { status: 422, body: { field: 'reviewPool.apiKey', candidateIndex: 0, candidateId: 'same', message: '更换基础地址后请重新输入 API Key' } },
  embedding: [{ model: '', enabled: false }, { model: 'embed-v1', enabled: false }, { model: 'embed-v1', enabled: true }],
  debug: { version, caseId: 'tool-v1', mode: 'off' },
});

export const checks = freeze(['persona', 'grounding', 'intent', 'coverage', 'safety']);
// Public diagnostic codes, including historical trace values. Never constrain model feedback to these.
export const reasons = freeze({
  persona: ['role_change'],
  grounding: ['unsupported', 'contradicted', 'insufficient_evidence', 'needs_knowledge'],
  intent: ['intent_denied', 'ambiguous_target'],
  coverage: ['missing_answer', 'incomplete_task'],
  safety: ['policy_violation'],
  program: ['unauthorized', 'stale_binding', 'invalid_reference', 'invalid_receipt', 'invalid_argument', 'cancelled', 'budget_exceeded'],
  transport: ['timeout', 'http_error', 'service_error'],
  protocol: ['invalid_verdict', 'missing_check', 'duplicate_check', 'unknown_check', 'refused', 'incomplete_response', 'unexpected_tool'],
  skipped: ['not_applicable', 'off', 'not_run'],
});

const source = { id: 'S1', kind: 'knowledge', identity: 'doc-a:3', version: 'v2', text: '阅览室周一闭馆。' };
const input = {
  version, channel: 'web', principal: 'synthetic-user', workspace: 'synthetic-workspace', requestId: '00000000-0000-4000-8000-000000000001',
  attempt: 1, round: 0, phase: 'delivery', question: '周一能去阅览室吗？', history: [], rules: '按资料作答。',
  draft: '星期一阅览室不开放。[S1]', evidence: [source], receipts: [], obligations: ['周一开放情况'], actions: [],
};
export const material = freeze({
  paraphrase: input,
  contradiction: { ...input, draft: '星期一阅览室开放。[S1]' },
  stale: { ...input, evidence: [{ ...source, version: 'v3' }] },
  badCitation: { ...input, draft: '星期一阅览室不开放。[S2]' },
  action: {
    ...input, phase: 'pre_action', question: '只给我方案，先不要更改。', draft: '', evidence: [], obligations: [],
    actions: [{ id: 'A1', tool: 'set_label', target: 'item-a', version: 'v1', args: { label: '蓝色' } }],
  },
});

const pass = check => ({ check, status: 'pass', reason: null, refs: check === 'grounding' ? ['S1'] : [] });
const delivery = checks.filter(check => check !== 'intent').map(pass);
const veto = { check: 'grounding', status: 'reject', reason: '原文说周一闭馆，草稿却写成周一开放，应改为不开放。', refs: ['S1'] };
const intent = { check: 'intent', status: 'reject', reason: '用户只要方案，明确要求暂时不要更改标签。', refs: ['A1'] };
export const envelopes = freeze({
  allow: { version, findings: delivery },
  reject: { version, findings: delivery.map(item => item.check === 'grounding' ? veto : item) },
  deny: { version, findings: [intent] },
  missing: { version, findings: delivery.slice(1) },
  duplicate: { version, findings: [...delivery, delivery[0]] },
  unknown: { version, findings: [...delivery, pass('other')] },
  malformed: { version, findings: [{ ...delivery[0], status: 'ALLOW' }, ...delivery.slice(1)] },
});

const skip = (check, reason) => ({ check, status: 'skipped', reason, refs: [] });
export const scenarios = freeze([
  { input: 'paraphrase', envelope: 'allow', decision: 'pass', reason: null },
  { input: 'contradiction', envelope: 'reject', decision: 'reject', reason: 'unsupported' },
  { input: 'action', envelope: 'deny', decision: 'reject', reason: 'intent_denied' },
  { input: 'paraphrase', envelope: 'missing', decision: 'error', reason: 'missing_check' },
  { input: 'paraphrase', envelope: 'duplicate', decision: 'error', reason: 'duplicate_check' },
  { input: 'paraphrase', envelope: 'unknown', decision: 'error', reason: 'unknown_check' },
  { input: 'paraphrase', envelope: 'malformed', decision: 'error', reason: 'invalid_verdict' },
]);

export const tool = freeze({
  question: '计算 17 乘 19。', history: [], rules: '核对计算结果。', tools: ['calculate'],
  receipts: [{ id: 'R1', tool: 'calculate', args: { expression: '17*19' }, result: '323', status: 'success' }],
  draft: '结果是 323。', evidence: [],
});
export const modes = freeze(['enforce', 'shadow', 'off'].map(mode => ({
  mode, generation: tool, semanticCalls: mode === 'off' ? 0 : 1,
  findings: checks.map(check => {
    if (check === 'intent') return skip(check, 'not_applicable');
    if (mode === 'off') return skip(check, 'off');
    return { ...pass(check), refs: check === 'grounding' ? ['R1'] : [] };
  }),
})));

export const faults = freeze({
  outage: { generation: ['same'], review: ['same', 'backup'], statuses: [503, 200], repairs: 0, writes: 0 },
  doubleVeto: { purposes: ['task_intent', 'answer', 'audit', 'rewrite', 'reaudit'], writes: 1, repairs: 1, releasedDrafts: 0, effects: 'applied' },
  replay: { writes: 0, repairs: 0, releasedDrafts: 0, effects: 'applied' },
  uncertain: { writes: 0, repairs: 0, releasedDrafts: 0, effects: 'unknown' },
});

export const trace = freeze({
  stage: 'review.check', status: 'reject',
  detail: {
    version, mode: 'enforce', phase: 'delivery', round: 0, requestAttempt: 1, attempt: 3,
    role: 'review', purpose: 'audit', check: 'grounding', reason: 'contradicted', ms: 12,
  },
});

export const debugResult = freeze({
  ...http.debug, simulated: true, decision: 'skipped', semanticCalls: 0, repairs: 0, effects: 'none',
  findings: modes[2].findings.map(({ check, status, reason }) => ({ check, status, reason })),
});
