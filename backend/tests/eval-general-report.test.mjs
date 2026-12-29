import assert from 'node:assert/strict';
import test from 'node:test';
import { markdown, summarize } from '../eval/general-report.mjs';

const provenance = { adapter: 'durable-web-http', probe: 'probe.mjs', catalog: 'catalog.mjs', fixture: 'fixture.py',
  transport: 'transport.mjs', selector: 'turn', protocol: 'responses', binding: true, defaultMode: 'model', travelStep: true,
  upload: { filename: '合成手册.md', id: 'random-first' } };
const row = (id, changes = {}) => ({ id, question: '请问手册规定是什么？', expected: { task: { answerContains: '手册' }, overhead: {} },
  provenance, status: 'pass', taskStatus: 'pass', overheadStatus: 'pass', ...changes });
const run = (results, day = '17') => ({ schemaVersion: 1, catalogVersion: '00A-v3', startedAt: `2026-12-${day}T00:00:00.000Z`, results });

test('00A reporting isolates a task regression, lost coverage and incompatible source or expectation changes', () => {
  const first = run(['regressed', 'lost', 'changed-source', 'changed-question', 'changed-expected', 'removed'].map(id => row(id)));
  const reasons = { task: [{ id: 'answer.contains', expected: '手册', actual: '无答案' }] };
  const second = run([
    row('regressed', { status: 'fail', taskStatus: 'fail', failures: reasons,
      provenance: { ...provenance, upload: { ...provenance.upload, id: 'random-second' } } }),
    row('lost', { status: 'error', taskStatus: 'error', overheadStatus: 'error' }),
    row('changed-source', { provenance: { ...provenance, travelStep: false } }),
    row('changed-question', { question: '换一个问题。' }),
    row('changed-expected', { expected: { task: { answerContains: '新手册' }, overhead: {} } }),
    row('added'),
  ], '18');
  const report = summarize(second, first, { current: 'second.json', previous: 'first.json' });
  assert.deepEqual(report.report.comparison.task.regressions, [{ id: 'regressed', from: 'pass', to: 'fail' }]);
  assert.deepEqual(report.report.comparison.overhead.regressions, []);
  assert.deepEqual(report.report.comparison.task.comparableIds, ['regressed']);
  assert.deepEqual(report.report.comparison.task.lostCoverage, ['lost', 'changed-source', 'changed-question', 'changed-expected', 'removed']);
  assert.deepEqual(report.report.comparison.task.changedSources.map(item => item.id), ['changed-source', 'changed-question', 'changed-expected']);
  assert.equal(report.metrics.task.measured, 5);
  assert.match(markdown(report), /answer\.contains.*预期 .*手册.*实测 .*无答案/u);
});

test('00A reporting keeps measured zero, absent, unsupported and inapplicable observations distinct', () => {
  const report = summarize(run([
    row('zero', { observed: { intentCalls: 0, answerCalls: 0, tools: {}, writes: { documents: 0 }, latencyMs: 0 } }),
    row('missing', { observed: null, status: 'missing' }),
    row('unsupported', { observed: { intentCalls: { state: 'unsupported' } }, status: 'unsupported' }),
    row('inapplicable', { observed: { intentCalls: { state: 'not_applicable' } }, status: 'not_applicable' }),
  ]));
  assert.deepEqual(report.report.counters.intentCalls, { measured: 1, missing: 1, unsupported: 1, not_applicable: 1, total: 0 });
  assert.equal(report.report.counters.tools.total, 0);
  assert.deepEqual(report.report.counters.writes.byKind, { documents: 0 });
  assert.equal(report.report.measurements.latencyMs.total, 0);
  assert.equal(report.report.measurements.costUsd.total, null);
  assert.equal(report.report.measurements.liveModelQuality.status, 'pending');
  assert.deepEqual(report.metrics.overall, { total: 4, measured: 1, pass: 1, fail: 0, error: 0,
    missing: 1, unsupported: 1, not_applicable: 1 });
});

test('00A reporting rejects duplicate IDs, duplicate run inputs and incompatible groups', () => {
  const valid = run([row('one'), row('two')]);
  assert.throws(() => summarize(run([row('one'), row('one')])), /重复场景编号/u);
  assert.throws(() => summarize(valid, { ...valid, report: {} }), /重复输入/u);
  assert.throws(() => summarize(valid, { ...valid, results: valid.results.toReversed() }), /重复输入/u);
  for (const incompatible of [{ group: 'different' }, { group: null }, { split: 'held-out' }, { catalogVersion: '05A-v4' }]) {
    assert.throws(() => summarize(valid, { ...valid, ...incompatible }), /分组不兼容/u);
  }
});

test('00A reporting compares each required source field, including the upload filename', () => {
  const first = run([row('one')]);
  for (const change of [{ file: 'other.mjs' }, { selector: 'other' }, { protocol: 'chat' }, { binding: false }, { defaultMode: 'knowledge' },
    { upload: { id: provenance.upload.id, filename: '另一份手册.md' } }]) {
    const second = run([row('one', { provenance: { ...provenance, ...change } })], '18');
    const { overall } = summarize(second, first).report.comparison;
    assert.deepEqual(overall.comparableIds, []);
    assert.deepEqual(overall.changedSources.map(item => item.id), ['one']);
  }
});
