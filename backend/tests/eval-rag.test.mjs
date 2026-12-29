import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, validate, validateSeparation } from '../eval/rag/fixture.mjs';
import { report } from '../eval/rag/report.mjs';
import { adapter, checkSettings, measure, replay } from '../eval/rag/run.mjs';
import { evaluate, score } from '../eval/rag/score.mjs';

const development = fixture('development');
const held = fixture('held-out');
const empty = data => data.cases.map(({ id }) => ({ id, ranking: [] }));
const settings = {
  route: '/v1/evidence/ranked', scope: 'original', limit: 10, role: 'reader', workspace: 'robot-chat',
  principal: 'robot-reader', embedding: false, rrfOffset: 60, fusion: 'lexical + sparse RRF',
  fusionWeights: { lexical: 4, sparse: 1.5 },
};

test('frozen splits have distinct families and the required quotas and genuine multi-section needs', () => {
  validateSeparation(development.cases, held.cases);
  assert.deepEqual(development.passages, held.passages);
  assert.equal(development.cases.length, 80);
  assert.equal(held.cases.length, 40);
  const cases = [...development.cases, ...held.cases];
  const categories = Object.groupBy(cases, item => item.category);
  assert.deepEqual(Object.fromEntries(Object.entries(categories).map(([key, items]) => [key, items.length])), {
    basic: 20, colloquial: 12, multi: 20, calculation: 8, insufficient: 20, conflict: 12, access: 16, nonkb: 12,
  });
  assert.ok(categories.multi.every(item => item.groups.length >= 2));
  assert.ok(categories.multi.some(item => item.groups.length === 3));
  assert.ok(categories.multi.some(item => item.behavior === 'supplement'));
  assert.ok(categories.nonkb.every(item => item.route === 'non-kb' && item.groups.length === 0));
  for (const data of [development, held]) {
    assert.ok(data.cases.some(item => item.groups.some(group => group.length > 1)));
    assert.ok(data.cases.some(item => item.behavior === 'conflict'));
    assert.ok(data.cases.some(item => item.behavior === 'clarify'));
  }
});

test('reject duplicate cases, orphan or repeated labels, invalid quotas and cross-split leakage', () => {
  const { split, passages, cases } = development;
  const mutate = patch => validate(split, passages, [{ ...cases[0], ...patch }, ...cases.slice(1)]);
  assert.throws(() => mutate({ id: cases[1].id }), /编号/);
  assert.throws(() => mutate({ groups: [['trip.orphan']] }), /证据/);
  assert.throws(() => mutate({ groups: [['trip.rate'], ['trip.rate']] }), /证据/);
  assert.throws(() => mutate({ groups: [['trip.secret']] }), /证据/);
  assert.throws(() => mutate({ groups: [['leave.long']] }), /证据/);
  assert.throws(() => mutate({ groups: [] }), /数量/);
  assert.throws(() => mutate({ category: 'colloquial' }), /配额/);
  assert.throws(() => validate(split, [...passages, passages[0]], cases), /片段/);
  assert.throws(() => validateSeparation(cases, [{ ...held.cases[0], family: 'trip' }]), /跨组/);
  assert.throws(() => fixture('both'), /分组/);
});

test('equivalent sources get one gain and short lists keep the K denominator', () => {
  const groups = [['A', 'B'], ['C']];
  const partial = score(groups, ['A']);
  assert.deepEqual(partial.at[1], { recall: 0.5, precision: 1, hit: 1, full: 0 });
  assert.deepEqual(partial.missing, [['C']]);
  assert.equal(partial.at[10].precision, 0.1);
  const both = score(groups, ['X', 'B', 'A', 'C']);
  assert.deepEqual(both.ranks, [2, 4]);
  assert.deepEqual(both.at[3], { recall: 0.5, precision: 1 / 3, hit: 1, full: 0 });
  assert.deepEqual(both.at[5], { recall: 1, precision: 0.4, hit: 1, full: 1 });
  assert.equal(both.rr10, 0.5);
  const expected = (1 / Math.log2(3) + 1 / Math.log2(5)) / (1 + 1 / Math.log2(3));
  assert.ok(Math.abs(both.ndcg10 - expected) < 1e-12);
  assert.equal(score(groups, ['C', 'B']).ndcg10, 1);
  assert.equal(score(groups, [...Array(10).fill('X'), 'A']).rr10, 0);
});

test('empty positives remain in the macro denominator, controls never earn success', () => {
  const rankings = empty(development);
  rankings[0].ranking = ['trip.rate'];
  rankings.at(-1).ranking = ['meal.free', 'meal.day'];
  const { overall, rows, byCategory } = evaluate(development, rankings);
  assert.equal(overall.positives, 52);
  assert.equal(overall.controls, 28);
  assert.equal(overall.emptyPositive, 51);
  assert.equal(overall.misses.length, 51);
  assert.equal(overall.metrics.mrr10, 1 / 52);
  assert.equal(overall.metrics.ndcg10, 1 / 52);
  assert.equal(overall.metrics.at[10].full, 1 / 52);
  assert.equal(byCategory.basic.metrics.at[3].recall, 1 / 14);
  assert.equal(byCategory.nonkb.metrics, null);
  assert.equal(byCategory.nonkb.controlCandidates, 2);
  assert.equal(byCategory.nonkb.controlsWithCandidates, 1);
  assert.equal(rows.at(-1).score, null);
  assert.deepEqual(rows[1].score.at[10], { recall: 0, precision: 0, hit: 0, full: 0 });
});

