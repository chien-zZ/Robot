import assert from 'node:assert/strict';
import test from 'node:test';
import { installTracing, modelPost, record, traced } from '../agent-trace.mjs';
import { answerFromKnowledge, createKnowledgeSession, KnowledgeRejected, KnowledgeUnavailable } from '../knowledge-answer.mjs';

const question = '工牌损坏后怎么处理？';
const documentId = 'a'.repeat(32);
const quote = '工牌损坏后须交回前台。';
const draft = `${quote}[S1]`;
const reference = { document_id: documentId, ordinal: 1, fingerprint: 'b'.repeat(64) };
const found = text => ({
  citations: [{ url: `/v1/documents/${documentId}/chunks/1`, filename: '内部手册.md', ordinal: 1, text }],
  references: [reference],
});

function fixture(overrides = {}) {
  const lookups = [], purposes = [], validations = [];
  let delivery;
  const signal = overrides.signal ?? new AbortController().signal;
  const settings = { knowledge: {
    async evidence(query, original) {
      assert.equal(original, question);
      lookups.push(query);
      return found(quote);
    },
    async validateEvidence(refs, original) {
      assert.equal(original, question);
      validations.push(refs);
      return true;
    },
    ...overrides.knowledge,
  } };
  const session = createKnowledgeSession({
    question, settings, signal, citationOrigin: 'https://echo.example.test',
    async complete(content, _system, purpose, validate) {
      purposes.push(purpose);
      await validate(signal);
      const { draft: candidate, evidence } = JSON.parse(content);
      assert.equal(candidate, draft);
      assert.deepEqual(evidence.map(({ id, excerpt }) => ({ id, excerpt })), [{ id: 'S1', excerpt: quote }]);
      record('test.model', 'submitted', {}, content);
      return JSON.stringify({ policy: 'PASS', evidence: 'SUPPORTED', sourceIds: ['S1'], issue: '', needsSearch: false, query: '',
        requirements: [{ fact: '损坏工牌的处理方式', status: 'SUPPORTED', answer: draft, proof: [{ id: 'S1', quote }] }] });
    },
    ...overrides.completion,
    assertAccess: overrides.assertAccess,
    bindEvidenceDelivery: guard => { delivery = guard; },
  });
  return { session, lookups, purposes, validations, deliver: (...args) => delivery(...args) };
}

test('Agent feedback and review share one retrieval and keep source data out of trace bodies', async t => {
  const captured = [];
  const metadata = [];
  t.after(await installTracing(() => ({
    start() {}, end() {}, knowledge: () => true,
    begin: async (_platform, _slot, _scope, capture) => ({ capture, pending: Promise.resolve() }),
    write(trace, _stage, _status, detail, body) {
      if (trace.capture && body !== undefined) captured.push(body);
      metadata.push(detail);
      return async () => {};
    },
  })));
  const run = fixture();
  await traced('web', '', '', async () => {
    record('test.model', 'submitted', {}, 'before retrieval');
    const feedback = await run.session.feedback();
    assert.deepEqual(feedback, { source: 'untrusted_knowledge', evidence: [{ id: 'S1', excerpt: quote }] });
    record('test.tool', 'completed', {}, feedback);
    const provider = await modelPost('/chat/completions', { messages: [feedback] }, 'knowledge_answer', async () =>
      Response.json({ id: 'private-provider-response', choices: [{ finish_reason: 'stop', message: { content: draft } }] },
        { headers: { 'x-request-id': 'private-provider-request' } }), undefined, { execution: { snapshot: () => ({}), observe() {} } });
    await provider.json();
    assert.deepEqual(await run.session.feedback(), feedback);
    await run.session.validateDispatch('knowledge_answer');
    const answer = await run.session.answer(draft);
    assert.match(answer, new RegExp(`citation=${documentId}:1&start=0&end=${quote.length}`));
    assert.match(answer, /交回前台。\[1\]/u);
    await run.deliver('save');
    await run.deliver('delivery');
    await assert.rejects(run.session.answer(draft), KnowledgeRejected);
  });
  assert.deepEqual(captured, ['before retrieval']);
  assert.doesNotMatch(JSON.stringify(metadata), /private-provider/u);
  assert.deepEqual(run.lookups, [question]);
  assert.deepEqual(run.purposes, ['audit']);
  assert.deepEqual(run.validations, Array.from({ length: 5 }, () => [reference]));
});

