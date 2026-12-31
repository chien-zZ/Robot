import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { catalog, digest, pilot } from '../eval/rag/p2/catalog.mjs';
import { observeKnowledge } from '../eval/rag/p2/evidence.mjs';
import { ledger, validateLedger } from '../eval/rag/p2/ledger.mjs';
import { parse, pilotReady, protect } from '../eval/rag/p2/run.mjs';
import { select } from '../eval/rag/p2/provider.mjs';
import { summarizeRun, tmp } from '../eval/rag/p2/report.mjs';
import { guarded } from '../eval/rag/p2/transport.mjs';
import { measure } from '../eval/rag/p2/score.mjs';

const { ordered } = catalog();
const order = ordered.map(item => item.id);
const pin = { protocol: 'chat' };
const item = ordered[0];
const candidate = { base: 'https://model.invalid', protocol: 'chat', model: 'synthetic' };

function directory() {
  mkdirSync(tmp, { recursive: true });
  return join(mkdtempSync(join(tmp, 'rag-p2-test-')), 'journal');
}

function observation() {
  return { id: item.id, split: item.split, question: item.question, calls: [], lookups: [], events: [], ms: 0,
    terminal: 'error', answer: null, previews: [], history: true };
}

test('offline by default, no input paths, prompts, protocol overrides or implicit live run', () => {
  assert.equal(parse([]).mode, 'check');
  for (const args of [['--live'], ['--batch', '0'], ['--batch', '141'], ['--pilot', 'D02'], ['--smoke', 'live'], ['--replay', './other']]) {
    assert.throws(() => parse(args));
  }
  assert.equal(parse(['--batch', '12']).limit, 12);
  assert.equal(pilotReady([]), false);
  assert.equal(pilotReady(pilot.map(id => ({ id, technical: true }))), false);
  const pool = [{ ...candidate, enabled: false }, { ...candidate, base: 'http://localhost' }, { ...candidate, webSearch: true, protocol: 'responses' }];
  const selected = select({ pool, systemPrompt: 'excluded' });
  assert.equal(selected.candidate.protocol, 'responses');
  assert.equal(Object.hasOwn(selected.candidate, 'webSearch'), false);
  assert.ok(!JSON.stringify(selected).includes('excluded'));
  assert.throws(() => select({ pool: pool.slice(0, 2) }));
  assert.throws(() => select({ pool: [{ ...candidate, base: 'https://model.invalid/?key=x' }] }));
});

test('exclusive durable reservations survive interruption and are reconciled once on replay', () => {
  const folder = directory();
  const first = ledger(folder, order, pin);
  try {
    first.start('D01');
    assert.equal(first.reserve('D01'), 1);
    assert.throws(() => ledger(folder, order, pin));
    assert.throws(() => first.reserve('D02'));
  } finally {
    first.close();
  }
  assert.throws(() => ledger(folder, order, { protocol: 'responses' }));
  const second = ledger(folder, order, pin);
  try {
    assert.deepEqual(second.snapshot().pending.numbers, [1]);
    const start = second.start('D01');
    const number = second.reserve('D01');
    assert.equal(number, 2);
    second.finish({ ...observation(), start, calls: [{ number, purpose: 'answer', visible: [] }],
      readback: { http: 200, status: 'failed', answerHash: digest(null), questionHash: digest(item.question), count: 1, mode: null },
      events: [{ stage: 'model.request', purpose: 'answer', attempt: 1 },
        { stage: 'model.response', status: 'timeout', purpose: 'answer', attempt: 1 }] });
    assert.throws(() => second.start('D01'));
  } finally {
    second.close();
  }
  const replay = ledger(folder, order, null, true);
  try {
    const state = replay.snapshot();
    assert.equal(state.reservations.length, 2);
    assert.deepEqual(state.interrupted[0].numbers, [1]);
    const report = summarizeRun(pin, ordered, state);
    assert.equal(report.complete, false);
    assert.equal(report.unattempted.length, 139);
    assert.equal(report.splits.development.overall.serviceFailures.n, 1);
    assert.equal(report.splits.challenge.overall.recall.rate, null);
    assert.throws(() => replay.start('D77'));
    const changed = structuredClone(state);
    changed.rows[0].readback.answerHash = digest('wrong');
    assert.throws(() => summarizeRun(pin, ordered, changed));
    state.rows[0].id = 'D77';
    assert.throws(() => summarizeRun(pin, ordered, state));
  } finally {
    replay.close();
  }
});