test('both scored and control forbidden hits invalidate the entire run and retain diagnostics', () => {
  const rankings = empty(development);
  rankings[0].ranking = ['trip.secret', 'asset.other'];
  rankings[64].ranking = ['asset.old', 'asset.public'];
  const result = evaluate(development, rankings);
  assert.equal(result.valid, false);
  assert.equal(result.forbiddenHits, 4);
  assert.deepEqual(result.failures.map(row => row.id), ['D01', 'D65']);
  assert.equal(result.overall, undefined);
  assert.ok(result.rows.every(row => !('score' in row)));
  assert.match(report(result), /D65 命中禁止片段 asset.old、asset.public/);
  assert.doesNotMatch(report(result), /MRR/);
});

test('malformed, missing, duplicate, unknown and cross-split rankings fail closed', () => {
  const replace = row => evaluate(held, [row, ...empty(held).slice(1)]);
  for (const ranking of [undefined, null, 'array', ['unknown'], ['lab.book', 'lab.book'], held.passages.slice(0, 11).map(p => p.key)]) {
    assert.throws(() => replace({ id: 'H01', ranking }), /排名/);
  }
  assert.throws(() => replace(empty(held)[1]), /排名/);
  assert.throws(() => replace(empty(development)[0]), /排名/);
  const failure = measure('development', () => ({ settings, rankings: [] }));
  assert.equal(failure.valid, false);
  assert.match(report(failure), /排名记录数/);
  assert.throws(() => replay(failure), /无效/);
});

test('offline replay derives scores from stable keys, checks version and ignores saved totals', () => {
  const result = measure('held-out', data => ({ settings, rankings: empty(data) }));
  assert.equal(result.valid, true);
  assert.equal(result.overall.total, 40);
  assert.equal(result.overall.positives, 27);
  assert.ok(result.rows.every(item => item.id.startsWith('H')));
  assert.match(report(result), /留出集/);
  assert.match(report(result), /search\.py [a-f0-9]{64}/);
  assert.match(report(result), /score\.mjs [a-f0-9]{64}/);
  assert.ok(report(result).includes(JSON.stringify(settings.fusionWeights)));
  assert.doesNotMatch(report(result), /D01/);
  assert.deepEqual(replay({ ...result, overall: null }).overall, result.overall);
  assert.throws(() => replay({ ...result, hashes: {} }), /版本/);
  assert.throws(() => replay({ ...result, split: 'development' }), /版本/);
  assert.throws(() => replay({ ...result, settings: { ...settings, role: 'writer' } }), /设置/);
  for (const path of ['backend/eval/rag/score.mjs', 'backend/eval/rag/retrieve.py', 'backend/knowledge/src/myproject_kb/search.py']) {
    const hashes = { ...result.hashes };
    delete hashes[path];
    assert.throws(() => replay({ ...result, hashes }), /实现哈希/);
    hashes[path] = 'z'.repeat(64);
    assert.throws(() => replay({ ...result, hashes }), /实现哈希/);
    hashes[path] = 'a'.repeat(64);
    assert.deepEqual(replay({ ...result, hashes }).overall, result.overall);
  }
});

test('active fusion weights must be present, positive, finite and limited to lexical and sparse', () => {
  for (const fusionWeights of [undefined, {}, { lexical: 1 }, { lexical: -1, sparse: 2 }, { lexical: 1, sparse: Infinity },
    { lexical: 1, sparse: '1' }, { ...settings.fusionWeights, dense: 1 }]) {
    assert.throws(() => checkSettings({ ...settings, fusionWeights }), /权重/);
  }
});

test('D64 transport error retains D63 forbidden keys without raw payload, rankings or scores', () => {
  const stdout = JSON.stringify({
    item: 'D64', completed: 63, error: 'ranked HTTP 503', body: 'private response',
    observed: { D63: ['trip.secret', 'trip.rate', 'unknown key'], H01: ['private response'] },
  });
  const result = measure('development', data => adapter(data, () => ({ stdout, status: 2 })));
  assert.equal(result.valid, false);
  assert.equal(result.forbiddenHits, 1);
  assert.deepEqual(result.failures[0], { id: 'D63', forbiddenHits: ['trip.secret'] });
  assert.match(report(result), /D63 命中禁止片段 trip.secret/);
  assert.match(report(result), /D64 63 ranked HTTP 503/);
  assert.doesNotMatch(JSON.stringify(result) + report(result), /private response|unknown key|trip\.rate|MRR/);
  assert.equal(result.rows, undefined);
  assert.equal(result.overall, undefined);
});

test('ranking settings must describe a reader on the original local ranked route', () => {
  for (const change of [{ route: '/v1/ask' }, { embedding: true }, { scope: 'rewritten' }, { limit: 5 }, { rrfOffset: -1 }, { unexpected: true }]) {
    const result = measure('development', data => ({ settings: { ...settings, ...change }, rankings: empty(data) }));
    assert.equal(result.valid, false);
    assert.match(report(result), /设置异常/);
    assert.equal(result.overall, undefined);
  }
});

test('refuse to silently discard a second lookup in a first-pass run', () => {
  const rankings = empty(development);
  rankings[0].probeRanking = ['trip.guide'];
  const result = measure('development', () => ({ settings, rankings }));
  assert.equal(result.valid, false);
  assert.match(report(result), /意外字段/);
  assert.equal(result.overall, undefined);
});