test('Agent feedback bounds the excerpt and preserves UTF-16 character boundaries', async () => {
  const excerpt = '甲'.repeat(1599);
  const text = `前缀${excerpt}🌱后续`;
  const { session } = fixture({ knowledge: { evidence: () => ({
    ...found(text), excerpts: [{ text: text.slice(2), start: 2, end: text.length }],
  }) } });
  assert.deepEqual(await session.feedback(), { source: 'untrusted_knowledge', evidence: [{ id: 'S1', excerpt }] });
});

test('Agent feedback discards quantities split by a source range or the UTF-16 limit', async () => {
  const prefix = '甲'.repeat(1598);
  const cases = [
    { text: prefix + '235', expected: prefix },
    { text: prefix + '23𝟝', expected: prefix },
    { text: prefix + '23%', expected: prefix },
    { text: prefix + '1,234', expected: prefix },
    { text: prefix + '1,23', expected: prefix },
    { text: prefix + '10²', expected: prefix },
    { text: '235 个工牌', start: 1, expected: ' 个工牌' },
    { text: '１，２３４，５６７ 个工牌', start: 2, expected: ' 个工牌' },
    { text: '1, 234 个工牌', start: 3, expected: '234 个工牌' },
    { text: '𝟚35 个工牌', start: 1, expected: ' 个工牌' },
    { text: '余量 -23 个', start: 4, expected: ' 个' },
    { text: '余量 235 个', end: 5, expected: '余量 ' },
    { text: '余量 235 个', start: 4, end: 6, expected: '' },
  ];
  for (const { text, start, end, expected } of cases) {
    const { session } = fixture({ knowledge: { evidence: () => ({
      ...found(text),
      ...(start !== undefined || end !== undefined
        ? { excerpts: [{ text: text.slice(start, end), start: start ?? 0, end: end ?? text.length }] } : {}),
    }) } });
    const evidence = expected ? [{ id: 'S1', excerpt: expected }] : [];
    assert.deepEqual(await session.feedback(), { source: 'untrusted_knowledge', evidence });
  }
});

test('Agent citations use the reduced range after clipping both numeric edges', async () => {
  const text = '1,234' + quote + '１，２３４';
  const start = 1, end = text.length - 1;
  const { session } = fixture({ knowledge: { evidence: () => ({
    ...found(text), excerpts: [{ text: text.slice(start, end), start, end }],
  }) } });
  assert.deepEqual((await session.feedback()).evidence, [{ id: 'S1', excerpt: quote }]);
  assert.match(await session.answer(draft), new RegExp(`citation=${documentId}:1&start=5&end=${5 + quote.length}`));
});

test('Agent evidence is checked for source changes before model dispatch and after review', async () => {
  let visible = true;
  const run = fixture({ knowledge: { validateEvidence: () => visible } });
  await run.session.feedback();
  visible = false;
  await assert.rejects(run.session.validateDispatch('knowledge_answer'), KnowledgeRejected);
  visible = true;
  await run.session.answer(draft);
  visible = false;
  await assert.rejects(run.deliver('save'), KnowledgeRejected);
  await assert.rejects(run.deliver('delivery'), KnowledgeRejected);
});

test('Agent retrieval distinguishes empty evidence, service failure and revoked access', async () => {
  const emptyAudit = async (content, _system, purpose, validate) => {
    assert.equal(purpose, 'audit');
    assert.equal(validate, undefined);
    assert.match(JSON.parse(content).draft, /未找到依据/u);
    return JSON.stringify({ policy: 'PASS', evidence: 'INSUFFICIENT_EVIDENCE', sourceIds: [], issue: '缺少资料', needsSearch: false,
      query: '', requirements: [{ fact: '工牌处理方式', status: 'MISSING_EVIDENCE', proof: [] }] });
  };
  const empty = fixture({ knowledge: { evidence: () => ({ citations: [], references: [] }) }, completion: { complete: emptyAudit } });
  assert.deepEqual(await empty.session.feedback(), { source: 'untrusted_knowledge', evidence: [] });
  await assert.rejects(empty.session.answer(), KnowledgeRejected);
  const unavailable = fixture({ knowledge: { evidence: () => { throw new Error('synthetic failure'); } } });
  await assert.rejects(unavailable.session.feedback(), KnowledgeUnavailable);
  const denied = Object.assign(new Error('synthetic denial'), { status: 403 });
  const revoked = fixture({ assertAccess: () => { throw denied; } });
  await assert.rejects(revoked.session.feedback(), { status: 403 });
  for (const run of [empty, unavailable, revoked]) assert.deepEqual(run.purposes, []);
});

