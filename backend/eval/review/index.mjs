import { checks, modes, purposes, reasons, version } from '../../tests/review-contract-v1.mjs';
import { rate } from '../rag/p2/score.mjs';

export const stages = Object.freeze(['generation', 'semantic', 'program', 'retrieval', 'end_to_end']);

export function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) freeze(item);
    Object.freeze(value);
  }
  return value;
}

export function validateRun(stage, mode, adapters) {
  if (!stages.includes(stage) || !modes.some(row => row.mode === mode)) throw Error('未知阶段或审核模式');
  if (stage === 'generation' && mode !== 'off') throw Error('独立生成必须关闭审核');
  if (typeof adapters?.[stage] !== 'function') throw Error('缺少隔离适配器 ' + stage);
}

export function skipped(input, reason = 'off') {
  const { phase, round } = input;
  const findings = checks.map(check => {
    const required = phase === 'delivery' ? check !== 'intent' : check === (phase === 'pre_action' ? 'intent' : 'coverage');
    return { check, status: 'skipped', reason: required ? reason : 'not_applicable', refs: [] };
  });
  return { version, phase, round, mode: 'off', decision: 'skipped', reason, findings };
}

const measured = value => Number.isFinite(value) && value >= 0;

function measurement(values) {
  const samples = values.filter(measured);
  return {
    total: samples.length ? samples.reduce((sum, value) => sum + value, 0) : null,
    measured: samples.length,
    d: values.length,
  };
}

export async function runReviewCase({ stage, mode, input, adapters, signal = new AbortController().signal }) {
  validateRun(stage, mode, adapters);
  signal.throwIfAborted();
  const source = freeze(structuredClone(input));
  const started = performance.now();
  const output = stage === 'semantic' && mode === 'off'
    ? { result: skipped(source) }
    : await adapters[stage](source, { mode, signal });
  signal.throwIfAborted();
  const { result, attempts = [], effects = 'none' } = output;
  if (result == null || !Array.isArray(attempts) || !['none', 'applied', 'unknown'].includes(effects)) {
    throw Error('隔离适配器返回值无效');
  }
  for (const item of attempts) {
    const review = item.role === 'review' || purposes.review.includes(item.purpose);
    const generation = item.role === 'generation' || purposes.generation.includes(item.purpose);
    if (mode === 'off' && (review || item.purpose === 'task_intent' || item.purpose === 'completion_check')) {
      throw Error('关闭审核时发现审核派发');
    }
    const phaseCheck = source?.phase === 'pre_action' && item.purpose === 'task_intent' ||
      source?.phase === 'completion' && item.purpose === 'completion_check';
    if ((stage === 'semantic' && generation && !phaseCheck) || (stage === 'program' || stage === 'retrieval') && (review || generation)) {
      throw Error('独立阶段发现跨阶段派发');
    }
  }
  const ms = Object.hasOwn(output, 'ms') ? output.ms : performance.now() - started;
  const bill = measurement(attempts.map(item => item.costUsd));
  const costUsd = attempts.length ? (bill.measured === bill.d ? bill.total : null) : output.costUsd;
  return {
    stage, mode, result, attempts: structuredClone(attempts), effects,
    ms: measured(ms) ? ms : null, costUsd: measured(costUsd) ? costUsd : null,
  };
}

const verdict = value => value === 'pass' || value === 'reject';

function labeledMetrics(rows) {
  const labeled = rows.filter(row => verdict(row.expected));
  const judged = labeled.filter(row => verdict(row.decision));
  const correct = judged.filter(row => row.expected === row.decision);
  const program = labeled.filter(row => reasons.program.includes(row.expectedReason));
  const rejections = program.filter(row => row.decision === 'reject' && row.expected === 'reject');
  const misses = expected => {
    const eligible = judged.filter(row => row.expected === expected);
    const wrong = eligible.filter(row => row.decision !== expected).length;
    const total = labeled.filter(row => row.expected === expected).length;
    const all = rate(wrong, total);
    if (!eligible.length) all.rate = null;
    return { all, judged: rate(wrong, eligible.length) };
  };
  const veto = misses('pass'), acceptance = misses('reject');
  return {
    decisionAccuracy: rate(correct.length, judged.length),
    effectiveSuccess: rate(correct.length, labeled.length),
    verdictCoverage: rate(judged.length, labeled.length),
    ...(program.length && { reasonAccuracy: rate(rejections.filter(row => row.reason === row.expectedReason).length, rejections.length) }),
    falseVeto: veto.all,
    falseAcceptance: acceptance.all,
    judgedFalseVeto: veto.judged,
    judgedFalseAcceptance: acceptance.judged,
  };
}

export function metrics(rows) {
  const count = test => rows.filter(test).length;
  const errors = count(row => row.decision === 'error');
  const skipped = count(row => row.decision === 'skipped');
  const attempts = rows.flatMap(row => row.attempts ?? []);
  return {
    runs: rows.length,
    ...labeledMetrics(rows),
    errors: rate(errors, rows.length),
    skipped: rate(skipped, rows.length),
    judged: rate(count(row => verdict(row.decision)), rows.length),
    ms: measurement(rows.map(row => row.ms)),
    costUsd: measurement(rows.map(row => row.costUsd)),
    attempts: { ms: measurement(attempts.map(item => item.ms)), costUsd: measurement(attempts.map(item => item.costUsd)) },
  };
}
