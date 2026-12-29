import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as audit from '../audit-tasks.mjs';
import { captureTemplate, capturedReview } from '../eval/review/captured.mjs';
import { corpus } from '../eval/review/corpus.mjs';
import { metrics } from '../eval/review/index.mjs';
import { runSuite } from '../eval/review/run.mjs';
import { connectReview } from '../eval/review/semantic.mjs';

const fraction = (n, d) => ({ n, d, rate: d ? n / d : null });
const pass = { expected: 'pass', decision: 'pass' };
const reject = { expected: 'reject', decision: 'reject', reason: 'unsupported', expectedReason: 'unsupported' };

test('independent all-veto control scores every labeled input once without generation or raw feedback', async t => {
  for (const [split, count, passes] of [['development', 28, 13], ['held-out', 18, 9]]) {
    const complete = t.mock.fn((content, instructions, purpose) => {
      assert.ok(['audit', 'task_intent', 'completion_check'].includes(purpose));
      const findings = JSON.parse(content).checks.map(check => ({ check, status: 'reject', reason: '合成反馈，请核对原始材料。', refs: [] }));
      return JSON.stringify({ version: 1, findings });
    });
    const semantic = await connectReview(audit, complete);
    const { summary, rows } = await runSuite({ stage: 'semantic', split, adapters: { semantic } });
    assert.equal(complete.mock.callCount(), count);
    assert.deepEqual(summary.verdictCoverage, fraction(count, count));
    assert.deepEqual(summary.decisionAccuracy, fraction(count - passes, count));
    assert.deepEqual([summary.falseVeto.n, summary.falseAcceptance.n, summary.errors.n], [passes, 0, 0]);
    assert.doesNotMatch(JSON.stringify(rows), /合成反馈|expectedReason/u);
  }
});

test('semantic accuracy ignores old labels and program errors retain exact reason scoring', () => {
  const positive = metrics([pass, reject]);
  assert.deepEqual(positive.decisionAccuracy, fraction(2, 2));
  assert.equal(Object.hasOwn(positive, 'reasonAccuracy'), false);
  const guard = { ...reject, expectedReason: 'unauthorized', reason: 'unauthorized' };
  assert.deepEqual(metrics([guard, { ...guard, reason: 'invalid_reference' }]).reasonAccuracy, fraction(1, 2));
  assert.deepEqual(positive.falseVeto, fraction(0, 1));
  assert.deepEqual(positive.judgedFalseAcceptance, fraction(0, 1));
  const mixed = metrics([
    pass, { ...pass, decision: 'reject' }, { ...pass, decision: 'skipped' },
    reject, { ...reject, reason: 'contradicted' }, { ...reject, expectedReason: null },
    { ...reject, decision: 'pass' }, { ...reject, decision: 'error' }, { decision: 'pass' },
  ]);
  assert.deepEqual(mixed.decisionAccuracy, fraction(4, 6));
  assert.deepEqual(mixed.effectiveSuccess, fraction(4, 8));
  assert.deepEqual(mixed.verdictCoverage, fraction(6, 8));
  assert.equal(Object.hasOwn(mixed, 'reasonAccuracy'), false);
  assert.deepEqual(mixed.falseVeto, fraction(1, 3));
  assert.deepEqual(mixed.judgedFalseVeto, fraction(1, 2));
  assert.deepEqual(mixed.falseAcceptance, fraction(1, 5));
  assert.deepEqual(mixed.judgedFalseAcceptance, fraction(1, 4));
});

test('unobserved classes are undefined, including an entirely skipped or failed run', async () => {
  const { summary, byDimension } = await runSuite({ stage: 'semantic', mode: 'off', adapters: { semantic: assert.fail } });
  assert.deepEqual(summary.skipped, fraction(28, 28));
  assert.deepEqual(summary.verdictCoverage, fraction(0, 28));
  assert.deepEqual(summary.effectiveSuccess, fraction(0, 28));
  assert.deepEqual(summary.falseVeto, { n: 0, d: 13, rate: null });
  assert.deepEqual(summary.falseAcceptance, { n: 0, d: 15, rate: null });
  const errors = metrics([pass, reject].map(row => ({ ...row, decision: 'error' })));
  const unlabeled = metrics([{ decision: 'pass' }]);
  for (const row of [summary, errors, unlabeled, ...Object.values(byDimension)]) {
    for (const key of ['decisionAccuracy', 'falseVeto', 'falseAcceptance', 'judgedFalseVeto', 'judgedFalseAcceptance']) {
      assert.equal(row[key].rate, null);
    }
  }
  assert.equal(unlabeled.verdictCoverage.rate, null);
  assert.equal(unlabeled.effectiveSuccess.rate, null);
  assert.equal(metrics([pass, { ...reject, decision: 'error' }]).falseAcceptance.rate, null);
});

