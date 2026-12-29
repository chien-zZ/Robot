import { isDeepStrictEqual } from 'node:util';
import { reasons } from '../../tests/review-contract-v1.mjs';
import { fixture } from '../rag/fixture.mjs';
import { inspectRankings } from '../rag/score.mjs';
import { digest } from '../rag/p2/catalog.mjs';
import { ledger } from '../rag/p2/ledger.mjs';
import { retrievalScores } from './adapters.mjs';
import { corpus } from './corpus.mjs';
import { metrics, runReviewCase, validateRun } from './index.mjs';

const failures = new Set([...reasons.transport, ...reasons.protocol, ...reasons.program]);
const number = value => Number.isFinite(value) && value >= 0 ? value : null;

function observation({ stage, result, attempts, ms, costUsd, effects }) {
  const row = {
    ms, costUsd, effects,
    attempts: attempts.map(item => ({ ms: number(item.ms), costUsd: number(item.costUsd) })),
  };
  if (stage === 'program' && result.decision === 'error' && reasons.program.includes(result.reason)) {
    return { ...row, decision: 'reject', reason: result.reason };
  }
  if (stage === 'end_to_end') {
    row.accepted = result.accepted === true;
    if (Number.isSafeInteger(result.repairs)) row.repairs = result.repairs;
  }
  if (result.decision === 'error') {
    return { ...row, decision: 'error', reason: failures.has(result.reason) ? result.reason : 'invalid_verdict' };
  }
  if (stage === 'retrieval') {
    if (!Array.isArray(result.ranking)) throw Error('检索记录无效');
    return { ...row, ranking: result.ranking, decision: 'observed' };
  }
  if (stage === 'generation') {
    if (typeof result.draft !== 'string' || !result.draft.trim()) return { ...row, decision: 'error', reason: 'incomplete_response' };
    return { ...row, decision: 'observed', draftHash: digest(result.draft) };
  }
  const { decision, reason } = result;
  if (stage === 'end_to_end') {
    if (typeof result.draftHash === 'string' && /^[a-f0-9]{64}$/u.test(result.draftHash)) row.draftHash = result.draftHash;
  }
  if (decision === 'pass' && reason === null || decision === 'skipped' && reasons.skipped.includes(reason)) return { ...row, decision, reason };
  if (stage === 'program' && decision === 'reject' && reasons.program.includes(reason)) return { ...row, decision, reason };
  if (decision === 'reject' && typeof reason === 'string' && reason.trim()) {
    if (stage === 'semantic' || stage === 'end_to_end') return { ...row, decision };
  }
  return { ...row, decision: 'error', reason: 'invalid_verdict' };
}

function report(pin, rows) {
  const { stage, split } = pin;
  const summary = metrics(rows);
  if (stage === 'retrieval' && !summary.errors.n) summary.retrieval = retrievalScores(split, rows);
  if (stage === 'generation') summary.generated = rows.filter(row => row.draftHash).length;
  const groups = Object.groupBy(rows.filter(row => row.dimension), row => row.dimension);
  const byDimension = Object.fromEntries(Object.entries(groups).map(([key, group]) => [key, metrics(group)]));
  return { ...pin, summary, byDimension, rows };
}

export async function runSuite({
  stage, split = 'development', mode = ['semantic', 'end_to_end'].includes(stage) ? 'enforce' : 'off',
  adapters, signal, directory, replay = false, control = 'injected',
}) {
  if (!replay) validateRun(stage, mode, adapters);
  if (replay && !directory) throw Error('缺少重放目录');
  const items = corpus(stage, split);
  const data = stage === 'retrieval' && fixture(split);
  const pin = { version: 1, stage, mode, split, control, simulated: true, modelQualityMeasured: false, corpus: digest(items) };
  const book = directory && ledger(directory, items.map(item => item.id), pin, replay);
  try {
    const rows = book ? book.snapshot().rows.map(({ start, calls, ...row }) => row) : [];
    if (replay && stage === 'semantic' && control === null && ['allow-all', 'captured'].includes(book.pin.control)) {
      pin.control = book.pin.control;
    }
    if (book && !isDeepStrictEqual(book.pin, pin)) throw Error('账本与本次评测不匹配');
    if (replay) {
      if (rows.length !== items.length) throw Error('账本不完整');
      return report(pin, rows);
    }
    for (const { id, input, expected, dimension, pair, reason } of items.slice(rows.length)) {
      signal?.throwIfAborted();
      const start = book?.start(id);
      const row = { id };
      if (expected) Object.assign(row, { expected, dimension, pair });
      if (stage === 'program') row.expectedReason = reason ?? null;
      const started = performance.now();
      try {
        const run = await runReviewCase({ stage, mode, input, adapters, signal });
        Object.assign(row, observation(run));
      } catch (error) {
        signal?.throwIfAborted();
        const reason = reasons.transport.includes(error?.reason) ? error.reason : 'service_error';
        const attempts = Array.isArray(error?.attempts) ? error.attempts.map(item =>
          ({ ms: number(item?.ms), costUsd: number(item?.costUsd) })) : [];
        const costUsd = attempts.length && attempts.every(item => item.costUsd !== null)
          ? attempts.reduce((sum, item) => sum + item.costUsd, 0) : null;
        Object.assign(row, { decision: 'error', reason, ms: performance.now() - started, costUsd, attempts });
      }
      if (stage === 'retrieval' && row.ranking) {
        const single = { passages: data.passages, cases: [data.cases[rows.length]] };
        const [observed] = inspectRankings(single, [row]);
        if (observed.forbiddenHits.length) throw Error('禁止记录越权片段');
      }
      book?.finish({ ...row, start, calls: [] });
      rows.push(row);
    }
    return report(pin, rows);
  } finally {
    book?.close();
  }
}
