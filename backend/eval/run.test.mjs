import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveOutcome } from './checks.mjs';
import { compare, report, summarize } from './run.mjs';
import { catalogVersion, retiredMemory, scenarios } from './scenarios-v1.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const format = { schemaVersion: 1, catalogVersion, split: 'development' };
const activatedId = 'future-01-plan-dependency-validation';
const evidenceId = 'future-03-evidence-conflict-and-bounded-retries';

test('catalog has 30 development and 10 held-out IDs with no overlap', () => {
  assert.equal(scenarios.development.length, 30);
  assert.equal(scenarios['held-out'].length, 10);
  assert.equal(new Set(Object.values(scenarios).flat().map(item => item.id)).size, 40);
  assert.ok(!Object.values(scenarios).flat().some(item => item.id === 'memory-unknown-detail'));
  assert.equal(catalogVersion, '05A-v4');
  const future = scenarios.development.filter(item => item.area === 'future');
  assert.deepEqual(future.filter(item => item.provenance.adapter !== 'unsupported'), [{
    id: activatedId, area: 'future',
    provenance: { adapter: 'node:test', file: 'backend/tests/travel-plan.test.mjs', selector: activatedId },
  }, {
    id: evidenceId, area: 'future',
    provenance: { adapter: 'node:test', file: 'backend/tests/unified-evidence.test.mjs', selector: evidenceId },
  }]);
  assert.deepEqual(future.filter(item => item.provenance.adapter === 'unsupported').map(item => item.id), [
    'future-02-step-reuse-and-invalidation', 'future-04-checkpoint-and-reservation-settlement',
  ]);
  const heldFuture = scenarios['held-out'].filter(item => item.area === 'future');
  assert.deepEqual(heldFuture.map(item => [item.id, item.provenance.adapter]),
    [['future-04-unknown-write-reconciliation', 'unsupported']]);
});

