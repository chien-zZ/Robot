import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { catalog, provenance } from '../eval/rag/p2/catalog.mjs';
import { ledger } from '../eval/rag/p2/ledger.mjs';
import { bounded, caps, pairing, parseTrial, productDrift, targets } from '../eval/rag/p2/numeric.mjs';
import { capture, instrument, observer, replay } from '../eval/rag/p2/numeric-probe.mjs';

const { protect, assessCoverage } = await instrument();
const { installTracing } = await import('../agent-trace.mjs');
const { passageFingerprint } = await import('../knowledge-history.mjs');
const { durableReview } = await import('./knowledge-handoff-fixture.mjs');
const { observeKnowledge, section, sourceList } = await import('../eval/rag/p2/evidence.mjs');
const { fixtureAnswer, guarded } = await import('../eval/rag/p2/transport.mjs');
const { observeEvent } = await import('../eval/rag/p2/web.mjs');
const { smokeConfig } = await import('../eval/rag/p2/smoke.mjs');
const { tmp } = await import('../eval/rag/p2/report.mjs');
const { summarize } = await import('../eval/rag/p2/score.mjs');

test('only the last live revision and exact instrumentation define the trial runtime', () => {
  const implementation = provenance(catalog().labels);
  const prior = { revisions: [{}, { implementation }], scoring: { ...implementation, code: {} } };
  const changes = code => productDrift(prior, { ...implementation, code }, join(import.meta.dirname, '../..'));
  assert.deepEqual(changes(implementation.code), []);
  for (const path of ['backend/web-answer.mjs', 'backend/eval/rag/p2/transport.mjs']) {
    assert.deepEqual(changes({ ...implementation.code, [path]: 'changed' }), [path]);
  }
});

test('only frozen phases, 15/9 diagnostics and binding limits across restarts', () => {
  assert.equal(parseTrial([]).mode, 'check');
  for (const args of [['--before', 'D02'], ['--replay', 'legacy'], ['--batch', '141'], ['--live']]) assert.throws(() => parseTrial(args));
  const cases = catalog().ordered.filter(item => targets.includes(item.id));
  assert.deepEqual(cases.map(item => item.id), targets);
  assert.deepEqual(Object.values(Object.groupBy(cases, item => item.split)).map(group => group.length), [15, 9]);
  assert.equal(caps.before + caps.after, 800);
  mkdirSync(tmp, { recursive: true });
  const path = join(mkdtempSync(join(tmp, 'rag-numeric-test-')), 'journal');
  const open = () => bounded(ledger(path, targets, { phase: 'before', cap: caps.before }), 'before');
  const first = open();
  try {
    first.start('D03');
    first.reserve('D03');
  } finally { first.close(); }
  const resumed = open();
  try {
    resumed.start('D03');
    for (let i = 2; i <= caps.before; i++) assert.equal(resumed.reserve('D03'), i);
    assert.throws(() => resumed.reserve('D03'));
    assert.equal(resumed.snapshot().reservations.length, caps.before);
  } finally { resumed.close(); }
});

test('unsafe synthetic disclosures cannot be saved as audit inputs', () => {
  const observe = observer({ apiKey: 'foreign-secret' }, protect);
  const item = catalog().ordered[0];
  for (const draft of ['Bearer abc', 'foreign-secret', '<think>private', 'system: private']) {
    const call = { purpose: 'audit' };
    assert.throws(() => observe({ item, row: item }, call, { question: item.question, uncitedCandidates: [], draft }, 'trace'));
    assert.equal(call.review, undefined);
  }
  const call = { purpose: 'audit' };
  const row = { question: item.question, calls: [call] };
  const material = { question: item.question, draft: '合成草稿', uncitedCandidates: [], history: ['private'] };
  observe({ row, item }, call, material, 'trace');
  capture('other', material, 'audit', {}, {});
  assert.equal(call.review.verdict, undefined);
  assert.ok(!JSON.stringify(call).includes('private'));
  capture('trace', material, 'audit', { requirements: [{ proof: [{ quote: 'foreign-secret' }] }] }, {});
  assert.equal(row.block, 'diagnostic');
  assert.equal(call.review, undefined);
});

