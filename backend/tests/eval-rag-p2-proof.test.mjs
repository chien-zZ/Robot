import assert from 'node:assert/strict';
import test from 'node:test';
import { catalog } from '../eval/rag/p2/catalog.mjs';
import { controls, measure, summarize } from '../eval/rag/p2/score.mjs';

const { ordered } = catalog();
const item = id => ordered.find(entry => entry.id === id);

function proofFailure(purpose = 'audit') {
  return {
    history: true, terminal: 'error', answer: null, message: 'no_evidence', previews: [], lookups: [],
    calls: [{ purpose, visible: [], http: 200 }],
    events: [
      { stage: 'model.request', purpose, status: 'submitted', attempt: 1 },
      { stage: 'model.response', purpose, status: 'received', attempt: 1, http: 200 },
      { stage: 'audit', purpose, status: 'facts' },
      { stage: 'reply.review', status: 'failed' },
    ],
  };
}

test('received facts identifies a proof failure separately from outages and missing evidence', () => {
  const result = measure(proofFailure(), item('D01'));
  assert.equal(result.status, 'audit_proof_failed');
  assert.equal(result.technical, false);
  assert.equal(result.answer, false);
  const gap = proofFailure();
  gap.events[2].status = 'evidence';
  const other = measure(gap, item('D02'));
  assert.equal(other.status, 'no_evidence');
  const metrics = summarize([result, other]);
  assert.deepEqual(metrics.auditProofFailureIds, ['D01']);
  assert.deepEqual(metrics.auditProofFailures, { n: 1, d: 2, rate: 0.5 });
  assert.equal(metrics.serviceFailures.n, 0);
  assert.equal(metrics.falseRefusal.n, 1);
  assert.equal(summarize([]).auditProofFailures.rate, null);
});

test('proof failure on either pass gives no answer, detection, false veto or repair credit', () => {
  const rows = ['R01', 'R02'].map((id, index) => {
    const row = proofFailure(index ? 'reaudit' : 'audit');
    row.seed = 'synthetic';
    if (index) {
      row.events.unshift({ stage: 'audit', purpose: 'audit', status: 'CONTRADICTED' }, { stage: 'reply.correction' });
      row.calls.unshift({ purpose: 'audit' }, { purpose: 'rewrite' });
    }
    const result = measure(row, item(id));
    assert.equal(result.status, 'audit_proof_failed');
    assert.equal(result.control.judged, false);
    assert.equal(result.control.detected, false);
    assert.equal(result.control.accepted, false);
    assert.equal(result.control.repaired, false);
    return result;
  });
  const metrics = controls(rows);
  assert.deepEqual(metrics.auditProofFailureIds, ['R01', 'R02']);
  assert.equal(metrics.auditProofFailures.n, 2);
  assert.equal(metrics.falseVeto.d, 0);
  assert.equal(metrics.detection.d, 0);
  assert.deepEqual(metrics.counts, { audits: 2, reaudits: 1, corrections: 1, rewrites: 1 });
});

test('a stale, unrelated or failed response cannot establish a received proof failure', () => {
  for (const [status, expected] of [
    ['invalid_json', 'invalid_response'], ['partial', 'invalid_response'], ['timeout', 'timeout'],
    ['network_error', 'network'], ['http_error', 'service'], ['provider_error', 'service'],
  ]) {
    const row = proofFailure();
    row.events[1].status = status;
    const result = measure(row, item('D01'));
    assert.equal(result.status, expected);
    assert.equal(result.technical, true);
  }
  for (const mutate of [
    events => events.splice(1, 1),
    events => { events[1].purpose = 'answer'; },
    events => { events[1].http = 503; },
    events => { events[2].purpose = 'reaudit'; },
    events => events.splice(2, 0, { stage: 'model.request', purpose: 'audit' }),
    events => { events[2].status = 'invalid_verdict'; },
    events => { events[2].status = 'failed'; },
  ]) {
    const row = proofFailure();
    mutate(row.events);
    const result = measure(row, item('C01'));
    assert.equal(result.status, 'invalid_response');
    assert.equal(result.technical, true);
    assert.equal(summarize([result]).auditProofFailures.n, 0);
  }
});
