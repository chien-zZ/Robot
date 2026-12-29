import { rejectionCode } from '../../audit-tasks.mjs';
import { assertReviewContract } from '../../tests/review-contract-assertions.mjs';
import { checks, reasons, version } from '../../tests/review-contract-v1.mjs';
import { skipped } from './index.mjs';

// Run the Wave 0 transport probes separately, outside the evaluation ledger.
export async function connectReview(audit, complete) {
  await assertReviewContract(audit);
  return semanticAdapter(audit, complete);
}

function validResult(result, input, mode) {
  const { phase, round } = input;
  if (result?.version !== version || result.mode !== mode || result.phase !== phase || result.round !== round) return false;
  const { findings, decision, reason } = result;
  if (!Array.isArray(findings) || findings.length !== checks.length) return false;
  const ids = new Set([...input.actions, ...input.receipts, ...input.evidence].map(item => item.id));
  const template = skipped(input, 'not_run');
  for (const [index, expected] of template.findings.entries()) {
    const entry = findings[index];
    if (entry?.check !== expected.check || !Array.isArray(entry.refs)) return false;
    const { status, refs } = entry;
    if (Object.hasOwn(entry, 'route') && !rejectionCode(entry)) return false;
    if (decision === 'error' || expected.reason === 'not_applicable') {
      if (status !== 'skipped' || entry.reason !== expected.reason || refs.length) return false;
      continue;
    }
    if (new Set(refs).size !== refs.length || !refs.every(id => ids.has(id))) return false;
    if (status === 'pass' && entry.reason === null) continue;
    if (status !== 'reject' || typeof entry.reason !== 'string' || !entry.reason.trim()) return false;
  }
  if (decision === 'error') return [...reasons.transport, ...reasons.protocol, ...reasons.program].includes(reason);
  const veto = findings.filter(item => item.status === 'reject');
  if (!veto.length) return decision === 'pass' && reason === null;
  return decision === 'reject' && veto.some(item => rejectionCode(item) === reason);
}

export function semanticAdapter({ reviewDraft, matchesReview }, complete) {
  if (![reviewDraft, matchesReview, complete].every(fn => typeof fn === 'function')) throw Error('缺少审核依赖');
  return async (input, { mode, signal }) => {
    if (mode === 'off') return { result: skipped(input) };
    const attempts = [];
    let calls = 0;
    const dispatch = async (content, instructions, purpose, extra) => {
      signal.throwIfAborted();
      const phasePurpose = { pre_action: 'task_intent', completion: 'completion_check', delivery: input.round ? 'reaudit' : 'audit' };
      if (++calls !== 1 || extra?.signal !== signal || purpose !== phasePurpose[input.phase]) throw Error('审核派发越界');
      try {
        const response = await complete(content, instructions, purpose, extra);
        if (typeof response === 'string') return response;
        attempts.push(...response.attempts);
        return response.text;
      } catch (error) {
        if (Array.isArray(error?.attempts)) attempts.push(...error.attempts);
        throw error;
      }
    };
    const result = await reviewDraft(input, { mode, signal, complete: dispatch });
    const bound = mode === 'enforce' && result?.decision === 'pass';
    if (!validResult(result, input, mode) || calls > 1 || (result.decision !== 'error' && calls !== 1)
        || matchesReview(result, input) !== bound) {
      return { result: { ...skipped(input, 'not_run'), mode, decision: 'error', reason: 'invalid_verdict' }, attempts };
    }
    return { result, attempts };
  };
}
