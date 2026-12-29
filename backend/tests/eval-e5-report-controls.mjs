import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { readStageEvidence, recoveryTotals } from '../eval/e5-stage-evidence-v1.mjs';

const tap = readFileSync(process.argv[2], 'utf8');
const recoveryLine = /^# E5_RECOVERY_V1 .*$/mu;
const actionLine = /^# E5_ACTION_V1 .*$/mu;

test('the measured inventory and all ten diagnostics are present', () => {
  const evidence = readStageEvidence(tap);
  assert.equal(evidence.namedTests, 89);
  assert.equal(evidence.measurementsReady, true);
  assert.deepEqual(Object.values(evidence.aggregate).map(({ total }) => total), [46, 17, 14, 12]);
});

test('a removed recovery diagnostic fails readiness and leaves both recovery numerators null', () => {
  const evidence = readStageEvidence(tap.replace(recoveryLine, ''));
  const recovery = recoveryTotals(evidence.coverage);
  assert.deepEqual(evidence.missingDiagnosticIds, [84]);
  assert.equal(evidence.measurementsReady, false);
  assert.equal(recovery.safelyResumed, null);
  assert.equal(recovery.completedReadGoals, null);
});

test('recovery totals follow measured outcomes independently', () => {
  const changed = tap.replace(recoveryLine, line => line.replace('"safeResumption":true', '"safeResumption":false')
    .replace('"wholeGoalCompleted":false', '"wholeGoalCompleted":true'));
  const recovery = recoveryTotals(readStageEvidence(changed).coverage);
  assert.equal(recovery.safelyResumed, 1);
  assert.equal(recovery.completedReadGoals, 1);
});

test('a missing authorization diagnostic or checkpoint fails readiness', () => {
  const removed = readStageEvidence(tap.replace(actionLine, ''));
  const incomplete = readStageEvidence(tap.replace(actionLine, line => line.replace('"id":"plan_only"', '"id":"missing"')));
  for (const evidence of [removed, incomplete]) {
    assert.deepEqual(evidence.missingDiagnosticIds, [45]);
    assert.equal(evidence.measurementsReady, false);
  }
});

test('renaming an unmeasured test invalidates the inventory with all 89 results present', () => {
  const evidence = readStageEvidence(tap.replace(/^ok 19 - .*$/mu, 'ok 19 - replacement test'));
  assert.equal(evidence.namedTests, 89);
  assert.equal(evidence.inventoryMatched, false);
  assert.equal(evidence.allPassed, false);
  assert.equal(evidence.measurementsReady, false);
});
