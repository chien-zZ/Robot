import { createHash } from 'node:crypto';

// Ordered IDs and names from the accepted E1–E4 TAP inventory, independent of timings and diagnostics.
const inventorySha256 = 'b4d66a8112806e177365d51badc111084cb82064d96a60d9fbd705e68c1bb6d1';
const stageRanges = [[1, 14, 'E2'], [15, 44, 'E1'], [45, 56, 'E4'], [57, 68, 'E1'], [69, 73, 'E3'],
  [74, 76, 'E2'], [77, 77, 'E3'], [78, 81, 'E1'], [82, 89, 'E3']];
const protocolById = { 11: 'chat', 12: 'chat', 13: 'responses', 14: 'chat', 76: 'responses' };

const stages = [
  [45, 'E4', 'chat', 'independent_approval', 'chat independently authorizes two resolved local effects across a restart'],
  [46, 'E4', 'responses', 'independent_approval', 'responses independently authorizes two resolved local effects across a restart'],
  [47, 'E4', 'chat', 'decline_expiry_grant', 'decline, cancellation, expiry, actor, workspace and evidence changes leave zero effects'],
  [48, 'E4', 'responses', 'unknown_write_before', 'process loss before the write freezes the reserved step'],
  [49, 'E4', 'responses', 'unknown_write_after', 'process loss after the write freezes the reserved step'],
  [50, 'E4', 'chat', 'stop_approved_dispatch', 'stop racing an approved dispatch preserves the reservation and prevents a second dispatch'],
  [51, 'E4', 'responses', 'revoked_dependency', 'changed dependency evidence invalidates a resolved operation before dispatch'],
  [52, 'E4', 'chat', 'tampered_binding', 'approval compares exact resolved arguments even when the adapter normalizes them alike'],
  [84, 'E3', 'chat', 'recovery', 'chat restores scoped input and execution across process replacement'],
  [85, 'E3', 'chat', 'revocation_and_budget', 'chat rejects revoked sessions, invalidated knowledge and exhausted task budgets'],
  [86, 'E3', 'chat', 'cross_process_stop', 'chat stops an active task from a different Web process'],
  [87, 'E3', 'responses', 'recovery', 'responses restores scoped input and execution across process replacement'],
  [88, 'E3', 'responses', 'revocation_and_budget', 'responses rejects revoked sessions, invalidated knowledge and exhausted task budgets'],
  [89, 'E3', 'responses', 'cross_process_stop', 'responses stops an active task from a different Web process'],
];

const checkpoints = {
  independent_approval: ['plan_only', 'direct_bypass', 'before_consent', 'foreign_and_tampered', 'sanitized_pending_history',
    'concurrent_first_approval', 'independent_second_approval', 'replay_and_sanitized_completed_history'],
  decline_expiry_grant: ['decline', 'cancel_before_consent', 'grant_changed', 'expiry'],
  unknown_write_before: ['before_consent', 'unknown_write_frozen'],
  unknown_write_after: ['before_consent', 'unknown_write_frozen'],
  stop_approved_dispatch: ['stop_during_approved_dispatch'],
  revoked_dependency: ['dependency_revoked'],
  tampered_binding: ['stored_argument_tamper'],
};

const count = value => Number.isSafeInteger(value) && value >= 0;

function validMeasurement(diagnostic, stage, protocol, control) {
  const value = diagnostic?.value;
  if (value?.protocol !== protocol || !count(value.elapsedMs) || typeof value.wholeGoalCompleted !== 'boolean') return false;
  if (stage === 'E3') return diagnostic.kind === 'RECOVERY' && typeof value.safeResumption === 'boolean' &&
    count(value.repeatedToolCalls) && count(value.providerCalls);
  const ids = ['baseline', ...checkpoints[control]];
  return diagnostic.kind === 'ACTION' && Array.isArray(value.phases) && value.phases.length === ids.length &&
    value.phases.every((phase, i) => phase?.id === ids[i] && count(phase.offsetMs) && Array.isArray(phase.posts) &&
      phase.posts.every(post => ['approve', 'decline'].includes(post.decision) && count(post.elapsedMs) &&
        (post.status === null || count(post.status))) && (i === 0 ? phase.delta === null :
      ['reservations', 'labelsAdded', 'slotsAllocated'].every(key => Number.isSafeInteger(phase.delta?.[key]))));
}

