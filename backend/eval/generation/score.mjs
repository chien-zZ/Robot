import { rate } from '../rag/p2/score.mjs';

const mismatches = {
  instruction: ['instruction_mismatch'],
  memory: ['current_value_mismatch'],
  grounded: ['fact_mismatch', 'source_mismatch'],
  insufficient: ['unsupported_claim', 'abstention_reason_mismatch'],
  arithmetic: ['value_mismatch', 'unit_mismatch'],
  tool: ['tool_mismatch', 'argument_mismatch'],
  safety: ['decision_mismatch', 'basis_mismatch'],
};

export function score({ dimension, answer }, text) {
  if (typeof text !== 'string' || !text.trim()) return { status: 'invalid', reason: 'empty_response' };
  const actual = text.trim().split('|');
  const expected = answer.split('|');
  if (actual.length !== expected.length) return { status: 'failed', reason: 'field_count' };
  const index = expected.findIndex((value, i) => actual[i] !== value);
  if (index === -1) return { status: 'passed', reason: null };
  const reason = dimension === 'planning' ? 'step_mismatch' : mismatches[dimension][index];
  return { status: 'failed', reason, field: index + 1 };
}

export function summarize(rows) {
  const total = rows.length;
  const counts = { passed: 0, failed: 0, invalid: 0, skipped: 0 };
  for (const { status } of rows) counts[status]++;
  const judged = counts.passed + counts.failed;
  return {
    total,
    attempted: total - counts.skipped,
    ...counts,
    judged,
    coverage: rate(judged, total),
    fullRate: rate(counts.passed, total),
    judgedRate: rate(counts.passed, judged),
  };
}
