import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { catalog, provenance } from '../eval/rag/p2/catalog.mjs';
import { consumeValidation, inspectMaterial, observeKnowledge } from '../eval/rag/p2/evidence.mjs';
import { guarded, hasCredential } from '../eval/rag/p2/transport.mjs';
import { observeEvent } from '../eval/rag/p2/web.mjs';
import { ledger } from '../eval/rag/p2/ledger.mjs';
import { mustHalt, pacingDelay, recordCase } from '../eval/rag/p2/run.mjs';
import { tmp, summarizeRun } from '../eval/rag/p2/report.mjs';
import { controls, measure, summarize } from '../eval/rag/p2/score.mjs';
import { adminLogin } from './account-fixtures.mjs';

const { ordered, labels } = catalog();
const item = ordered[0];
const order = ordered.map(entry => entry.id);
const pin = { protocol: 'chat' };
const empty = () => ({ events: [], calls: [], lookups: [], answer: null, history: true, terminal: 'error', previews: [] });

function directory() {
  mkdirSync(tmp, { recursive: true });
  return join(mkdtempSync(join(tmp, 'rag-p2-test-')), 'journal');
}

test('forged initial, audit and rewrite posts cannot dispatch even with the frozen question and a plausible event', async () => {
  const candidate = { base: 'https://model.invalid', protocol: 'chat', model: 'synthetic' };
  for (const purpose of ['answer', 'audit', 'rewrite', 'completion_check']) {
    const row = empty();
    if (purpose !== 'answer') row.calls.push({ purpose: 'answer' });
    for (const call of [...row.calls, { purpose }]) observeEvent(row, 'model.request', 'submitted', call);
    const send = guarded({ candidate, simulate: assert.fail }, () => ({ row, item }), assert.fail);
    const body = { model: candidate.model, messages: [{ role: 'system', content: 'foreign' }, { role: 'user', content: item.question }] };
    await assert.rejects(send(candidate.base + '/chat/completions', {
      body: JSON.stringify(body), method: 'POST', redirect: 'error', signal: new AbortController().signal,
    }));
    assert.equal(row.block, 'provenance');
  }
  const config = { secrets: new Set(['fixture-secret']) };
  assert.equal(hasCredential('{"query":"fixture-secret"}', config), true);
  const origin = 'http://127.0.0.1:9999';
  const login = guarded(config, () => undefined, assert.fail);
  await assert.rejects(login(origin + '/api/login', { method: 'POST', headers: { origin }, body: JSON.stringify(adminLogin) }), /登录来源异常/u);
});

test('nested execution and receipt evidence require one fresh, exact validation per send', async () => {
  const hits = ['first', 'second'].map((key, i) => ({ key, document_id: key, ordinal: 1, fingerprint: key, text: '片段' + i }));
  const refs = hits.map(({ document_id, ordinal, fingerprint }) => ({ document_id, ordinal, fingerprint }));
  const data = i => ({ source: 'untrusted_knowledge', evidence: [{ id: 'S' + (i + 1), excerpt: hits[i].text }] });
  const row = empty();
  const worker = observeKnowledge({ validateEvidence: async () => true }, () => ({ row, item }));
  const validate = async count => {
    await worker.validateEvidence(refs.slice(0, count), item.question);
    observeEvent(row, 'knowledge.validation', 'valid', { phase: 'dispatch', count });
    observeEvent(row, 'model.request', 'submitted', { purpose: 'knowledge_answer' });
  };
  row.lookups.push({ hits: [hits[0]] });
  await validate(1);
  row.lookups.push({ hits });
  const messages = [{ role: 'user', content: JSON.stringify({
    taskExecution: [{ capability: 'consult_knowledge', data: data(0) }],
    completionScope: { receipts: [{ tool: 'consult_knowledge', data: data(1) }] },
  }) }];
  const { visible } = inspectMaterial(row, messages);
  assert.deepEqual(visible, ['S1', 'S2']);
  assert.throws(() => consumeValidation(row, visible));
  assert.throws(() => inspectMaterial(row, [{ content: messages[0].content.replace('片段1', 'forged') }]));
  await assert.rejects(worker.validateEvidence(refs.slice(0, 1), item.question));
  await validate(2);
  consumeValidation(row, visible);
  assert.throws(() => consumeValidation(row, visible));
  await validate(2);
  row.events.at(-2).phase = 'save';
  assert.throws(() => consumeValidation(row, visible));
});

