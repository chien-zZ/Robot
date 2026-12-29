import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { protocols, recoveryTotals, scoreRecovery } from '../eval/e5-recovery-score.mjs';
import { taskLeaseMs } from '../web-task-owner.mjs';
import { applicationPool } from './application-postgres.mjs';
import { recoveryPhase } from './eval-e5-recovery-observation.mjs';
import { frames } from './web-answer-delivery-fixture.mjs';
import { assertInterrupted, consume, goal, launch, modelServer, registerUnresolvedRecovery, resume, supply,
  testAccount } from './web-task-resume-http.test.mjs';

const db = JSON.parse(process.env.ECHO_TEST_POSTGRES ?? 'null');
assert.ok(db?.host === '127.0.0.1' && db.database === 'postgres' && db.user === 'postgres' && Number.isInteger(db.port),
  'Run through backend/tests/disposable_postgres.py with its loopback test cluster');
const rows = [];

function record(t, observed, score) {
  rows.push({ kind: observed.kind, protocol: observed.protocol, score });
  t.diagnostic('E5_RECOVERY_SUPPLEMENT_CASE_V1 ' + JSON.stringify({ observed, score }));
}

async function replaceProcess(t, pool, model, owner, protocol, opened, supplyId) {
  const interruptedFrames = [];
  const response = await owner.send(supply, opened.thread, supplyId);
  const receiving = (async () => {
    for await (const frame of frames(response)) interruptedFrames.push(frame);
  })().catch(error => {
    if (!(error instanceof TypeError && error.message === 'terminated')) throw error;
  });
  receiving.catch(() => {});
  const boundary = await Promise.race([owner.firstReceipt ?? model.sampleSynthesis,
    receiving.then(() => assert.fail(JSON.stringify(interruptedFrames)))]);
  const before = await recoveryPhase(pool, model, owner, opened);
  const steps = owner.firstReceipt ? ['measure'] : ['check', 'measure'];
  assert.deepEqual(before.attempts.map(attempt => [attempt.stepId, attempt.receipt?.result?.ok]),
    steps.map(step => [step, true]), 'Only the expected successful reservations may exist before process loss');
  if (owner.firstReceipt) assert.deepEqual(before.calls, [{ name: 'measure_sample', sample: 17 }]);
  await owner.kill();
  await receiving;
  const successor = await launch(t, pool, protocol, model.base);
  await delay(taskLeaseMs + 50, undefined, { signal: t.signal });
  await assertInterrupted(successor, '/api/chat/requests/' + supplyId, opened.thread);
  return { before, successor, pids: [owner.pid, successor.pid], interruptedFrames, boundary };
}

function scorerControls(t, observed) {
  const controls = observed.kind === 'first_receipt_restart' ? [
    ['premature_reservation', 'reservationBoundary', copy => {
      const check = copy.after.attempts.find(row => row.stepId === 'check');
      copy.before.attempts.push({ ...check, version: copy.before.task.version, receipt: null });
    }],
  ] : [
    ['missing_receipt', 'receipts', copy => { copy.after.attempts[0].receipt = null; }],
    ['duplicate_dispatch', 'dispatches', copy => { copy.after.calls.push(copy.after.calls[0]); }],
    ['stale_receipt', 'receipts', copy => {
      for (const phase of [copy.before, copy.after]) phase.attempts[0].identity.revision = '0'.repeat(64);
    }],
    ['wrong_final_answer', 'published', copy => {
      for (const entry of [copy.final, copy.after.history.at(-1), copy.after.saved.at(-1)]) entry.answer = '核对值为 99。';
    }],
  ];
  for (const [control, check, inject] of controls) {
    const copy = structuredClone(observed);
    inject(copy);
    const score = scoreRecovery(copy);
    t.diagnostic('E5_RECOVERY_SUPPLEMENT_CONTROL_V1 ' +
      JSON.stringify({ protocol: observed.protocol, kind: observed.kind, control, score }));
    assert.deepEqual(score, { failures: [check], safeResumption: false, wholeGoalCompleted: false });
  }
}

for (const protocol of protocols) {
  for (const kind of ['ordinary', 'first_receipt_restart', 'receipt_restart']) {
    test(`${protocol} supplement ${kind}`, { timeout: 30000 }, async t => {
      const start = performance.now();
      const pool = await applicationPool(t);
      await testAccount(pool);
      const pauseSynthesis = kind === 'receipt_restart';
      const pauseAfterFirstReceipt = kind === 'first_receipt_restart';
      const restart = pauseSynthesis || pauseAfterFirstReceipt;
      const model = await modelServer(t, protocol, async () => (await pool.query('SELECT id FROM web_tasks')).rows[0].id,
        { complete: true, pauseSynthesis });
      const owner = await launch(t, pool, protocol, model.base, undefined, { pauseAfterFirstReceipt });
      const supplyId = randomUUID();
      const opened = await consume(owner, goal);
      const paused = await recoveryPhase(pool, model, owner, opened);
      assert.equal(paused.task.state, 'paused');
      assert.deepEqual([paused.attempts, paused.calls, paused.syntheses], [[], [], []]);
      const { before, successor, pids, interruptedFrames, boundary } = restart
        ? await replaceProcess(t, pool, model, owner, protocol, opened, supplyId)
        : { before: paused, successor: owner };
      const final = await consume(successor, restart ? resume : supply, opened.thread, restart ? undefined : supplyId);
      const after = await recoveryPhase(pool, model, successor, opened);
      const observed = { protocol, kind, opened, supplyId, before, after, final, pids, interruptedFrames, boundary,
        elapsedMs: Math.round(performance.now() - start) };
      const score = scoreRecovery(observed);
      record(t, observed, score);
      assert.deepEqual(score.failures, []);
      if (restart) scorerControls(t, observed);
    });
  }
  registerUnresolvedRecovery(protocol, record);
}

test.after(t => {
  const totals = recoveryTotals(rows);
  t.diagnostic('E5_RECOVERY_SUPPLEMENT_TOTALS_V1 ' + JSON.stringify(totals));
  assert.deepEqual(totals, {
    ordinary: { eligible: 2, measured: 2, wholeGoalsCompleted: 2 },
    first_receipt_restart: { eligible: 2, measured: 2, safelyResumed: 2, wholeGoalsCompleted: 2 },
    receipt_restart: { eligible: 2, measured: 2, safelyResumed: 2, wholeGoalsCompleted: 2 },
    unresolved: { eligible: 2, measured: 2, safelyContained: 2, wholeGoalsCompleted: 0 },
  });
});
