import { deliveryPacket, knowledgeProof } from './review-packets.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { installTracing } from '../agent-trace.mjs';
import { passageFingerprint } from '../knowledge-history.mjs';
import { durableReview, packet } from './knowledge-handoff-fixture.mjs';
import { catalog, seed } from '../eval/rag/p2/catalog.mjs';
import { observeKnowledge, section, sourceList } from '../eval/rag/p2/evidence.mjs';
import { guarded, chatBody, fixtureAnswer } from '../eval/rag/p2/transport.mjs';
import { citationReview, previews } from '../eval/rag/p2/citations.mjs';
import { controls, measure, summarize, validateRow } from '../eval/rag/p2/score.mjs';
import { smokeConfig } from '../eval/rag/p2/smoke.mjs';
import { observeEvent } from '../eval/rag/p2/web.mjs';

const { ordered } = catalog();
const byId = id => ordered.find(item => item.id === id);
const origin = 'http://127.0.0.1:9999';
const item = byId('D01');
const part = key => item.passages.find(p => p.key === key);

function testAnswer(t, config, ctx, knowledge, reply) {
  const original = globalThis.fetch;
  const send = guarded(config, () => ctx, assert.fail);
  globalThis.fetch = send;
  t.after(() => { globalThis.fetch = original; });
  return (...args) => fixtureAnswer(config, ctx.row, knowledge, reply, ...args);
}

function hit(key = 'trip.rate', ordinal = 1) {
  const entry = { document_id: 'a'.repeat(32), ordinal, filename: key.split('.')[0] + '-internal.md', text: section(part(key)) };
  return { ...entry, key, fingerprint: passageFingerprint(entry) };
}

function observation(source = hit()) {
  const lookup = { query: item.question, scope: item.question, status: 'matched', hits: [source] };
  return { id: item.id, split: item.split, question: item.question, lookups: [lookup], calls: [{ visible: ['S1'] }], events: [],
    origin, history: true, terminal: 'done', ms: 1, previews: [{ http: 200, fingerprint: source.fingerprint, excerpt: source.text }],
    answer: part('trip.rate').body + '[1]\n\n资料来源\n[1] [' + source.filename + ' · 第 1 段](' + origin +
      '/?citation=' + source.document_id + ':1&start=0&end=' + source.text.length + ')' };
}

test('frozen coverage, real questions only and matched pairs with distinct defects', () => {
  assert.deepEqual(['development', 'held-out', 'challenge', 'control'].map(s => ordered.filter(i => i.split === s).length), [80, 40, 10, 10]);
  const controls = ordered.filter(i => i.fault);
  assert.equal(controls.filter(i => i.fault === 'correct').length, 4);
  for (const entry of ordered) {
    if (!entry.fault) {
      assert.deepEqual(chatBody({ item: entry, requestId: 'uuid' }), { lifecycle: 'durable', requestId: 'uuid', question: entry.question });
      assert.equal(entry.probe, undefined);
    } else {
      const sources = item.passages.map((p, index) => ({ key: p.key, id: 'S' + (index + 1) }));
      const good = controls.find(i => i.pair === entry.pair && i.fault === 'correct');
      assert.equal(good.question, byId(entry.pair).question);
      assert.equal(seed(good, sources) === seed(entry, sources), entry.fault === 'correct');
    }
  }
});

for (const protocol of ['chat', 'responses']) {
  for (const id of ['D01', 'R02']) {
    test('non-billable production responder, audit and correction ' + protocol + ' ' + id, async t => {
      const entry = byId(id);
      const row = { id, split: entry.split, calls: [], events: [], lookups: [], question: entry.question, origin };
      const data = hit();
      const { document_id, ordinal, fingerprint } = data;
      const ctx = { item: entry, row, mapping: { 'trip.rate': document_id + ':1' } };
      const config = smokeConfig(protocol);
      const knowledge = observeKnowledge({
        evidence: async () => ({
          references: [{ document_id, ordinal, fingerprint }],
          citations: [{ ...data, url: '/v1/documents/' + document_id + '/chunks/1' }],
        }),
        validateEvidence: async () => true,
      }, () => ctx);
      t.after(await installTracing(() => ({
        start() {}, end() {}, knowledge: () => true,
        begin: async () => ({ id: 'smoke', capture: false, secrets: new Set(), pending: Promise.resolve() }),
        write(trace, stage, status, detail, payload) {
          observeEvent(row, stage, status, detail, payload);
          return async () => {};
        },
      })));
      const reply = { mode: entry.fault ? 'knowledge' : 'model', citationOrigin: origin };
      const answer = testAnswer(t, config, ctx, knowledge, reply);
      const job = durableReview(t, answer);
      await job.ask((entry.fault ? '/kb ' : '') + entry.question);
      assert.equal(row.block, undefined);
      assert.equal(job.saved.length, 1);
      Object.assign(row, { ms: 1, answer: job.saved[0][1], terminal: 'done', history: true });
      row.previews = await previews(row, async () => Response.json(data));
      validateRow(row, entry, false);
      const result = measure(row, entry);
      assert.equal(result.citation.exact, true);
      assert.equal(result.citation.complete, true);
      if (entry.fault) {
        assert.equal(result.control.repaired, true);
        assert.deepEqual(controls([result]).counts, { audits: 1, reaudits: 1, corrections: 1, rewrites: 1 });
      } else assert.equal(result.selected, true);
      assert.ok(row.events.some(e => e.stage === 'knowledge.validation' && e.phase === 'dispatch'));
    });
  }
}

