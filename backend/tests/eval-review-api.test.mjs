import assert from 'node:assert/strict';
import test from 'node:test';
import { metrics, runReviewCase, stages } from '../eval/review/index.mjs';
import { connectReview, semanticAdapter } from '../eval/review/semantic.mjs';
import { material, modes, tool } from './review-contract-v1.mjs';

test('one named adapter receives immutable material and cancellation, with no fallback', async () => {
  const controller = new AbortController();
  const { signal } = controller;
  for (const stage of stages) {
    const mode = stage === 'generation' ? 'off' : 'enforce';
    const options = { stage, mode, input: tool, signal };
    await assert.rejects(runReviewCase(options), /适配器/u);
    const adapters = {
      async [stage](input, context) {
        assert.deepEqual(context, { mode, signal });
        assert.deepEqual(input, tool);
        assert.throws(() => { input.receipts[0].result = '1'; }, TypeError);
        return { result: { draft: input.draft }, attempts: [{ ms: 0, costUsd: 0 }, { ms: 5, costUsd: 0.1 }] };
      },
    };
    const output = await runReviewCase({ ...options, adapters });
    assert.equal(output.stage, stage);
    assert.equal(output.mode, mode);
    assert.equal(output.costUsd, 0.1);
    assert.equal(output.result.draft, tool.draft);
    assert.equal(output.effects, 'none');
  }
  controller.abort();
  const adapters = { generation: assert.fail };
  await assert.rejects(runReviewCase({ stage: 'generation', mode: 'off', adapters, signal }), { name: 'AbortError' });
  await assert.rejects(runReviewCase({ stage: 'generation', mode: 'shadow', adapters }), /关闭审核/u);
  await assert.rejects(runReviewCase({ stage: 'other', mode: 'off', adapters }), /未知/u);
});

test('off bypasses intent, completion and delivery entirely', async () => {
  const adapters = { semantic: assert.fail };
  const options = { stage: 'semantic', mode: 'off', adapters };
  const { result, attempts, costUsd } = await runReviewCase({ ...options, input: material.paraphrase });
  assert.deepEqual(result.findings, modes[2].findings);
  assert.deepEqual(attempts, []);
  assert.equal(costUsd, null);
  for (const [phase, check] of [['pre_action', 'intent'], ['completion', 'coverage']]) {
    const input = { ...material.action, phase };
    const run = await runReviewCase({ ...options, input });
    assert.deepEqual(run.result.findings.filter(item => item.reason === 'off').map(item => item.check), [check]);
  }
});

test('binding, malformed findings and a failed Wave 0 probe cannot produce an approval', async () => {
  await assert.rejects(connectReview({ reviewDraft: async () => ({}) }, assert.fail));
  const input = { ...material.paraphrase, ...tool };
  const attempts = [{ ms: 8, costUsd: 0.02 }, { ms: 2, costUsd: null }];
  const complete = async () => ({ text: 'synthetic', attempts });
  for (const [bound, findings, expected] of [
    [true, modes[0].findings, 'pass'],
    [false, modes[0].findings, 'error'],
    [true, modes[0].findings.slice(1), 'error'],
    [true, modes[2].findings, 'error'],
  ]) {
    const reviewDraft = async (source, { mode, complete, signal }) => {
      assert.equal(await complete('{}', '', 'audit', { signal }), 'synthetic');
      return { version: 1, phase: source.phase, round: 0, mode, findings, decision: 'pass', reason: null };
    };
    const semantic = semanticAdapter({ reviewDraft, matchesReview: () => bound }, complete);
    const run = await runReviewCase({ stage: 'semantic', mode: 'enforce', input, adapters: { semantic } });
    assert.equal(run.result.decision, expected);
    assert.deepEqual(run.attempts, attempts);
    assert.equal(run.costUsd, null);
  }
});

test('errors and skips retain their independent labels, zero is measured, missing costs stay unknown', () => {
  const rows = [
    { expected: 'pass', decision: 'reject', ms: 0, costUsd: 0 },
    { expected: 'pass', decision: 'error', ms: 6 },
    { expected: 'reject', decision: 'skipped', ms: null },
    { expected: 'reject', decision: 'pass', costUsd: 2 },
  ];
  const result = metrics(rows.map(row => ({ ...row, attempts: [] })));
  assert.deepEqual(result.falseVeto, { n: 1, d: 2, rate: 0.5 });
  assert.deepEqual(result.falseAcceptance, result.falseVeto);
  assert.deepEqual(result.errors, { n: 1, d: 4, rate: 0.25 });
  assert.deepEqual(result.skipped, result.errors);
  assert.deepEqual(result.ms, { total: 6, measured: 2, d: 4 });
  assert.deepEqual(result.costUsd, { total: 2, measured: 2, d: 4 });
  assert.equal(metrics([]).errors.rate, null);
  assert.equal(metrics([]).attempts.costUsd.total, null);
});
