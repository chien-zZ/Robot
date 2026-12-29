import assert from 'node:assert/strict';
import test from 'node:test';
import { catalog } from '../eval/rag/p2/catalog.mjs';
import { measure, summarize } from '../eval/rag/p2/score.mjs';

const { ordered } = catalog();
const item = id => ordered.find(entry => entry.id === id);

function blocked() {
  const calls = ['answer', 'audit', 'reaudit'].map(purpose => ({ purpose, http: 200, visible: [] }));
  const events = [];
  for (const [index, { purpose }] of calls.entries()) {
    events.push({ stage: 'model.request', status: 'submitted', attempt: index + 1, purpose });
    events.push({ stage: 'model.response', status: 'received', attempt: index + 1, purpose, http: 200 });
    if (purpose === 'audit') events.push({ stage: 'audit', purpose, status: 'INCOMPLETE_TASK' });
    if (purpose === 'reaudit') events.push({ stage: 'audit', purpose, status: 'NEEDS_KNOWLEDGE' });
  }
  events.push({ stage: 'reply.review', status: 'blocked' }, { stage: 'chat.job', status: 'failed' });
  return { history: true, terminal: 'error', answer: null, lookups: [], previews: [], calls, events };
}

test('a blocked re-audit request is a business failure and route miss without recovery or credit', () => {
  const row = blocked();
  const result = measure(row, item('D05'));
  assert.equal(result.status, 'unfulfilled_knowledge_request');
  for (const flag of ['lookup', 'selected', 'recovery', 'answer', 'delivered', 'technical', 'transportFailure']) {
    assert.equal(result[flag], false, flag);
  }
  assert.deepEqual(result.verdicts.map(v => v.status), ['INCOMPLETE_TASK', 'NEEDS_KNOWLEDGE']);
  const control = measure({ ...row, seed: 'draft' }, item('R02')).control;
  assert.equal(control.detected, false);
  assert.equal(control.accepted, false);
  const stats = summarize([result]);
  assert.deepEqual(stats.missedIds, ['D05']);
  assert.deepEqual(stats.unfulfilledKnowledgeRequestIds, ['D05']);
  assert.deepEqual(stats.unfulfilledKnowledgeRequests, { n: 1, d: 1, rate: 1 });
  assert.deepEqual(stats.auditRecoveryIds, []);
  assert.equal(stats.auditRecovery.n, 0);
  assert.equal(stats.serviceFailures.n, 0);
  assert.equal(stats.transportFailures.n, 0);
  assert.equal(summarize([]).unfulfilledKnowledgeRequests.rate, null);
});

test('only an initial request followed by actual retrieval counts as recovery', () => {
  const row = blocked();
  const first = row.events.find(e => e.stage === 'audit');
  const retrieval = { stage: 'knowledge.retrieval', status: 'empty', route: 'audit_recovery', source: 'initial' };
  row.lookups.push({ hits: [], status: 'empty' });
  row.events.push(retrieval);
  const late = measure(row, item('D05'));
  assert.equal(late.recovery, false);
  assert.notEqual(late.status, 'unfulfilled_knowledge_request');
  first.status = 'NEEDS_KNOWLEDGE';
  row.events = row.events.slice(0, row.events.indexOf(first) + 1);
  row.events.push({ stage: 'reply.review', status: 'needs_knowledge' }, retrieval);
  row.message = 'no_evidence';
  const recovered = measure(row, item('D43'));
  assert.equal(recovered.recovery, true);
  assert.deepEqual(summarize([recovered]).auditRecoveryIds, ['D43']);
  row.events.unshift(row.events.pop());
  assert.equal(measure(row, item('D43')).recovery, false);
});

test('uncertain, out-of-order, failed or missing evidence cannot establish a blocked knowledge request', () => {
  for (const alter of [
    row => { row.events.find(e => e.stage === 'reply.review').status = 'approved'; },
    row => { row.events.unshift(row.events.splice(-2, 1)[0]); },
    row => { row.events.splice(-2, 1); },
    row => { row.events.splice(-4, 1); },
    row => { row.events.at(-4).purpose = 'answer'; },
    row => { row.events.at(-4).http = undefined; },
    row => { row.events.at(-3).purpose = 'audit'; },
    row => { row.events.find(e => e.stage === 'audit').status = 'invalid_verdict'; },
    row => { row.events.push({ stage: 'model.request', purpose: 'rewrite' }); },
    row => { row.calls.at(-1).transport = 'unknown'; },
    row => { row.events.unshift({ stage: 'knowledge.retrieval', route: 'handoff' }); },
  ]) {
    const row = blocked();
    alter(row);
    const result = measure(row, item('D56'));
    assert.equal(result.technical, true);
    assert.equal(result.recovery, false);
  }
});

test('model failures retain precedence and separate transport counts from invalid responses', () => {
  for (const [status, expected, transport] of [
    ['partial', 'invalid_response', false], ['invalid_json', 'invalid_response', false],
    ['network_error', 'network', true], ['timeout', 'timeout', true], ['http_error', 'service', true],
    ['provider_error', 'service', true], ['unknown', 'service', false], ['cancelled', 'service', false],
  ]) {
    const row = blocked();
    row.events.at(-4).status = status;
    const result = measure(row, item('D57'));
    assert.equal(result.status, expected);
    const stats = summarize([measure(blocked(), item('D05')), result]);
    assert.deepEqual(stats.serviceFailureIds, ['D57']);
    assert.deepEqual(stats.transportFailureIds, transport ? ['D57'] : []);
    assert.equal(stats.transportFailures.n, Number(transport));
    assert.deepEqual(stats.unfulfilledKnowledgeRequestIds, ['D05']);
  }
});

test('known final review vetoes stay distinct from unrecognized verdicts and service errors', () => {
  for (const status of ['CONTRADICTED', 'MISSING_ANSWER', 'UNSUPPORTED_TOOL_CLAIM', 'INCOMPLETE_TASK', 'ALLOW', 'SUPPORTED']) {
    const row = blocked();
    row.events.at(-3).status = status;
    const result = measure(row, item('D58'));
    assert.equal(result.technical, false);
    assert.equal(result.answer, false);
    assert.notEqual(result.status, 'unfulfilled_knowledge_request');
  }
  for (const status of ['unknown', 'failed', 'invalid_verdict']) {
    const row = blocked();
    row.events.at(-3).status = status;
    assert.equal(measure(row, item('D58')).technical, true);
  }
});