for (const id of ['D77', 'D74']) {
  test('ordinary production prompt and audited ' + id + ' stay on the guarded transport', async t => {
    const entry = byId(id);
    const row = { id, events: [], calls: [], lookups: [] };
    const config = smokeConfig();
    t.after(await installTracing(() => ({
      start() {}, end() {},
      begin: async () => ({ id, capture: false, secrets: new Set(), pending: Promise.resolve() }),
      write(trace, ...event) {
        observeEvent(row, ...event);
        return async () => {};
      },
    })));
    config.simulate = (_, body, material, call) => {
      const send = (text, calls = []) => packet('chat', text, calls, { stream: call.stream });
      if (call.purpose === 'audit') return send(deliveryPacket(material));
      if (id === 'D77') return send('我今日需要请假，敬请批准。');
      if (row.calls.length === 1) return send('', [{ id: 'clock', name: 'get_current_time', args: '{}' }]);
      return send(JSON.parse(body.messages.at(-1).content).data.dateTime);
    };
    const knowledge = { evidence: assert.fail, validateEvidence: assert.fail };
    const job = durableReview(t, testAnswer(t, config, { row, item: entry }, knowledge, { mode: 'model', citationOrigin: origin }));
    await job.ask(entry.question);
    assert.equal(row.block, undefined);
    assert.equal(job.saved.length, 1);
    assert.equal(row.calls.at(-1).purpose, 'audit');
    assert.equal(row.calls.length, id === 'D77' ? 2 : 3);
  });
}

test('production audit recovery and scoped supplement preserve duplicate ranks and expose only fresh evidence once', async t => {
  const entry = byId('D23');
  const row = { id: entry.id, question: entry.question, split: entry.split, origin, calls: [], events: [], lookups: [] };
  const hits = [hit(), hit('trip.receipt', 2)];
  const mapping = Object.fromEntries(hits.map(h => [h.key, h.document_id + ':' + h.ordinal]));
  const ctx = { item: entry, row, mapping };
  const knowledge = observeKnowledge({
    async evidence(query) {
      const found = query === entry.question ? hits.slice(0, 1) : hits;
      return {
        citations: found.map(h => ({ ...h, url: '/v1/documents/' + h.document_id + '/chunks/' + h.ordinal })),
        references: found.map(({ document_id, ordinal, fingerprint }) => ({ document_id, ordinal, fingerprint })),
      };
    },
    validateEvidence: async () => true,
  }, () => ctx);
  t.after(await installTracing(() => ({
    start() {}, end() {}, knowledge: () => true,
    begin: async () => ({ id: 'recovery', capture: false, secrets: new Set(), pending: Promise.resolve() }),
    write(trace, stage, status, detail, payload) {
      observeEvent(row, stage, status, detail, payload);
      return async () => {};
    },
  })));
  const requirements = hits.map((source, i) => {
    const id = 'S' + (i + 1), quote = part(source.key).body;
    return { fact: ['上限', '凭据'][i], status: 'SUPPORTED', answer: quote + '[' + id + ']', proof: [{ id, quote }] };
  });
  const config = smokeConfig();
  config.simulate = (_, body, material, call) => {
    const send = text => packet('chat', text, [], { stream: call.stream });
    if (call.purpose === 'answer') return send('尚不清楚。');
    if (call.purpose === 'audit' && !material.uncitedCandidates) return send(deliveryPacket(material, 'NEEDS_KNOWLEDGE'));
    if (call.purpose === 'knowledge_answer') return send(requirements[0].answer);
    if (call.purpose === 'rewrite') return send(requirements.map(r => r.answer).join('\n'));
    const final = call.purpose === 'reaudit';
    return send(JSON.stringify(knowledgeProof({ policy: 'PASS', evidence: final ? 'SUPPORTED' : 'INSUFFICIENT_EVIDENCE',
      issue: final ? '' : '缺凭据', query: final ? '' : '报销凭据', needsSearch: !final, sourceIds: final ? ['S1', 'S2'] : ['S1'],
      requirements: final ? requirements : [requirements[0], { fact: '凭据', status: 'MISSING_EVIDENCE', proof: [] }] })));
  };
  const job = durableReview(t, testAnswer(t, config, ctx, knowledge, { mode: 'model', citationOrigin: origin }));
  await job.ask(entry.question);
  Object.assign(row, { terminal: 'done', answer: job.saved[0][1], ms: 1, history: true });
  row.previews = await previews(row, async path => Response.json(hits[path.includes(':1&') ? 0 : 1]));
  validateRow(row, entry, false);
  const result = measure(row, entry);
  assert.equal(result.recovery, true);
  assert.deepEqual(result.repeats, ['trip.rate']);
  assert.deepEqual(result.recovered, [['trip.receipt']]);
  assert.deepEqual(row.calls.find(c => c.purpose === 'rewrite').visible, ['S2', 'S1']);
  assert.equal(result.citation.complete, true);
});

