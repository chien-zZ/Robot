import * as audit from '../../audit-tasks.mjs';
import { reasons } from '../../tests/review-contract-v1.mjs';
import { digest } from '../rag/p2/catalog.mjs';
import { corpus } from './corpus.mjs';
import { skipped } from './index.mjs';
import { semanticAdapter } from './semantic.mjs';

export function captureTemplate(split = 'development') {
  const rows = corpus('semantic', split).map(({ id, input }) => ({ id, inputHash: digest(input) }));
  return { version: 1, split, rows };
}

// Validate the complete source before scoring. Identical inputs can occur in distinct pairs.
export function capturedReview(saved, split = 'development') {
  const template = captureTemplate(split);
  if (saved?.version !== template.version || saved.split !== split || !Array.isArray(saved.rows) ||
      saved.rows.length !== template.rows.length) throw Error('审核记录与题库不匹配');
  const records = template.rows.map(({ id, inputHash }, index) => {
    const row = saved.rows[index];
    if (row?.id !== id || row.inputHash !== inputHash ||
        ['text', 'error', 'skipped'].filter(key => Object.hasOwn(row, key)).length !== 1 ||
        !(typeof row.text === 'string' || reasons.transport.includes(row.error) || row.skipped === true)) {
      throw Error('审核记录与冻结输入不匹配');
    }
    return { inputHash, text: row.text, error: row.error, skipped: row.skipped };
  });
  let index = 0;
  return async (input, context) => {
    const row = records[index++];
    if (row?.inputHash !== digest(input)) throw Error('审核输入发生变化');
    if (row.skipped) return { result: { ...skipped(input, 'not_run'), mode: context.mode }, ms: null };
    if (row.error) return { result: { decision: 'error', reason: row.error }, ms: null };
    const review = semanticAdapter(audit, async () => row.text);
    return { ...await review(input, context), ms: null };
  };
}
