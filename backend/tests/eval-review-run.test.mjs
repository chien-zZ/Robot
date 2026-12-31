import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runSuite } from '../eval/review/run.mjs';
import { runReviewCase } from '../eval/review/index.mjs';
import { replayRetrieval } from '../eval/review/adapters.mjs';
import { fixture } from '../eval/rag/fixture.mjs';
import { hashes } from '../eval/rag/run.mjs';

test('synthetic ledger replay preserves error denominators, values and redaction without invoking adapters', async () => {
  const root = fileURLToPath(new URL('../../tmp/', import.meta.url));
  mkdirSync(root, { recursive: true });
  const directory = join(mkdtempSync(join(root, 'review-c-test-')), 'ledger');
  let calls = 0;
  const semantic = async (input, options) => {
    assert.deepEqual(Object.keys(options), ['mode', 'signal']);
    assert.equal('expected' in input || 'split' in input, false);
    if (++calls === 1) throw Object.assign(Error('sensitive'), { reason: 'timeout' });
    return {
      result: { decision: 'reject', reason: 'unsupported', raw: 'sensitive' },
      attempts: [{ costUsd: 0.25, ms: 3, apiKey: 'sensitive' }],
    };
  };
  const settings = { stage: 'semantic', mode: 'shadow', split: 'held-out', directory };
  const run = await runSuite({ ...settings, adapters: { semantic } });
  assert.equal(calls, 18);
  assert.equal(run.modelQualityMeasured, false);
  assert.deepEqual(run.summary.falseVeto, { n: 8, d: 9, rate: 8 / 9 });
  assert.deepEqual(run.summary.errors, { n: 1, d: 18, rate: 1 / 18 });
  assert.equal(run.rows[0].reason, 'timeout');
  assert.deepEqual(run.summary.costUsd, { total: 4.25, measured: 17, d: 18 });
  const replay = await runSuite({ ...settings, replay: true });
  assert.deepEqual(replay, run);
  assert.doesNotMatch(JSON.stringify(replay), /sensitive|apiKey|principal|question|evidence|draft"/u);
  await assert.rejects(runSuite({ ...settings, replay: true, mode: 'off' }), /账本/u);
});

test('generation is observed without grading, off flags review attempts, and missing adapters fail before execution', async () => {
  const generation = async () => ({ result: { draft: 'synthetic' } });
  const run = await runSuite({ stage: 'generation', adapters: { generation, semantic: assert.fail } });
  assert.equal(run.summary.generated, 1);
  assert.equal(run.summary.falseVeto.rate, null);
  assert.equal(run.summary.falseAcceptance.rate, null);
  assert.equal(run.summary.costUsd.total, null);
  assert.equal(run.rows[0].decision, 'observed');
  await assert.rejects(runSuite({ stage: 'semantic', mode: 'off', adapters: {} }), /适配器/u);
  for (const stage of ['generation', 'end_to_end']) {
    for (const purpose of ['task_intent', 'completion_check', 'audit', 'reaudit']) {
      const attempts = [{ purpose, ...(stage === 'end_to_end' && { role: 'generation' }) }];
      const adapters = { [stage]: async () => ({ result: {}, attempts }) };
      await assert.rejects(runReviewCase({ stage, mode: 'off', adapters }), /审核派发/u);
    }
  }
});

test('retrieval replays only matching P1 records and excludes unmeasured latency', async () => {
  const split = 'held-out';
  const data = fixture(split);
  const settings = {
    route: '/v1/evidence/ranked', limit: 10, scope: 'original', workspace: 'robot-chat', role: 'reader', principal: 'robot-reader',
    embedding: false, rrfOffset: 60, fusion: 'lexical + sparse RRF', fusionWeights: { lexical: 1, sparse: 1 },
  };
  const rows = data.cases.map(({ id }) => ({ id, ranking: [] }));
  const saved = { valid: true, split, hashes: hashes(data), version: data.version, settings, rows };
  assert.throws(() => replayRetrieval(saved, 'development'));
  const retrieval = replayRetrieval(saved, split);
  const adapters = { retrieval, semantic: assert.fail, generation: assert.fail };
  const report = await runSuite({ stage: 'retrieval', adapters, split });
  assert.equal(report.summary.retrieval.total, 40);
  assert.equal(report.summary.retrieval.metrics.mrr10, 0);
  assert.equal(report.summary.ms.measured, 0);
  assert.equal(report.summary.ms.total, null);
});