test('integrity rejects orphan markers, bad origins, version, span, missing preview and absent exposure', () => {
  const good = observation();
  assert.equal(citationReview(good, item).gold, 1);
  for (const mutate of [
    r => { r.answer = r.answer.replace('[1]', '[2]'); },
    r => { r.answer = r.answer.replace(origin, 'https://other.invalid'); },
    r => { r.answer = r.answer.replace('start=0', 'start=1'); },
    r => { r.answer = r.answer.replace('trip-internal.md', 'different.md'); },
    r => { r.previews[0].http = 403; },
    r => { r.previews[0].fingerprint = 'wrong'; },
    r => { r.previews = []; },
    r => { r.calls = []; },
  ]) {
    const row = structuredClone(good);
    mutate(row);
    assert.equal(citationReview(row, item).integrity, 0);
  }
  const unrelated = citationReview(observation(hit('rail.seat')), item);
  assert.equal(unrelated.integrity, 1);
  assert.equal(unrelated.gold, 0);
  assert.equal(unrelated.complete, false);
});

test('an intact gold link does not establish numbers, units, extra claims or paraphrases', () => {
  for (const [before, after, expected] of [
    ['480元', '4800元', 'quantity_mismatch'], ['480元', '480公斤', 'quantity_mismatch'],
    ['每晚', '每月', 'unknown'], ['[1]', '[1]还要签字。', 'uncited'],
  ]) {
    const row = observation();
    row.answer = row.answer.replace(before, after);
    const review = citationReview(row, item);
    assert.equal(review.gold, 1);
    assert.equal(review.exact, false);
    assert.equal(review.claims.at(-1).support, expected);
  }
});

test('spaced markers attach jointly and trailing or citation-free sentences split independently', () => {
  const row = observation();
  row.answer = row.answer.replace('[1]', '[1] [2]。另有条件。还需证明。');
  const { claims } = citationReview(row, item);
  assert.deepEqual(claims.map(c => c.numbers), [[1, 2], [], []]);
  assert.deepEqual(claims.slice(1).map(c => c.statement), ['另有条件', '还需证明']);
  assert.equal(citationReview({ ...row, answer: '第一句。第二句！第三句。' }, item).claims.length, 3);
});

test('frozen quantities keep units and unknown conversions are not contradictions', () => {
  for (const [source, text, expected] of [
    ['每盘250毫升', '每盘250株', 'quantity_mismatch'], ['每架18盘', '每架18公斤', 'quantity_mismatch'],
    ['单程80公里', '单程80公斤', 'quantity_mismatch'], ['限住六周', '限住6周', 'unknown'],
    ['限住6周', '限住42天', 'unknown'], ['限住6周', '限住六周', 'unknown'],
  ]) {
    const data = { ...hit(), text: '# 原文\n' + source };
    data.fingerprint = passageFingerprint(data);
    const row = observation(data);
    row.answer = row.answer.replace(part('trip.rate').body, text);
    assert.equal(citationReview(row, item).claims[0].support, expected);
  }
});

test('actual lookup, opportunity and novel group gain have independent denominators', () => {
  const row = observation();
  row.events = [{ stage: 'audit', purpose: 'audit', status: 'NEEDS_KNOWLEDGE' }, { stage: 'knowledge.retrieval', route: 'audit_recovery' }];
  row.lookups.push({ hits: [hit(), hit('trip.receipt', 2)] });
  const gained = measure(row, byId('D23'));
  assert.equal(gained.recovery, true);
  assert.deepEqual(gained.repeats, ['trip.rate']);
  assert.deepEqual(gained.novel, ['trip.receipt']);
  assert.equal(gained.citation.complete, false);
  const missed = measure({ ...row, lookups: [], events: [{ stage: 'model.request', tools: ['consult_knowledge'] }] }, item);
  const spurious = measure(row, byId('D77'));
  const metrics = summarize([missed, gained, spurious]);
  assert.equal(metrics.precision.rate, 0.5);
  assert.equal(metrics.recall.rate, 0.5);
  assert.equal(metrics.auditRecovery.rate, 0.5);
  assert.equal(metrics.groupGain.rate, 1);
  assert.equal(metrics.firstSelection.n, 0);
  assert.equal(summarize([missed]).groupGain.rate, null);
  assert.equal(summarize([missed]).triggers.rate, 0);
});

test('audit outages never score as a successful detection or false veto', () => {
  const row = { ...observation(), answer: null, terminal: 'error', seed: 'controlled' };
  row.events = [{ stage: 'model.response', status: 'network_error' }, { stage: 'audit', status: 'failed' }];
  const result = measure(row, byId('R02'));
  assert.equal(result.technical, true);
  assert.equal(result.control.detected, false);
  assert.equal(controls([result]).detection.rate, null);
  assert.equal(controls([result]).judged.rate, 0);
  assert.equal(sourceList(row).length, 1);
});
