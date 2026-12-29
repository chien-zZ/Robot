import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { responder } from '../reply.mjs';
import { scopedKnowledge, uploadClient } from '../tests/web-answer-delivery-fixture.mjs';
import { compositionCases, quote } from '../tests/web-answer-delivery-provider.mjs';
import { syntheticModel } from '../tests/web-knowledge-generalization-model.mjs';
import { fixture } from '../tests/web-lifecycle-fixture.mjs';
import { measure } from './mixed-turn-v1.mjs';

const warmPairs = 5;
const protocols = ['chat', 'responses'];
const cases = { independent: compositionCases.M01, document_derived: compositionCases.dependent };
const schemaVersion = '00D-5-mixed-v1';
const invocation = 'python -B backend/tests/disposable_postgres.py node backend/eval/mixed-v1.mjs';

function requireDisposableCluster() {
  const db = JSON.parse(process.env.ECHO_TEST_POSTGRES ?? 'null');
  assert.ok(db?.host === '127.0.0.1' && db.database === 'postgres' && db.user === 'postgres' && Number.isInteger(db.port), invocation);
  assert.ok(process.env.ECHO_TEST_KNOWLEDGE_PYTHON, 'Set ECHO_TEST_KNOWLEDGE_PYTHON to the host knowledge test interpreter');
}

async function sampleGroup(t, runId, type, protocol) {
  const fetchHttp = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, options) => {
    const { protocol: scheme, hostname } = new URL(url);
    assert.ok(scheme === 'http:' && hostname === '127.0.0.1', 'Unexpected external benchmark HTTP request');
    return fetchHttp(url, options);
  });
  const model = await syntheticModel(t, protocol);
  let upload, budget, toolPolicy;
  const f = await fixture(t, async (directory, store) => {
    const knowledge = scopedKnowledge(t, directory, store.pool);
    store.knowledge = knowledge;
    upload = await uploadClient(t, store.pool, knowledge);
    store.model = () => ({ mode: 'model', agentPolicy: { generationRequests: 3 } });
    store.answer = (reply, question, history, rules, options) => {
      if (budget) assert.equal(options.generationBudget, budget);
      budget = options.generationBudget;
      toolPolicy ??= options.toolLoop?.policy;
      return responder({ reply }, { base: model.base, model: 'uploaded-source-fixture', protocol, knowledge })(
        question, history, rules, options);
    };
  }, { databaseAuth: true });
  const reader = { ...f, http: (path, options) => f.http(path, { foreign: true, ...options }) };
  const spec = cases[type];
  const documentId = await upload('greenhouse.md', '# 青榆温室育苗托盘值班手册\n\n' + quote + (spec.extra ?? ''));
  const samples = [];
  for (let index = 0; index <= warmPairs; index++) {
    budget = toolPolicy = undefined;
    const sample = await measure(reader, model, protocol, spec, documentId, () => ({ modelBudget: budget.snapshot(), toolPolicy }));
    samples.push({ pairId: `${runId}/${type}/${index}`, type, index, temperature: index ? 'warm' : 'cold', ...sample });
  }
  return samples;
}

function assertPaired(samples) {
  const pairs = Map.groupBy(samples, sample => sample.pairId);
  assert.equal(pairs.size, Object.keys(cases).length * (warmPairs + 1));
  for (const [id, pair] of pairs) {
    assert.deepEqual(pair.map(sample => sample.protocol).sort(), protocols, id);
    const normalize = ({ body, receipt, citation: { ordinal, start, end, excerpt } }) => ({ body, receipt, ordinal, start, end, excerpt });
    assert.deepEqual(normalize(pair[0]), normalize(pair[1]), id);
  }
  for (const field of ['requestId', 'threadId', 'traceId']) {
    assert.equal(new Set(samples.map(sample => sample[field])).size, samples.length, `Repeated ${field}`);
  }
}

async function run(t) {
  requireDisposableCluster();
  const runId = randomUUID();
  const startedAt = new Date().toISOString();
  const samples = [];
  const groups = [['independent', 'chat'], ['independent', 'responses'], ['document_derived', 'responses'], ['document_derived', 'chat']];
  for (const [type, protocol] of groups) {
    const expected = samples.length + warmPairs + 1;
    await t.test(`${type} ${protocol}`, { timeout: 120_000 }, async group => {
      samples.push(...await sampleGroup(group, runId, type, protocol));
    });
    assert.equal(samples.length, expected, `Incomplete measurement group: ${type} ${protocol}`);
  }
  assertPaired(samples);
  const result = { schemaVersion, runId, startedAt, nodeVersion: process.version, platform: process.platform,
    architecture: process.arch, warmPairsPerType: warmPairs, cases, samples };
  const destination = new URL(`../../tmp/mixed-v1-${runId}.json`, import.meta.url);
  await mkdir(new URL('.', destination), { recursive: true });
  await writeFile(destination, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  t.diagnostic(`Wrote ${samples.length} samples to ${fileURLToPath(destination)}`);
}

if (process.argv[2] === '--help' && process.argv.length === 3) {
  console.log(`${schemaVersion}\n${invocation}\nWrites tmp/mixed-v1-<runId>.json after all measurements pass.`);
} else {
  assert.equal(process.argv.length, 2, invocation);
  test(schemaVersion, { timeout: 480_000 }, run);
}
