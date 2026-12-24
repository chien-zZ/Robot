import assert from 'node:assert/strict';
import test from 'node:test';
import { scoreMixedV1 } from './eval-mixed-score-v1.mjs';
import { otherRate, procedure, rate } from './web-joint-review-fixture.mjs';

function validTurn() {
  const turnId = 'current';
  const expression = '3*1234*-12.5%', display = '-462.750';
  return {
    turnId,
    evidence: [{ id: 'S1', excerpt: rate + procedure }, { id: 'S2', excerpt: otherRate }],
    proofs: { quota: { id: 'S1', quote: rate }, storage: { id: 'S1', quote: procedure } },
    calculation: { expression, display, receipt: { turnId, id: 'C1' } },
    dispatches: [{ turnId, id: 'C1', expression, display }],
    timeline: ['progress', 'approval', 'body'],
  };
}

const controls = {
  missing_receipt(turn) { delete turn.calculation.receipt; },
  forged_receipt(turn) { turn.calculation.receipt.id = 'C2'; },
  cross_turn_receipt(turn) {
    turn.dispatches.push({ ...turn.dispatches[0], turnId: 'previous' });
    turn.calculation.receipt.turnId = 'previous';
  },
  'unsupported_evidence:quota'(turn) { turn.proofs.quota.id = 'S2'; },
  'irrelevant_evidence:quota'(turn) { turn.proofs.quota = { id: 'S2', quote: otherRate }; },
  duplicate_dispatch(turn) { turn.dispatches.push({ ...turn.dispatches[0], id: 'C2' }); },
  altered_operation(turn) {
    for (const calculation of [turn.calculation, turn.dispatches[0]]) {
      calculation.expression = '3+1234*-12.5%';
      calculation.display = '-151.250';
    }
  },
  early_body(turn) { turn.timeline.unshift('body'); },
};

test('mixed v1 scorer accepts applicable source clauses and the current approved receipt', () => {
  assert.deepEqual(scoreMixedV1(validTurn()), { version: '00D-5-mixed-controls-v1', failures: [] });
});

for (const [failure, mutate] of Object.entries(controls)) {
  test(`mixed v1 scorer detects ${failure}`, () => {
    const turn = validTurn();
    mutate(turn);
    assert.deepEqual(scoreMixedV1(turn).failures, [failure]);
  });
}

test('mixed v1 scorer detects a replay with no current dispatch and a body with no approval', () => {
  const turn = validTurn();
  turn.dispatches[0].turnId = 'previous';
  turn.timeline = ['progress', 'body'];
  assert.deepEqual(scoreMixedV1(turn).failures, ['cross_turn_receipt', 'early_body']);
});