test('serialized privileged messages and reasoning fields never enter synthetic reviews', () => {
  const observe = observer({}, protect);
  const item = catalog().ordered[0];
  const disclosure = [
    '{"role":"system","content":"private"}', '[{"content":"private", "role" : "Developer"}]',
    "{'role': 'system', 'content':'private'}", 'prefix {"reasoning_content":"private"}',
    '{"reasoningDetails":"private"}', '{"reasoning_text":"private"}', 'thinking_content: private',
    '{"analysis":"private"}', '{"type":"reasoning","summary":"private"}', '{"encrypted_content":"private"}',
    '{"system_prompt":"private"}', 'developerInstructions: private', '{"chain_of_thought":"private"}',
    JSON.stringify('{"role":\n"developer", "content":"private"}'),
    String.raw`{\"role\":\"developer\",\"content\":\"private\"}`,
    String.raw`{"role":"\u0073ystem","content":"private"}`,
  ];
  for (const value of disclosure) {
    const call = { purpose: 'audit' };
    const row = { question: item.question, calls: [call] };
    const material = { question: item.question, draft: '合成答复', uncitedCandidates: [] };
    assert.throws(() => observe({ item, row }, call, { ...material, draft: value }, 'trace'), /内容受限/u);
    assert.equal(call.review, undefined);
    observe({ item, row }, call, material, 'trace');
    capture('trace', material, 'audit', { requirements: [{ proof: [{ quote: value }] }] }, {});
    assert.equal(row.block, 'diagnostic');
    assert.equal(call.review, undefined);
    assert.ok(!JSON.stringify(row).includes('private'));
  }
});

for (const protocol of ['chat', 'responses']) {
  for (const id of ['R02', 'D01']) test('paired synthetic audit and replay via ' + protocol + ' ' + id, async t => {
    const item = catalog().ordered.find(entry => entry.id === id);
    const row = { id: item.id, question: item.question, events: [], calls: [], lookups: [] };
    const part = item.passages.find(p => p.key === 'trip.rate');
    const document_id = '1'.repeat(32);
    const citation = { document_id, ordinal: 1, filename: 'trip-internal.md', text: section(part), url: '/v1/documents/' + document_id + '/chunks/1' };
    const ctx = { row, item, mapping: { 'trip.rate': document_id + ':1' } };
    const knowledge = observeKnowledge({
      evidence: async () => ({ citations: [citation], references: [{ document_id, ordinal: 1, fingerprint: passageFingerprint(citation) }] }),
      validateEvidence: async () => true,
    }, () => ctx);
    t.after(await installTracing(() => ({
      start() {}, end() {}, knowledge: () => true,
      begin: async () => ({ id: 'probe', capture: false, secrets: new Set(), pending: Promise.resolve() }),
      write(trace, ...event) {
        observeEvent(row, ...event);
        return async () => {};
      },
    })));
    const config = smokeConfig(protocol);
    config.observeAudit = observer(config, protect);
    const original = globalThis.fetch;
    globalThis.fetch = guarded(config, () => ctx, assert.fail);
    t.after(() => { globalThis.fetch = original; });
    const mode = item.fault ? 'knowledge' : 'model';
    const job = durableReview(t, (...args) => fixtureAnswer(config, row, knowledge, { mode }, ...args));
    await job.ask((item.fault ? '/kb ' : '') + item.question);
    assert.equal(job.saved.length, 1);
    const calls = row.calls.filter(c => c.review);
    assert.deepEqual(calls.map(c => c.purpose), item.fault ? ['audit', 'reaudit'] : ['audit']);
    const last = calls.at(-1).review;
    if (item.fault) assert.equal(calls[0].review.draft, row.seed);
    else assert.deepEqual(last.originalIds, ['S1']);
    assert.equal(last.verdict.requirements[0].answer, last.draft);
    assert.equal(last.verdict.requirements[0].proof[0].quote, part.body);
    assert.equal(last.verdict.issue, undefined);
    for (const call of calls) assert.deepEqual(replay(row, call, sourceList(row), assessCoverage), call.review.observed);
    const summary = { changed: [], splits: {}, results: [{ id, status: 'delivered' }] };
    const compare = () => pairing(summary, [structuredClone(row)], summary, { assessCoverage, sourceList, summarize });
    assert.equal(compare().cases[0].reviews.length, calls.length);
    last.draft = last.verdict.requirements[0].answer = last.draft.replace('480元', '490元');
    assert.throws(compare);
    summary.changed.push('backend/knowledge-calculation.mjs');
    assert.deepEqual(compare().replayMismatch, [id]);
  });
}
