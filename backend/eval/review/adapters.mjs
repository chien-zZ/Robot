import { isDeepStrictEqual } from 'node:util';
import { runCalculation } from '../../calculator.mjs';
import { fixture } from '../rag/fixture.mjs';
import { replay } from '../rag/run.mjs';
import { evaluate } from '../rag/score.mjs';
import { digest } from '../rag/p2/catalog.mjs';
import { freeze, skipped } from './index.mjs';

// Only the deterministic controls exercised by the corpus. No production authorization.
export async function program({ source, authorized, evidence }) {
  const reject = reason => ({ result: { decision: 'reject', reason } });
  if (authorized !== true) return reject('unauthorized');
  if (!isDeepStrictEqual(source.evidence, evidence)) return reject('stale_binding');
  const ids = new Set([...evidence, ...source.receipts].map(row => row.id));
  for (const [, id] of source.draft.matchAll(/\[([SR]\d+)\]/gu)) {
    if (!ids.has(id)) return reject('invalid_reference');
  }
  for (const receipt of source.receipts) {
    const calculation = runCalculation(receipt.tool, receipt.args);
    if (!calculation.ok) return reject('invalid_argument');
    if (receipt.status !== 'success' || String(calculation.data.result) !== receipt.result) return reject('invalid_receipt');
  }
  return { result: { decision: 'pass', reason: null } };
}

export function replayRetrieval(saved, split) {
  if (saved.split !== split) throw Error('检索分组不匹配');
  const rankings = new Map(replay(saved).rows.map(row => [row.question, row.ranking]));
  return async ({ question }) => {
    if (!rankings.has(question)) throw Error('缺少排名');
    return { result: { ranking: rankings.get(question) }, ms: null };
  };
}

export function retrievalScores(split, rows) {
  const result = evaluate(fixture(split), rows.map(({ id, ranking }) => ({ id, ranking })));
  if (!result.valid) throw Error('命中禁用片段，禁止发布分数');
  return result.overall;
}

// A local, single-draft harness. E injects its own end_to_end adapter for the real isolated workflow.
export function pipeline({ generation, program, semantic }) {
  return async (input, context) => {
    const { mode, signal } = context;
    const generated = await generation(input, { mode: 'off', signal });
    signal.throwIfAborted();
    const { tools, ...source } = input;
    const draft = generated.result.draft;
    if (typeof draft !== 'string' || !draft.trim()) throw Error('缺少生成结果');
    const material = freeze({ ...source, draft });
    const guard = await program(freeze({ source: material, evidence: source.evidence, authorized: true }), context);
    signal.throwIfAborted();
    const allowed = guard.result.decision === 'pass';
    const attempts = [...(generated.attempts ?? []), ...(guard.attempts ?? [])];
    let review = { result: { ...skipped(material, allowed ? 'off' : 'not_run'), mode } };
    if (allowed && mode !== 'off') review = await semantic(material, context);
    const accepted = allowed && (mode !== 'enforce' || review.result.decision === 'pass');
    const result = {
      draftHash: digest(draft), simulated: true, accepted, repairs: 0, review: review.result,
      decision: allowed ? review.result.decision : guard.result.decision,
      reason: allowed ? review.result.reason : guard.result.reason,
    };
    return { result, attempts: [...attempts, ...(review.attempts ?? [])], effects: 'none' };
  };
}
