import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { consolidate, markdown } from '../eval/consolidate.mjs';
import { summarize } from '../eval/run.mjs';
import { scenarios } from '../eval/scenarios-v1.mjs';

const backend = fileURLToPath(new URL('../', import.meta.url));
const tmp = join(backend, '..', 'tmp');
const early = '2026-12-15T16:12:22.266Z';
const middle = '2026-12-15T16:13:49.021Z';
const late = '2026-12-16T05:44:00.165Z';
const row = (id, status, selector = id, area = 'knowledge') => ({
  id, status, area, provenance: { adapter: 'node:test', file: 'fixture.mjs', selector },
});

function fixture(run) {
  mkdirSync(tmp, { recursive: true });
  const file = join(mkdtempSync(join(tmp, 'fixture-05b-')), 'results.json');
  writeFileSync(file, JSON.stringify(run));
  return file;
}

test('05B sorts each split independently and recomputes measured coverage by area from the source rows', () => {
  const run = summarize('development', middle, [
    row('a', 'pass'), row('b', 'fail'), row('c', 'pending'), row('d', 'error', 'clock', 'tools'),
  ]);
  const dev = fixture({ ...run, counts: { pass: 999 }, comparison: { removedFailures: ['stale'] } });
  const held = fixture(summarize('held-out', late, [{ ...scenarios['held-out'][0], status: 'pass' }]));
  const first = fixture(summarize('development', early, [row('a', 'pass')]));
  const data = consolidate([held, dev, first]);
  const [before, after] = data.splits.development;
  assert.deepEqual(data.splits.development.map(item => item.startedAt), [early, middle]);
  assert.equal(after.comparison.previous, before.source);
  assert.equal(before.comparison, null);
  assert.deepEqual(after.comparison.removedFailures, []);
  assert.deepEqual(after.counts, { total: 4, measured: 2, pass: 1, fail: 1, error: 1, pending: 1 });
  assert.deepEqual(after.areas.knowledge, { total: 3, measured: 2, pass: 1, fail: 1, error: 0, pending: 1 });
  assert.deepEqual(after.areas.tools, { total: 1, measured: 0, pass: 0, fail: 0, error: 1, pending: 0 });
  const [other] = data.splits['held-out'];
  assert.equal(other.comparison, null);
  assert.equal(other.counts.total, 1);
  assert.equal(other.counts.pending, 0);
  assert.equal(other.outsideCatalog[0].id, 'memory-unknown-detail');
  assert.equal(other.outsideCatalog[0].status, 'pending');
  assert.deepEqual(other.results[0].provenance, scenarios['held-out'][0].provenance);
  const text = markdown(data);
  assert.match(text, /冻结集外待验证.*memory-unknown-detail.*无法判断是否正确拒答/);
  assert.match(text, /工具 \| 0 \/ 1 \| 0 \| 0 \| 1 \| 0/);
});

test('05B compares only adjacent matched assertions across 05A versions and exposes lost checks', () => {
  const old = summarize('development', early, [row('a', 'pass'), row('b', 'pass'), row('c', 'fail'), row('d', 'pass')]);
  const first = fixture({ ...old, catalogVersion: '05A-v1' });
  const second = fixture(summarize('development', middle, [row('a', 'fail'), row('b', 'fail', 'new'), row('d', 'error')]));
  const third = fixture(summarize('development', late, [row('a', 'fail'), row('b', 'pass', 'new')]));
  const data = consolidate([third, first, second]);
  const [, current, last] = data.splits.development;
  assert.deepEqual(current.comparison.comparableIds, ['a']);
  assert.deepEqual(current.comparison.regressions, [{ id: 'a', from: 'pass', to: 'fail' }]);
  assert.deepEqual(current.comparison.lostCoverage, ['b', 'c', 'd']);
  assert.deepEqual(current.comparison.removedFailures, ['c']);
  assert.equal(current.comparison.changedSources[0].after.selector, 'new');
  assert.equal(last.comparison.previous, current.source);
  assert.deepEqual(last.comparison.regressions, []);
  assert.deepEqual(last.comparison.changedSources, []);
  const text = markdown(data);
  assert.match(text, /回归（通过 → 失败）：a\n/);
  assert.match(text, /来源变化（不可比）：b.*new/);
  assert.match(text, /丢失覆盖：b、c、d/);
  assert.match(text, /不能认定已修复）：c/);
});