test('assertion regression, missing and skipped selectors, infrastructure error and unsupported capability', () => {
  mkdirSync(join(root, 'tmp'), { recursive: true });
  const tmp = mkdtempSync(join(root, 'tmp', 'eval-05a-fixture-'));
  const file = join(tmp, 'fixture.mjs');
  writeFileSync(file, `
    import { equal } from 'node:assert/strict';
    import test from 'node:test';
    test('regression', () => equal('delivered twice', 'delivered once'));
    test('broken', () => { throw Error('fixture setup missing'); });
    test.skip('skipped', () => {});
  `);
  const input = `
    import { nodeResults, resolveOutcome } from './backend/eval/checks.mjs';
    import { scenarios } from './backend/eval/scenarios-v1.mjs';
    const cases = ['regression', 'absent', 'broken', 'skipped'].map(selector =>
      ({ id: selector, area: 'tools', provenance: { adapter: 'node:test', file: ${JSON.stringify(file)}, selector } }));
    cases.push(...scenarios.development.filter(item => ['${activatedId}', '${evidenceId}'].includes(item.id)));
    const found = await nodeResults(process.cwd(), cases, () => {});
    console.log(JSON.stringify(cases.map(item => ({ ...item, ...resolveOutcome(item, found) }))));
  `;
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ['-'], { cwd: root, input, encoding: 'utf8', env, windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  const results = JSON.parse(result.stdout);
  assert.deepEqual(results.map(row => row.status), ['fail', 'pending', 'error', 'pending', 'pass', 'pass']);
  assert.equal(results[1].reason, 'missing');
  assert.equal(results[3].reason, 'skipped');
  const unsupported = scenarios.development.find(item => item.provenance.adapter === 'unsupported');
  assert.deepEqual(resolveOutcome(unsupported, { [unsupported.id]: { status: 'pass' } }), {
    status: 'pending', reason: 'unsupported',
  });
  const previous = { ...format, results: results.map(row => ({ ...row, status: 'pass' })) };
  const comparison = compare(previous, { ...format, results });
  assert.deepEqual(comparison.regressions, [{ id: 'regression', from: 'pass', to: 'fail' }]);
  assert.deepEqual(comparison.lostCoverage, ['absent', 'broken', 'skipped']);
  assert.deepEqual(comparison.coverageChanges.map(row => row.to), ['pending', 'error', 'pending']);
});

test('future-01 adds measured coverage across the version boundary and is comparable on a v3 rerun', () => {
  const scenario = scenarios.development.find(item => item.id === activatedId);
  const pending = {
    ...scenario, status: 'pending', reason: 'unsupported',
    provenance: { adapter: 'unsupported', target: '01 · 执行前以 plan_version 校验计划依赖' },
  };
  const failed = { ...scenarios.development[0], status: 'fail' };
  const previous = { ...format, catalogVersion: '05A-v2', results: [pending, failed] };
  const current = { ...summarize('development', 'now', [{ ...scenario, status: 'pass' }, failed]), catalogVersion: '05A-v3' };
  const diff = compare(previous, current);
  assert.equal(diff.previousCatalogVersion, '05A-v2');
  assert.equal(diff.currentCatalogVersion, '05A-v3');
  assert.equal(diff.scenarioSetChanged, false);
  assert.deepEqual(diff.changedSources.map(item => item.id), [activatedId]);
  assert.deepEqual(diff.comparableIds, [failed.id]);
  assert.deepEqual(diff.coverageChanges, [
    { id: activatedId, from: 'pending', to: null }, { id: activatedId, from: null, to: 'pass' },
  ]);
  for (const key of ['regressions', 'removedFailures', 'lostCoverage']) assert.deepEqual(diff[key], []);
  assert.equal(current.counts.fail, 1);
  const markdown = report({ ...current, comparison: { ...diff, previous: 'baseline/results.json' } });
  assert.match(markdown, /05A-v2 → 05A-v3/);
  assert.match(markdown, /未收录 → 通过/);

  const rerun = compare(current, current);
  assert.deepEqual(rerun.comparableIds, [activatedId, failed.id]);
  assert.deepEqual(rerun.changedSources, []);
  assert.deepEqual(rerun.coverageChanges, []);
});

test('future-03 measures one existing development scenario across v3 and v4', () => {
  const results = scenarios.development.map(item => ({
    ...item, status: item.provenance.adapter === 'unsupported' ? 'pending' : 'pass',
  }));
  const previous = {
    ...format, catalogVersion: '05A-v3', results: results.map(item => item.id === evidenceId ? {
      ...item, status: 'pending', reason: 'unsupported',
      provenance: { adapter: 'unsupported', target: '03 · 检查证据有效性和冲突，并限制重试次数' },
    } : item),
  };
  const current = summarize('development', 'now', results);
  assert.deepEqual(current.counts, { pass: 28, fail: 0, error: 0, pending: 2 });
  const diff = compare(previous, current);
  assert.equal(diff.scenarioSetChanged, false);
  assert.equal(diff.comparableIds.length, 27);
  assert.deepEqual(diff.changedSources.map(item => item.id), [evidenceId]);
  assert.deepEqual(diff.coverageChanges, [
    { id: evidenceId, from: 'pending', to: null }, { id: evidenceId, from: null, to: 'pass' },
  ]);
  for (const key of ['regressions', 'removedFailures', 'lostCoverage']) assert.deepEqual(diff[key], []);
  assert.match(report({ ...current, comparison: { ...diff, previous: 'baseline/results.json' } }), /05A-v3 → 05A-v4/);

  const rerun = compare(current, current);
  assert.equal(rerun.comparableIds.length, 28);
  assert.ok(rerun.comparableIds.includes(evidenceId));
  assert.deepEqual(rerun.changedSources, []);
  assert.deepEqual(rerun.coverageChanges, []);
});

function historicalRun(early) {
  const results = scenarios['held-out'].slice(0, -1).map(item => ({ ...item, status: 'pass' }));
  if (early) {
    results.splice(6, 1);
    results.splice(5, 0, { ...retiredMemory, status: 'fail', detail: 'Expected values to be strictly deep-equal' });
  }
  results.push({
    id: 'future-operation-key', area: 'future', provenance: { adapter: 'unsupported', target: '04 / operation_key' },
    status: 'pending', reason: 'unsupported',
  });
  return {
    schemaVersion: 1, catalogVersion: '05A-v1', split: 'held-out', startedAt: '2026-12-15T16:12:22.266Z', results,
    counts: { pass: early ? 8 : 9, fail: Number(early), error: 0, pending: 1 },
  };
}

test('the two v1 held-out sets differ and the old failure remains unresolved outside the frozen catalog', () => {
  const previous = historicalRun(true);
  const later = historicalRun(false);
  const comparison = compare(previous, later);
  assert.equal(comparison.scenarioSetChanged, true);
  assert.deepEqual(comparison.added, ['travel-refuse-conflicting-evidence']);
  assert.deepEqual(comparison.removed, ['memory-unknown-detail']);
  assert.deepEqual(comparison.removedFailures, comparison.removed);
  assert.deepEqual(comparison.lostCoverage, comparison.removed);
  assert.deepEqual(comparison.regressions, []);
  assert.equal(comparison.comparableIds.length, 8);
  const current = summarize('held-out', later.startedAt, scenarios['held-out'].map(item =>
    item.area === 'future' ? { ...item, ...resolveOutcome(item, {}) } : { ...item, status: 'pass' }));
  assert.deepEqual(current.counts, later.counts);
  assert.deepEqual(current.outsideCatalog, [{ ...retiredMemory, status: 'pending', reason: 'refusal-unassessed' }]);
  current.comparison = { previous: 'v1/results.json', ...compare(previous, current) };
  assert.deepEqual(current.comparison.removedFailures, ['memory-unknown-detail']);
  const markdown = report(current);
  assert.match(markdown, /冻结集外.*memory-unknown-detail.*待验证.*拒答/);
  assert.match(markdown, /场景集合已变化/);
  assert.match(markdown, /不代表修复.*memory-unknown-detail/);
  assert.match(markdown, /丢失覆盖.*memory-unknown-detail/);
  assert.match(markdown, /新增场景.*travel-refuse-conflicting-evidence/);
});

test('same ID with a changed area, adapter, file or selector is not comparable', () => {
  const row = { ...scenarios.development[0], status: 'pass' };
  const previous = { ...format, results: [row] };
  for (const key of ['area', 'adapter', 'file', 'selector']) {
    const next = structuredClone(row);
    next.status = 'fail';
    if (key === 'area') next.area = 'travel';
    else next.provenance[key] = 'changed';
    const current = summarize('development', 'now', [next]);
    const comparison = compare(previous, current);
    assert.deepEqual(comparison.regressions, []);
    assert.deepEqual(comparison.comparableIds, []);
    assert.deepEqual(comparison.lostCoverage, [row.id]);
    assert.equal(comparison.changedSources[0].id, row.id);
    assert.match(report({ ...current, comparison }), /选择器变化（不可比）/);
    assert.deepEqual(compare(current, previous).removedFailures, [row.id]);
  }
});

test('only source identity matters across versions and losing a failed assertion is not a fix', () => {
  const previous = historicalRun(true);
  const results = previous.results.map(row => ({
    ...row, provenance: { ...row.provenance, note: 'extra metadata' },
  })).reverse();
  const current = { ...previous, catalogVersion, results };
  const unchanged = compare(previous, current);
  assert.equal(unchanged.scenarioSetChanged, false);
  assert.equal(unchanged.comparableIds.length, 9);
  assert.deepEqual(unchanged.changedSources, []);
  assert.deepEqual(unchanged.coverageChanges, []);
  const failed = results.find(row => row.id === retiredMemory.id);
  Object.assign(failed, { status: 'pending', reason: 'skipped' });
  const changed = compare(previous, current);
  assert.deepEqual(changed.lostCoverage, [retiredMemory.id]);
  assert.deepEqual(changed.coverageChanges, [{ id: retiredMemory.id, from: 'fail', to: 'pending' }]);
});

test('reject invalid schemas, split mismatches, unknown splits, duplicates and incomplete sources', () => {
  const valid = historicalRun(false);
  const row = valid.results[0];
  for (const patch of [
    { schemaVersion: 2 }, { catalogVersion: 'other' }, { split: 'development' }, { results: [row, row] },
    { results: [{ ...row, provenance: undefined }] }, { results: [{ ...row, status: 'ok' }] },
  ]) {
    assert.throws(() => compare({ ...valid, ...patch }, valid), /不兼容/);
    assert.throws(() => compare(valid, { ...valid, ...patch }), /不兼容/);
  }
  const unknown = { ...valid, split: 'unknown' };
  assert.throws(() => compare(unknown, unknown), /不兼容/);
});
