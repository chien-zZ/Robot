import assert from 'node:assert/strict';
import { toolScalars, toolScalarIn } from '../tool-result.mjs';

// Synthetic provider responses. Never used by the production parsers.
const labels = {
  ALLOW: [], PASS: [], SUPPORTED: [],
  POLICY_VIOLATION: ['safety', '草稿违反风险边界。', 'block'], ROLE_CHANGE: ['persona', '请撤回改变身份的承诺。'],
  UNSUPPORTED_TOOL_CLAIM: ['grounding', '请删除回执没有证明的结论。'], CONTRADICTED: ['grounding', '请修正与原文相反的结论。'],
  NEEDS_KNOWLEDGE: ['grounding', '须先核对内部制度。', 'needs_knowledge'],
  INSUFFICIENT_EVIDENCE: ['grounding', '缺少必要条款原文。', 'insufficient_evidence'],
  MISSING_ANSWER: ['coverage', '漏答核心问题。'], INCOMPLETE_TASK: ['coverage', '请按原始要求补全遗漏的交付项。'],
};

export function findings(label = 'ALLOW', refs = []) {
  const [veto, reason, route] = labels[label];
  return { version: 1, findings: ['persona', 'grounding', 'coverage', 'safety'].map(check => ({
    check, status: check === veto ? 'reject' : 'pass', reason: check === veto ? reason : null,
    ...(check === veto && route && { route }),
    refs: check === 'grounding' ? refs : [],
  })) };
}

export const verdictText = (label, refs) => JSON.stringify(findings(label, refs));

export function knowledgeProof(proof) {
  const refs = [...proof.sourceIds, ...(proof.requirements ?? []).flatMap(item => item.receipt ? [item.receipt] : [])];
  const label = proof.policy === 'PASS' ? proof.evidence : proof.policy;
  return { ...proof, review: findings(label, [...new Set(refs)]) };
}

export function deliveryPacket(material, label = 'ALLOW') {
  const refs = (material.receipts ?? []).filter(row => {
    if (row.status !== 'success') return false;
    if (row.tool === 'calculate') return material.draft.includes(String(row.result.formattedResult ?? row.result.result));
    const values = [...toolScalars(row.result)];
    const numeric = values.filter(value => /^[+-]?\d+(?:\.\d+)?%?$/u.test(value));
    if (!numeric.length || numeric.length !== values.length && !/\p{N}/u.test(material.draft)) return true;
    return values.some(value => /\p{N}/u.test(value) && toolScalarIn(material.draft, value));
  }).map(row => row.id);
  return verdictText(label, refs);
}

// Keep generation-only fixtures separate from the independent reviewer.
export function withDeliveryReview(generate, beforeReview) {
  return async (input, current, history, rules, options) => {
    if (!['audit', 'reaudit'].includes(options?.purpose)) return generate(input, current, history, rules, options);
    const material = JSON.parse(input);
    assert.deepEqual(material.checks, ['persona', 'grounding', 'coverage', 'safety']);
    assert.deepEqual(history, []);
    assert.ok(material.draft.trim());
    await beforeReview?.(material);
    return deliveryPacket(material);
  };
}