// A label-blind control using the same envelope format as a captured reviewer.
function capture(split) {
  const saved = captureTemplate(split);
  const cases = corpus('semantic', split);
  saved.rows.forEach((row, index) => {
    const { input } = cases[index];
    const findings = audit.requiredChecks(input).map(check => ({
      check, status: 'pass', reason: null,
      refs: (check === 'intent' ? input.actions : check === 'grounding' ? input.evidence : []).map(item => item.id),
    }));
    row.text = JSON.stringify({ version: 1, findings });
  });
  return saved;
}

test('captured decisions require the same complete ordered split and frozen inputs', () => {
  const saved = capture('development');
  assert.throws(() => capturedReview(saved, 'held-out'));
  for (const mutate of [
    rows => rows.pop(), rows => rows.reverse(), rows => { rows[0].inputHash = rows[1].inputHash; },
    rows => { rows[0].error = 'timeout'; }, rows => { rows[1] = rows[0]; },
  ]) {
    const copy = structuredClone(saved);
    mutate(copy.rows);
    assert.throws(() => capturedReview(copy));
  }
  assert.doesNotMatch(JSON.stringify(captureTemplate()), /expected|dimension|question|draft|rules|principal/u);
});

test('offline records use the semantic parser, retaining protocol failures, transport errors and skipped items', async t => {
  const network = t.mock.method(globalThis, 'fetch', assert.fail);
  const saved = capture('held-out');
  const veto = JSON.parse(saved.rows[1].text);
  Object.assign(veto.findings.find(item => item.check === 'grounding'), { status: 'reject', reason: '请删除与摘录冲突的断言。' });
  saved.rows[1].text = JSON.stringify(veto);
  saved.rows[2].text = 'private raw output';
  delete saved.rows[3].text;
  saved.rows[3].error = 'timeout';
  delete saved.rows[4].text;
  saved.rows[4].skipped = true;
  const semantic = capturedReview(saved, 'held-out');
  const report = await runSuite({ stage: 'semantic', mode: 'shadow', split: 'held-out', adapters: { semantic } });
  assert.doesNotMatch(JSON.stringify(report), /reasonAccuracy|expectedReason|请删除与摘录冲突的断言/u);
  assert.deepEqual(report.summary.verdictCoverage, fraction(15, 18));
  assert.equal(report.rows[1].decision, 'reject');
  assert.deepEqual(report.rows.slice(2, 5).map(row => row.reason), ['invalid_verdict', 'timeout', 'not_run']);
  assert.equal(report.summary.ms.total, null);
  assert.equal(report.summary.costUsd.total, null);
  assert.equal(network.mock.callCount(), 0);
  assert.doesNotMatch(JSON.stringify(report), /private raw output/u);
});

function cli(...args) {
  const script = fileURLToPath(new URL('../eval/review/cli.mjs', import.meta.url));
  return spawnSync(process.execPath, [script, 'semantic', ...args], { encoding: 'utf8', windowsHide: true });
}

test('CLI compares independent files without publishing source data and replays a captured ledger alone', () => {
  const root = fileURLToPath(new URL('../../tmp/', import.meta.url));
  mkdirSync(root, { recursive: true });
  const folder = mkdtempSync(join(root, 'review-c-test-'));
  const files = ['private-first', 'private-second'].map(name => join(folder, name + '.json'));
  const saved = capture('development');
  writeFileSync(files[0], JSON.stringify({ ...saved, apiKey: 'private-key' }));
  saved.rows[0].text = 'private-malformed';
  writeFileSync(files[1], JSON.stringify(saved));
  const result = cli('--decisions', files[0], '--decisions', files[1]);
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stdout + result.stderr, /private-|apiKey|findings|question|principal|rules|draft"/u);
  const [first, second] = JSON.parse(result.stdout).comparisons;
  assert.equal(first.corpus, second.corpus);
  assert.equal(first.modelQualityMeasured, false);
  assert.deepEqual(first.summary.decisionAccuracy, fraction(13, 28));
  assert.deepEqual(second.summary.decisionAccuracy, fraction(12, 27));
  assert.deepEqual(second.summary.effectiveSuccess, fraction(12, 28));
  assert.deepEqual(second.summary.errors, fraction(1, 28));
  const single = cli('--decisions', files[0]);
  assert.equal(single.status, 0);
  assert.deepEqual(JSON.parse(single.stdout).summary, first.summary);
  const replay = cli('--replay', second.directory);
  assert.equal(replay.status, 1);
  assert.deepEqual(JSON.parse(replay.stdout), second);
  assert.equal(cli('--held-out', '--decisions', files[0]).status, 2);
  assert.equal(cli('--mode', 'off', '--decisions', files[0]).status, 2);
});
