import assert from 'node:assert/strict';
import test from 'node:test';
import { challenges, challengeReport, check, inspectChallenges, validateChallenges } from '../eval/rag/challenges.mjs';
import { fixture } from '../eval/rag/fixture.mjs';
import { adapter, replay } from '../eval/rag/run.mjs';

const data = challenges();

function sample({ passages, cases }) {
  return {
    settings: {
      route: '/v1/evidence/ranked', scope: 'original', limit: 10, role: 'reader', workspace: 'robot-chat',
      principal: 'robot-reader', embedding: false, rrfOffset: 60, fusion: 'lexical + sparse RRF',
      fusionWeights: { lexical: 4, sparse: 1.5 },
    },
    files: Object.fromEntries(passages.map(({ key, source }) => [key, key.split('.')[0] + '-' + source + '.md'])),
    rankings: cases.map(({ id, first, second }) => ({
      id, ranking: ['move.tax', first, 'repair.tag'], probeRanking: ['course.exam', second],
    })),
  };
}

test('ten development probes are isolated from both frozen baseline splits and their metrics', () => {
  assert.equal(data.cases.length, 10);
  assert.equal(data.split, 'development');
  for (const split of ['development', 'held-out']) {
    const baseline = fixture(split);
    assert.ok(baseline.cases.every(row => !Object.hasOwn(row, 'probe')));
    const keys = new Set(baseline.passages.map(part => part.key));
    assert.ok(data.passages.every(({ key }) => !keys.has(key)));
  }
  for (const { question, probe, first, second } of data.cases) {
    assert.ok(question.includes(probe) && question !== probe);
    assert.notEqual(first.split('.')[0], second.split('.')[0]);
  }
  const result = check(sample);
  assert.equal(result.passed, true);
  assert.equal(result.overall, undefined);
  assert.equal(result.rows.length, 10);
  assert.match(challengeReport(result), /仅开发集/);
  assert.throws(() => replay(result), /版本/);
});

test('reject an invented span, duplicate question, missing label, same document or other split', () => {
  const mutate = patch => validateChallenges({ ...data, cases: [{ ...data.cases[0], ...patch }, ...data.cases.slice(1)] });
  assert.throws(() => mutate({ probe: '六周' }), /检索词/);
  assert.throws(() => mutate({ probe: data.cases[0].question }), /检索词/);
  assert.throws(() => mutate({ question: data.cases[1].question, probe: data.cases[1].probe }), /重复/);
  assert.throws(() => mutate({ first: 'move.absent' }), /跨文档/);
  assert.throws(() => mutate({ second: 'move.tax' }), /跨文档/);
  assert.throws(() => validateChallenges({ ...data, split: 'held-out' }), /开发题/);
});

test('report all unmodified rankings even when the designed gap is absent or the probe fails', () => {
  const response = sample(data);
  const [a, b, c, d] = response.rankings;
  a.ranking.push(data.cases[0].second);
  b.ranking = [];
  c.probeRanking = ['course.meal'];
  d.ranking = [data.cases[3].second];
  const before = structuredClone(response.rankings);
  const result = check(() => response);
  assert.equal(result.valid, true);
  assert.equal(result.passed, false);
  assert.deepEqual(result.failures, ['C01', 'C02', 'C03', 'C04']);
  assert.deepEqual(result.rows.map(({ id, ranking, probeRanking }) => ({ id, ranking, probeRanking })), before);
  const report = challengeReport(result);
  assert.match(report, /初查已找到附加条款/);
  assert.match(report, /初查未找到主条款/);
  assert.match(report, /固定探针未找到附加条款/);
});

test('forbidden passages in either ranking invalidate the entire challenge check', () => {
  const response = sample(data);
  response.rankings[0].ranking.push('other.backup');
  response.rankings[1].probeRanking.push('sample.it', 'private.vat');
  const result = check(() => response);
  assert.equal(result.valid, false);
  assert.equal(result.passed, false);
  assert.deepEqual(result.rows[0].forbiddenHits, ['other.backup']);
  assert.deepEqual(result.rows[1].probeForbiddenHits, ['sample.it', 'private.vat']);
  assert.equal(result.rows.length, 10);
});

test('missing probes, duplicate candidates and inconsistent indexed files fail closed', () => {
  for (const probeRanking of [null, undefined, ['unknown'], ['move.tax', 'move.tax']]) {
    const response = sample(data);
    response.rankings[2].probeRanking = probeRanking;
    assert.throws(() => inspectChallenges(data, response), /C03/);
  }
  const response = sample(data);
  response.files['housing.stay'] = response.files['move.submit'];
  const result = check(() => response);
  assert.equal(result.valid, false);
  assert.match(result.error, /housing.stay/);
});

test('reject unexpected adapter, row and file fields without saving unsafe values', () => {
  for (const mutate of [
    response => { response.extra = 'sensitive'; },
    response => { response.rankings[0].extra = 'sensitive'; },
    response => { response.files.extra = 'sensitive'; },
    response => { response.files['move.cap'] = 'sensitive'; },
    response => { response.settings.fusionWeights.extra = 'sensitive'; },
    response => { delete response.rankings[0].probeRanking; },
  ]) {
    const response = sample(data);
    mutate(response);
    const result = check(() => response);
    assert.equal(result.valid, false);
    assert.equal(result.passed, false);
    assert.equal(result.files, undefined);
    assert.doesNotMatch(JSON.stringify(result) + challengeReport(result), /sensitive/);
  }
});

test('a later probe failure preserves only earlier verified violations from both legs', () => {
  const stdout = JSON.stringify({
    item: 'C02.probe', completed: 1, error: 'ranked HTTP 503',
    observed: { C01: ['move.cap'], 'C01.probe': ['sample.school'], C02: ['private.vat', 'sensitive'] },
  });
  const result = check(data => adapter(data, () => ({ stdout, status: 2 })));
  assert.equal(result.valid, false);
  assert.equal(result.passed, false);
  assert.deepEqual(result.violations, [
    { id: 'C01.probe', forbiddenHits: ['sample.school'] }, { id: 'C02', forbiddenHits: ['private.vat'] },
  ]);
  assert.match(challengeReport(result), /C01\.probe 命中禁止片段 sample.school/);
  assert.match(challengeReport(result), /C02\.probe 1 ranked HTTP 503/);
  assert.equal(result.rows, undefined);
  assert.doesNotMatch(JSON.stringify(result) + challengeReport(result), /sensitive|move\.cap/);
});
