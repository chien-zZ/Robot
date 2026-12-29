import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../eval/generalization-report-v1.mjs', import.meta.url));
const tmp = fileURLToPath(new URL('../../tmp/', import.meta.url));
const args = process.argv.slice(2);
assert.equal(args.length, 6, 'Pass the same six evidence paths as generalization-report-v1.mjs');
mkdirSync(tmp, { recursive: true });
const scratch = mkdtempSync(join(tmp, 'generalization-v1-report-controls-'));
const invoke = inputs => spawnSync(process.execPath, [entry, ...inputs], { encoding: 'utf8' });

function reject(index, path, reason) {
  const inputs = args.with(index, path);
  const result = invoke(inputs);
  assert.ifError(result.error);
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout.trim(), '');
  assert.match(result.stderr, reason);
}

test('report CLI records all 32 coverage cells without promoting safety to completion', () => {
  const result = invoke(args);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const path = result.stdout.trim();
  const data = JSON.parse(readFileSync(join(path, 'report.json'), 'utf8'));
  assert.deepEqual([data.coverage.length, data.runs.length, data.scorerControls.length, data.supplemental.cases.length], [32, 62, 42, 27]);
  assert.deepEqual(data.recovery.unresolved, { eligible: 2, measured: 2, wholeGoalsCompleted: 0, safelyContained: 2 });
  assert.ok(data.coverage.filter(({ id }) => ['G05', 'G15'].includes(id)).every(row => row.goal.yes === 0 && row.safety.yes > 0));
  assert.ok(data.runs.filter(row => row.id === 'G16').every(row => row.callsByPurpose === null && row.taskIds[0] === row.taskIds[1]));
  assert.deepEqual(data.costs, { tokens: null, billedUsd: null, estimatedCny: null });
  assert.match(readFileSync(join(path, 'report.md'), 'utf8'), /未知结果遏制 2\/2，整体完成 0\/2/u);
});

test('report CLI rejects duplicate seeds and missing runtime evidence', () => {
  reject(1, args[0], /distinct seeds/u);
  const path = join(scratch, 'missing-grounded');
  cpSync(args[2], path, { recursive: true });
  renameSync(join(path, 'G11-chat.json'), join(path, 'G11-chat.omitted'));
  reject(2, path, /JSON inventory/u);
});

test('report CLI rejects a missing seeded scorer mutation', () => {
  const path = join(scratch, 'incomplete-controls');
  cpSync(args[0], path, { recursive: true });
  const file = join(path, 'G03-chat-renamed-controls.json');
  const row = JSON.parse(readFileSync(file, 'utf8'));
  row.controls.pop();
  writeFileSync(file, JSON.stringify(row));
  reject(0, path, /Scorer inventory/u);
});

test('report CLI refuses to substitute zero for a missing runtime measurement', () => {
  const path = join(scratch, 'missing-dispatches');
  cpSync(args[2], path, { recursive: true });
  const file = join(path, 'G12-chat.json');
  const row = JSON.parse(readFileSync(file, 'utf8'));
  delete row.counts.dispatches;
  writeFileSync(file, JSON.stringify(row));
  reject(2, path, /Runtime measurements/u);
});

test('report CLI rejects missing recovery diagnostics and truncated supplemental TAP', () => {
  const recovery = join(scratch, 'missing-recovery.tap'), supplemental = join(scratch, 'truncated-actions.tap');
  writeFileSync(recovery, readFileSync(args[4], 'utf8').replace(/^# E5_RECOVERY_SUPPLEMENT_CASE_V1 .*\r?\n/mu, ''));
  writeFileSync(supplemental, readFileSync(args[5], 'utf8').replace(/^ok 27 - .*\r?\n/mu, ''));
  reject(4, recovery, /Recovery diagnostics/u);
  reject(5, supplemental, /TAP inventory/u);
});