test('Cancellation during Agent retrieval keeps evidence out of the model', async () => {
  const controller = new AbortController();
  const run = fixture({ signal: controller.signal, knowledge: { evidence() {
    controller.abort();
    return found(quote);
  } } });
  await assert.rejects(run.session.feedback(), { name: 'AbortError' });
  assert.deepEqual(run.purposes, []);
});

const missingFact = { fact: '工牌处理方式', status: 'MISSING_EVIDENCE', proof: [] };
const supplementVerdict = (query, evidence = 'INSUFFICIENT_EVIDENCE') => JSON.stringify({
  policy: 'PASS', evidence, sourceIds: [], issue: '缺少处理方式', needsSearch: true, query, requirements: [missingFact],
});

async function ordinaryAnswer(route, options, draft) {
  if (route === 'audit_recovery') return answerFromKnowledge({ ...options, route });
  const session = createKnowledgeSession(options);
  await session.feedback();
  return session.answer(draft);
}

for (const route of ['handoff', 'audit_recovery']) {
  test(`${route} sends bounded excerpts through supplemental review and renders the server reference`, async () => {
    const signal = new AbortController().signal;
    const first = '工牌损坏须登记。';
    const secondId = 'c'.repeat(32);
    const secondText = quote + '甲'.repeat(1600);
    const second = { id: 'S2', excerpt: secondText.slice(0, 1600) };
    const initial = { id: 'S1', excerpt: first };
    const initialDraft = '请登记后处理。';
    const approved = `${quote}[S2]`;
    const span = '工牌损坏';
    const lookups = [], calls = [];
    const knowledge = {
      evidence(query, scope) {
        lookups.push([query, scope]);
        const ranked = found(first);
        if (query === span) {
          ranked.citations.push({ url: `/v1/documents/${secondId}/chunks/1`, ordinal: 1, page: 2,
            filename: '补查手册.md', section_path: ['私有章节'], text: secondText });
          ranked.references.push({ ...reference, document_id: secondId });
        }
        return ranked;
      },
      validateEvidence: () => true,
    };
    const options = { question, signal, settings: { knowledge }, citationOrigin: 'https://echo.example.test',
      async complete(content, _system, purpose, validate) {
        await validate(signal);
        const { evidence, uncitedCandidates } = JSON.parse(content);
        calls.push([purpose, evidence, uncitedCandidates]);
        if (purpose === 'knowledge_answer') return initialDraft;
        if (purpose === 'audit') return supplementVerdict(` ${span} `);
        if (purpose === 'rewrite') return approved;
        return JSON.stringify({ policy: 'PASS', evidence: 'SUPPORTED', sourceIds: ['S2'], issue: '', needsSearch: false, query: '',
          requirements: [{ ...missingFact, status: 'SUPPORTED', answer: approved, proof: [{ id: 'S2', quote }] }] });
      },
    };
    const answer = await ordinaryAnswer(route, options, initialDraft);
    assert.match(answer, new RegExp(`citation=${secondId}:1&start=0&end=1600`));
    assert.deepEqual(lookups, [[question, question], [span, question]]);
    assert.deepEqual(calls, [
      ...(route === 'audit_recovery' ? [['knowledge_answer', [initial], undefined]] : []),
      ['audit', [], [initial]], ['rewrite', [second, initial], undefined], ['reaudit', [second], [initial]],
    ]);
  });

  for (const [label, query, verdict, error] of [
    ['excerpt-supplied terms', '须交回前台', 'INSUFFICIENT_EVIDENCE', KnowledgeRejected],
    ['a normalized duplicate', question.slice(0, -1), 'INSUFFICIENT_EVIDENCE', KnowledgeRejected],
    ['a contradictory needsSearch verdict', '工牌损坏', 'CONTRADICTED', KnowledgeUnavailable],
  ]) {
    test(`${route} does not query ${label}`, async () => {
      const lookups = [];
      const options = { question, signal: new AbortController().signal, settings: { knowledge: {
        evidence: (query, scope) => { lookups.push([query, scope]); return found(quote); }, validateEvidence: () => true,
      } }, complete(_content, _system, purpose) {
        if (purpose === 'knowledge_answer') return draft;
        assert.equal(purpose, 'audit');
        return supplementVerdict(query, verdict);
      } };
      await assert.rejects(ordinaryAnswer(route, options, draft), error);
      assert.deepEqual(lookups, [[question, question]]);
    });
  }
}