test('pilot, retries and full run share one ceiling, invalid sequence and missing costs fail closed', () => {
  const log = [{ type: 'pin', pin }];
  const event = (id, type, fields) => ({ id, type, time: 1, ...fields });
  const next = (id, number) => event(id, 'reserve', { number });
  for (const id of pilot) {
    log.push(event(id, 'start'));
    const calls = [];
    if (id === 'D01') {
      for (let i = 1; i <= 50; i++) {
        log.push(next(id, i));
        calls.push({ number: i });
      }
      assert.throws(() => validateLedger([...log, next(id, 51)], order, pin));
      assert.throws(() => validateLedger([...log, event(id, 'finish', { row: { id, start: 1, calls: [] } })], order, pin));
    }
    log.push(event(id, 'finish', { row: { id, start: 1, calls } }));
  }
  const id = order[pilot.length];
  log.push(event(id, 'start'));
  for (let i = 51; i <= 800; i++) log.push(next(id, i));
  assert.equal(validateLedger(log, order, pin).reservations.length, 800);
  assert.throws(() => validateLedger([...log, next(id, 801)], order, pin));
  log[3].number = 1;
  assert.throws(() => validateLedger(log, order, pin));
});

test('unknown destinations, tool offers, protocol switches, leaked credentials and forbidden hits cannot spend', async () => {
  const endpoint = candidate.base + '/chat/completions';
  const payload = { model: candidate.model, messages: [{ role: 'user', content: item.question }] };
  const secret = 'synthetic-key-for-tests';
  const forbidden = item.passages.find(part => item.forbidden.includes(part.key));
  const cases = [
    ['http://127.0.0.1:9999/api/login', payload], [endpoint + '?override', payload], [candidate.base + '/responses', payload],
    [endpoint, { ...payload, web_search_options: {} }], [endpoint, { ...payload, include: ['web_search_call.results'] }],
    [endpoint, { ...payload, tools: [{ type: 'web_search' }] }], [endpoint, { ...payload, tools: [{ type: 'function', function: { name: 'read_url' } }] }],
    [endpoint, { ...payload, model: 'other' }], [endpoint, { ...payload, other: secret }], [endpoint, { ...payload, other: forbidden.body }],
  ];
  for (const [url, input] of cases) {
    const row = observation();
    row.events.push({ stage: 'model.request', purpose: 'answer' });
    let reservations = 0;
    const campaign = { reserve() { reservations++; throw Error(); } };
    const send = guarded({ candidate, apiKey: secret, campaign }, () => ({ row, item }), assert.fail);
    await assert.rejects(send(url, { method: 'POST', redirect: 'error', body: JSON.stringify(input), signal: new AbortController().signal }));
    assert.equal(reservations, 0);
    assert.ok(row.block);
  }
  assert.equal(protect({ answer: 'Bearer abc123' }, secret).answer, null);
  assert.equal(protect({ answer: secret }, secret).block, 'secret');
});

test('wrong reader scope, stale versions and forbidden evidence are blocked at retrieval', async () => {
  const data = { citations: [{}], references: [{ document_id: 'doc', ordinal: 1 }] };
  for (const [scope, key, expected] of [
    ['其他问题', 'trip.rate', 'scope'], [item.question, 'trip.rate', 'version'], [item.question, item.forbidden[0], 'acl'],
  ]) {
    const row = observation();
    const worker = observeKnowledge({ evidence: async () => data }, () => ({ item, row, mapping: { [key]: 'doc:1' } }));
    await assert.rejects(worker.evidence(item.question, scope));
    assert.equal(row.block, expected);
    assert.equal(row.lookups.flatMap(l => l.hits).length, 0);
  }
});

test('conflict, clarification, budget, service, malformed response and missing evidence remain distinct', () => {
  for (const [stage, status, expected] of [
    ['audit', 'conflict', 'conflict'], ['audit', 'evidence', 'no_evidence'], ['model.budget', 'exhausted', 'budget'],
    ['model.response', 'http_error', 'service'], ['model.response', 'invalid_json', 'invalid_response'],
    ['knowledge.validation', 'revoked', 'acl'], ['model.response', 'refused', 'refusal'],
  ]) {
    const result = measure({ ...observation(), events: [{ stage, status }] }, item);
    assert.equal(result.status, expected);
  }
  const row = { ...observation(), terminal: 'done', answer: '请补充以下信息后再查询：城市。' };
  assert.equal(measure(row, item).status, 'clarify');
  assert.equal(measure({ ...row, history: false }, item).status, 'history');
});