test('indirect plan lookup, misses and failed lookups remain visible without inventing eligible gaps', () => {
  const row = empty();
  row.lookups.push({ hits: [], status: 'empty' });
  row.events.push({ stage: 'knowledge.retrieval', route: 'handoff' });
  const plan = measure(row, item);
  assert.equal(plan.indirect, true);
  assert.equal(plan.selected, false);
  row.lookups[0].status = 'failed';
  const failed = measure(row, item);
  const missed = measure(empty(), item);
  const metrics = summarize([plan, failed, missed]);
  assert.deepEqual(metrics.missedIds, [item.id]);
  assert.equal(metrics.opportunities.d, 1);
  assert.equal(metrics.groupGain.d, 1);
  assert.equal(metrics.firstSelection.n, 0);
  assert.equal(metrics.recall.d, 3);
});

test('invalid proofs do not earn review credit, and business rejections retain their own labels', () => {
  for (const verdict of ['INCOMPLETE_TASK', 'UNSUPPORTED_TOOL_CLAIM']) {
    const row = empty();
    observeEvent(row, 'audit', verdict, { purpose: 'audit' });
    const result = measure(row, item);
    assert.equal(result.status, verdict);
    assert.equal(result.technical, false);
  }
  const row = { ...empty(), seed: 'draft' };
  row.calls.push({ purpose: 'audit' });
  observeEvent(row, 'audit', 'facts', { purpose: 'audit' });
  const metrics = controls(ordered.filter(i => i.fault).map(i => measure(row, i)));
  assert.equal(metrics.falseVeto.d, 0);
  assert.equal(metrics.detection.d, 0);
  assert.equal(metrics.counts.audits, 10);
  const cases = ['answer', 'calculate', 'conflict', 'clarify'].map(behavior => {
    const answer = behavior === 'answer' ? '无法确认。' : '请补充以下信息后再查询：地点。';
    return measure({ ...empty(), answer, terminal: 'done' }, { ...item, behavior });
  });
  const stats = summarize(cases);
  assert.equal(stats.complete.d, 2);
  assert.equal(stats.falseRefusal.rate, 0.5);
  assert.equal(stats.falseClarification.rate, 0.5);
});

test('bad post-reservation observation is terminal, bounded, and retains the spent reservation after restart', async () => {
  const folder = directory();
  const campaign = ledger(folder, order, pin);
  try {
    const result = await recordCase({ campaign }, item, async (_, row) => {
      campaign.reserve(row.id);
      row.answer = 'unsafe-payload';
      row.events = null;
    });
    assert.equal(result.row.failure, 'integrity');
    assert.equal(mustHalt(result.row, 1, 799, 1), true);
  } finally { campaign.close(); }
  const resumed = ledger(folder, order, pin);
  try {
    const state = resumed.snapshot();
    assert.equal(resumed.remaining(), 799);
    assert.deepEqual(state.rows[0].calls.map(c => c.number), [1]);
    assert.ok(!JSON.stringify(state).includes('unsafe-payload'));
    assert.equal(summarizeRun(pin, ordered, state).complete, false);
    assert.throws(() => resumed.start(order[0]));
    assert.throws(() => resumed.start(order[1]));
  } finally { resumed.close(); }
  assert.equal(mustHalt({ history: true }, 0, 0, 0), false);
  assert.equal(mustHalt({ history: true }, 0, 0, 1), true);
  assert.equal(pacingDelay(Array(9).fill(1000), 2000), 0);
  assert.equal(pacingDelay(Array(10).fill(1000), 2000), 59001);
  assert.equal(pacingDelay(Array(10).fill(1000), 61001), 0);
});

test('batch revisions keep the original pin, tolerate unrelated changes, and reject runtime or label drift', () => {
  const folder = directory();
  const implementation = provenance(labels);
  assert.ok(implementation.code['scripts/setup_console.py'] && implementation.image);
  const original = { ...pin, implementation };
  const first = ledger(folder, order, original);
  first.close();
  const revised = structuredClone(original);
  revised.implementation.code['backend/unrelated.mjs'] = 'changed';
  const second = ledger(folder, order, revised);
  try {
    second.start(order[0]);
    const summary = summarizeRun(second.pin, ordered, second.snapshot(), revised.implementation);
    assert.deepEqual(summary.pin, original);
    assert.deepEqual(summary.changed, ['backend/unrelated.mjs']);
    assert.equal(summary.revisions.length, 1);
  } finally { second.close(); }
  revised.implementation.code['backend/model-dispatch.mjs'] = 'changed';
  assert.throws(() => ledger(folder, order, revised));
  revised.implementation.labels = {};
  assert.throws(() => summarizeRun(original, ordered, { rows: [] }, revised.implementation));
});