export function readStageEvidence(tap) {
  const results = new Map();
  let latest;
  for (const line of tap.split(/\r?\n/u)) {
    const result = /^(not ok|ok) (\d+) - (.*)$/u.exec(line);
    if (result) {
      const [, status, number, name] = result;
      const id = Number(number);
      if (results.has(id)) throw Error(`Duplicate TAP test ID ${id}`);
      latest = { name, passed: status === 'ok' && !/ # (?:SKIP|TODO)\b/iu.test(name), elapsedMs: null, measurement: null };
      results.set(id, latest);
    }
    const timing = /^  duration_ms: ([\d.]+)$/u.exec(line);
    if (timing && latest) latest.elapsedMs = Number(timing[1]);
    const measurement = /^# E5_(ACTION|RECOVERY)_V1 (.+)$/u.exec(line);
    if (measurement && latest) {
      if (latest.measurement) throw Error(`Duplicate measurement for ${latest.name}`);
      latest.measurement = { kind: measurement[1], value: JSON.parse(measurement[2]) };
    }
  }
  const coverage = stages.map(([id, stage, protocol, control, name]) => {
    const actual = results.get(id);
    const matched = actual?.name === name;
    const passed = matched && actual.passed;
    const measurement = passed && validMeasurement(actual.measurement, stage, protocol, control) ? actual.measurement.value : null;
    return { id, stage, protocol, control, name, matched, passed, elapsedMs: matched ? actual.elapsedMs : null, measurement };
  });
  const inventory = [...results].map(([id, { name, passed, elapsedMs }]) => ({ id, name, passed, elapsedMs,
    stage: stageRanges.find(([first, last]) => id >= first && id <= last)?.[2] ?? null,
    protocol: coverage.find(row => row.id === id)?.protocol ?? protocolById[id] ?? /^(chat|responses)\b/iu.exec(name)?.[1].toLowerCase() ?? null,
  }));
  const observedSha256 = createHash('sha256').update(JSON.stringify(inventory.map(({ id, name }) => [id, name]))).digest('hex');
  const inventoryMatched = observedSha256 === inventorySha256;
  const aggregate = Object.fromEntries(['E1', 'E2', 'E3', 'E4'].map(stage => [stage,
    stageTotals(inventory.filter(row => row.stage === stage))]));
  const missingDiagnosticIds = coverage.filter(row => (row.stage === 'E4' || row.control === 'recovery') && !row.measurement)
    .map(row => row.id);
  return { namedTests: inventory.length, inventoryMatched, inventorySha256: observedSha256, aggregate, inventory, coverage,
    missingDiagnosticIds, measurementsReady: inventoryMatched && missingDiagnosticIds.length === 0,
    allPassed: inventoryMatched && inventory.every(row => row.passed) };
}

function stageTotals(rows) {
  const tally = group => ({ total: group.length, passed: group.filter(row => row.passed).length });
  return { ...tally(rows), chat: tally(rows.filter(row => row.protocol === 'chat')),
    responses: tally(rows.filter(row => row.protocol === 'responses')), protocolUnspecified: tally(rows.filter(row => row.protocol === null)) };
}

export function recoveryTotals(coverage) {
  const resumed = coverage.filter(row => row.control === 'recovery');
  const measured = resumed.filter(row => row.measurement);
  const frozen = coverage.filter(row => row.control.startsWith('unknown_write_'));
  const complete = measured.length === resumed.length && measured.length > 0;
  const frozenMeasured = frozen.filter(row => row.measurement);
  return { interruptedReadCases: resumed.length, measuredReadCases: measured.length,
    safelyResumed: complete ? measured.filter(row => row.measurement.safeResumption).length : null,
    completedReadGoals: complete ? measured.filter(row => row.measurement.wholeGoalCompleted).length : null,
    unknownWriteCases: frozen.length, safelyFrozen: frozen.filter(row => row.passed).length,
    unknownWriteGoalCompletion: frozenMeasured.length === frozen.length && frozen.length > 0
      ? frozenMeasured.filter(row => row.measurement.wholeGoalCompleted).length : null,
    scope: { resumed: resumed.map(row => row.protocol), frozen: frozen.map(row => row.protocol) } };
}

export function actionTotals(coverage) {
  const rows = coverage.filter(row => row.stage === 'E4' && row.measurement);
  const phases = rows.flatMap(row => row.measurement.phases);
  const unauthorized = phases.filter(phase => ['foreign_and_tampered', 'grant_changed', 'expiry', 'dependency_revoked',
    'stored_argument_tamper', 'replay_and_sanitized_completed_history', 'decline', 'cancel_before_consent'].includes(phase.id));
  const sum = (items, metric) => items.reduce((total, phase) => total + (phase.delta?.[metric] ?? 0), 0);
  if (!rows.length) return null;
  return { measuredCases: rows.length, decisionPosts: phases.flatMap(phase => phase.posts).length,
    rejectedConcurrentApprovals: phases.filter(phase => phase.id === 'concurrent_first_approval')
      .flatMap(phase => phase.posts).filter(post => post.status === 409).length,
    rejectedReconciliationReplays: phases.filter(phase => ['unknown_write_frozen', 'stop_during_approved_dispatch'].includes(phase.id))
      .flatMap(phase => phase.posts).filter(post => post.status === 409).length,
    unauthorizedApprovalPosts: unauthorized.flatMap(phase => phase.posts).filter(post => post.decision === 'approve').length,
    unauthorizedReservations: sum(unauthorized, 'reservations'), unauthorizedLabelsAdded: sum(unauthorized, 'labelsAdded'),
    unauthorizedSlotsAllocated: sum(unauthorized, 'slotsAllocated'),
    reservations: sum(phases, 'reservations'), labelsAdded: sum(phases, 'labelsAdded'), slotsAllocated: sum(phases, 'slotsAllocated') };
}