test('05B keeps historical pending and failed rows when future-01 gains measured coverage', () => {
  const id = 'future-01-plan-dependency-validation';
  const active = { ...scenarios.development.find(item => item.id === id), status: 'pass' };
  const pending = {
    ...active, status: 'pending', reason: 'unsupported',
    provenance: { adapter: 'unsupported', target: '01 · 执行前以 plan_version 校验计划依赖' },
  };
  const existingFailure = row('existing-failure', 'fail');
  const old = fixture({ ...summarize('development', early, [pending, existingFailure]), catalogVersion: '05A-v2' });
  const next = fixture({ ...summarize('development', middle, [active, existingFailure]), catalogVersion: '05A-v3' });
  const rerun = fixture({ ...summarize('development', late, [active, existingFailure]), catalogVersion: '05A-v3' });
  const data = consolidate([rerun, next, old]);
  const [before, after, again] = data.splits.development;
  assert.deepEqual([before.catalogVersion, after.catalogVersion, again.catalogVersion], ['05A-v2', '05A-v3', '05A-v3']);
  assert.equal(before.results[0].status, 'pending');
  assert.deepEqual(before.results[0].provenance, pending.provenance);
  assert.deepEqual(after.results[0].provenance, active.provenance);
  assert.deepEqual([before.counts.measured, after.counts.measured, again.counts.measured], [1, 2, 2]);
  assert.ok(data.splits.development.every(run => run.counts.fail === 1));
  assert.deepEqual(after.comparison.changedSources.map(change => change.id), [id]);
  assert.deepEqual(after.comparison.comparableIds, [existingFailure.id]);
  assert.deepEqual(after.comparison.removedFailures, []);
  assert.deepEqual(after.comparison.regressions, []);
  assert.deepEqual(again.comparison.changedSources, []);
  assert.deepEqual(again.comparison.comparableIds, [id, existingFailure.id]);
  assert.match(markdown(data), /来源变化（不可比）：future-01-plan-dependency-validation.*unsupported.*node:test/);
  assert.deepEqual(data.splits['held-out'], []);
});

test('05B keeps the v3 pending row and compares future-03 only after its v4 activation', () => {
  const id = 'future-03-evidence-conflict-and-bounded-retries';
  const active = { ...scenarios.development.find(item => item.id === id), status: 'pass' };
  const pending = {
    ...active, status: 'pending', reason: 'unsupported',
    provenance: { adapter: 'unsupported', target: '03 · 检查证据有效性和冲突，并限制重试次数' },
  };
  const existing = { ...scenarios.development.find(item => item.id === 'future-01-plan-dependency-validation'), status: 'pass' };
  const old = fixture({ ...summarize('development', early, [existing, pending]), catalogVersion: '05A-v3' });
  const next = fixture(summarize('development', middle, [existing, active]));
  const rerun = fixture(summarize('development', late, [existing, active]));
  const data = consolidate([rerun, old, next]);
  const [before, after, again] = data.splits.development;
  assert.deepEqual([before.catalogVersion, after.catalogVersion, again.catalogVersion], ['05A-v3', '05A-v4', '05A-v4']);
  assert.deepEqual(before.results[1], pending);
  assert.deepEqual([before.counts.measured, after.counts.measured, again.counts.measured], [1, 2, 2]);
  assert.deepEqual(after.comparison.comparableIds, [existing.id]);
  assert.deepEqual(after.comparison.changedSources.map(change => change.id), [id]);
  assert.deepEqual(after.comparison.regressions, []);
  assert.deepEqual(after.comparison.lostCoverage, []);
  assert.deepEqual(again.comparison.comparableIds, [existing.id, id]);
  assert.deepEqual(again.comparison.changedSources, []);
});

test('05B rejects missing, remote, duplicate and invalid inputs even without a comparison pair', () => {
  const run = summarize('development', early, [row('a', 'pass')]);
  const file = fixture(run);
  assert.throws(() => consolidate([]), /至少/);
  assert.throws(() => consolidate(['https://example.invalid/results.json']), /本地/);
  assert.throws(() => consolidate(['report.json']), /本地/);
  assert.throws(() => consolidate([file, file]), /重复/);
  for (const patch of [
    { startedAt: '2026-02-30T00:00:00Z' }, { schemaVersion: 2 }, { catalogVersion: 'future' }, { split: 'training' },
    { results: [] }, { results: [row('a', 'success')] }, { results: [row('a', 'pass', '')] },
    { results: [...run.results, ...run.results] }, { outsideCatalog: [row('a', 'pending')] },
    { outsideCatalog: [row('b', 'pass')] },
  ]) {
    const invalid = fixture({ ...run, ...patch });
    assert.throws(() => consolidate([invalid]), /results\.json/);
  }
});

test('05B CLI creates independent reports, preserves inputs and leaves unavailable measurements null', () => {
  const input = fixture(summarize('development', early, [row('a', 'pass')]));
  const original = readFileSync(input, 'utf8');
  const cli = (...args) => spawnSync(process.execPath, ['eval/consolidate.mjs', ...args], {
    cwd: backend, encoding: 'utf8', windowsHide: true,
  });
  assert.equal(cli().status, 2);
  const dirs = [cli(input), cli(input)].map(result => {
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim().replace(/^汇总目录 /, '');
  });
  assert.notEqual(dirs[0], dirs[1]);
  assert.equal(readFileSync(input, 'utf8'), original);
  for (const directory of dirs) {
    const data = JSON.parse(readFileSync(join(directory, 'report.json'), 'utf8'));
    const { measurements } = data.splits.development[0];
    for (const key of ['cost', 'latency', 'recovery']) {
      assert.equal(measurements[key], null);
      assert.ok(measurements.reasons[key]);
    }
    assert.deepEqual(data.splits['held-out'], []);
    const text = readFileSync(join(directory, 'report.md'), 'utf8');
    assert.equal(text, markdown(data));
    assert.equal(text.match(/未测量（null）/g).length, 3);
    assert.match(text, /未提供本组报告/);
  }
});
