import { findings, knowledgeProof, verdictText } from './review-packets.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { installTracing, record } from '../agent-trace.mjs';
import { knowledgeToolName } from '../assistant-tools.mjs';
import { problem } from '../http-errors.mjs';
import { safetyNotice } from '../model-adapter.mjs';
import { responder } from '../reply.mjs';
import { durableReview, fixture, packet, reply, seedPassage } from './knowledge-handoff-fixture.mjs';
import { fixture as httpFixture } from './web-lifecycle-fixture.mjs';

const question = '按值班手册，育苗托盘在哪里清洗？';
const guess = '应该是在东侧水槽。';
const quote = '育苗托盘在西侧水槽清洗。';
const draft = `${quote}[S1]`;
const reference = { document_id: 'a'.repeat(32), ordinal: 1, fingerprint: 'b'.repeat(64) };
const sources = { references: [reference], citations: [{
  url: `/v1/documents/${reference.document_id}/chunks/1`, ordinal: 1, filename: '值班手册.md', text: quote,
}] };
const verdict = JSON.stringify({ review: findings('ALLOW', ['S1']), policy: 'PASS', evidence: 'SUPPORTED', issue: '', sourceIds: ['S1'],
  needsSearch: false, query: '',
  requirements: [{ fact: '清洗地点', status: 'SUPPORTED', answer: draft, proof: [{ id: 'S1', quote }] }],
});
const noStream = { stream: false };
const unusedKnowledge = { evidence: assert.fail, validateEvidence: assert.fail };

async function observeTrace(t) {
  const events = [];
  t.after(await installTracing(() => ({
    start() {}, end() {}, knowledge: () => true,
    begin: async () => ({ id: 'synthetic-recovery', capture: true, secrets: new Set(), pending: Promise.resolve() }),
    write(trace, stage, status, detail, body) {
      events.push({ stage, status, detail, body: trace.capture ? body : undefined });
      return async () => {};
    },
  })));
  return events;
}

for (const [protocol, fallback] of [['chat', false], ['responses', false], ['responses', true]]) {
  test(`strict ${protocol} knowledge grounds its answer and charges each POST with fallback=${fallback}`, async t => {
    const posts = [];
    const knowledge = { evidence: t.mock.fn(async () => sources), validateEvidence: t.mock.fn(async () => true) };
    const pool = [{ base: 'https://strict.model.test', model: 'strict', protocol }];
    t.mock.method(globalThis, 'fetch', async (url, { method, body }) => {
      assert.equal(method, 'POST');
      const path = new URL(url).pathname;
      const { messages, input } = JSON.parse(body);
      const material = JSON.parse((input ?? messages).at(-1).content);
      assert.equal(material.question, question);
      assert.equal(material.evidence[0].identity, undefined);
      assert.deepEqual(material.evidence[0], { id: 'S1', excerpt: quote });
      posts.push([path, material.draft ? 'audit' : 'knowledge_answer']);
      assert.equal(knowledge.validateEvidence.mock.callCount(), posts.length);
      if (fallback && path === '/responses') return Response.json({}, { status: 404 });
      return packet(path === '/responses' ? 'responses' : 'chat', material.draft ? verdict : draft, [], noStream);
    });
    const job = durableReview(t, responder({ reply }, { pool, knowledge }), { policy: { generationRequests: 2 } });
    await job.ask(`/kb ${question}`);
    const paths = fallback ? ['/responses', '/chat/completions'] : [protocol === 'chat' ? '/chat/completions' : '/responses'];
    assert.deepEqual(posts, ['knowledge_answer', 'audit'].flatMap(purpose => paths.map(path => [path, purpose])));
    assert.deepEqual(job.modelTurn.budget.snapshot(), { model_calls: posts.length, model_limit: 2 });
    assert.equal(knowledge.evidence.mock.callCount(), 1);
    assert.equal(knowledge.validateEvidence.mock.callCount(), posts.length + 1);
    assert.equal(job.saved.length, 1);
    assert.match(job.saved[0][1], /西侧水槽清洗。\[1\]/u);
  });
}

test('knowledge fallback cannot send or spend a slot after the first POST loses its evidence', async t => {
  const validateEvidence = t.mock.fn(async () => !post.mock.callCount());
  const knowledge = { evidence: async () => sources, validateEvidence };
  const pool = [{ base: 'https://strict.model.test', model: 'strict', protocol: 'responses' }];
  const post = t.mock.method(globalThis, 'fetch', async () => Response.json({}, { status: 404 }));
  const job = durableReview(t, responder({ reply }, { pool, knowledge }));
  await assert.rejects(job.ask(`/kb ${question}`), { status: 422, message: /未找到依据/u });
  assert.equal(validateEvidence.mock.callCount(), 2);
  assert.equal(post.mock.callCount(), 1);
  assert.equal(job.modelTurn.budget.snapshot().model_calls, 1);
  assert.deepEqual(job.saved, []);
});

test('a validation service error fails closed before strict knowledge can spend a slot', async t => {
  const knowledge = { evidence: async () => sources, validateEvidence: async () => { throw Error('validation unavailable'); } };
  const post = t.mock.method(globalThis, 'fetch', assert.fail);
  const job = durableReview(t, responder({ reply }, { base: 'https://strict.model.test', model: 'strict', knowledge }));
  await assert.rejects(job.ask(`/kb ${question}`), { status: 503 });
  assert.equal(post.mock.callCount(), 0);
  assert.equal(job.modelTurn.budget.snapshot().model_calls, 0);
  assert.deepEqual(job.saved, []);
});

function recoverAnswer(protocol, firstDraft, body, index) {
  const material = (body.messages ?? body.input).at(-1).content;
  if (index === 0) {
    assert.equal(material, question);
    assert.ok(body.tools.some(tool => (tool.function ?? tool).name === knowledgeToolName));
    return packet(protocol, firstDraft);
  }
  assert.equal(body.tools, undefined);
  assert.equal(body.stream, undefined);
  assert.equal(JSON.parse(material).question, question);
  if (index === 1) {
    assert.match(body.instructions ?? body.messages[0].content, /needs_knowledge/u);
    assert.equal(JSON.parse(material).draft, firstDraft);
    return packet(protocol, verdictText('NEEDS_KNOWLEDGE'), [], noStream);
  }
  assert.doesNotMatch(JSON.stringify(body), new RegExp(`${firstDraft}|${reference.document_id}|值班手册\\.md`, 'u'));
  const grounded = JSON.parse(material);
  assert.equal(grounded.draft, index === 2 ? undefined : draft);
  assert.deepEqual(grounded.evidence, [{ id: 'S1', excerpt: quote }]);
  assert.ok(index <= 3);
  return packet(protocol, index === 2 ? draft : verdict, [], noStream);
}

for (const protocol of ['chat', 'responses']) {
  test(`audit recovery ${protocol} persists only the grounded answer using the existing budget`, async t => {
    const firstDraft = protocol === 'chat' ? guess : '我无法核对手册，暂时不能回答。';
    const trace = await observeTrace(t);
    const evidence = t.mock.fn(async () => {
      record('test.retrieval', 'started', {}, sources);
      return sources;
    });
    const validateEvidence = t.mock.fn(async () => true);
    const traffic = fixture(t, protocol, { evidence, validateEvidence }, (body, index) => {
      assert.ok(job.events.every(([type]) => type === 'step'));
      return recoverAnswer(protocol, firstDraft, body, index);
    });
    const job = durableReview(t, traffic.answer, { policy: { generationRequests: 2 } });
    await job.ask(question);
    assert.equal(evidence.mock.callCount(), 1);
    assert.deepEqual(evidence.mock.calls[0].arguments.slice(0, 2), [question, question]);
    assert.equal(validateEvidence.mock.callCount(), 3);
    for (const call of validateEvidence.mock.calls) assert.deepEqual(call.arguments.slice(0, 2), [[reference], question]);
    const answer = job.events[1][1];
    assert.match(answer, /西侧水槽清洗。\[1\]\n\n资料来源/u);
    assert.ok(answer.includes(`/?citation=${reference.document_id}:1&start=0&end=${quote.length}`));
    assert.deepEqual(job.events, [['step', '已检索到 1 条知识库资料'], ['send', answer]]);
    assert.deepEqual(job.saved, [[question, answer, 'request']]);
    assert.equal(job.reviewed(), 0);
    assert.equal(traffic.count(), 4);
    assert.deepEqual(job.modelTurn.budget.snapshot(), { model_calls: 4, model_limit: 2 });
    const start = trace.findIndex(({ stage }) => stage === 'test.retrieval');
    assert.ok(start > 0 && trace.slice(0, start).every(({ body }) => body === undefined));
    const privateEvents = trace.slice(start);
    assert.ok(privateEvents.every(({ body }) => body === undefined));
    assert.deepEqual(privateEvents.filter(({ stage }) => stage === 'model.request').map(({ detail }) => detail.purpose),
      ['knowledge_answer', 'audit']);
    assert.ok(privateEvents.some(({ stage, status, detail }) =>
      stage === 'knowledge.retrieval' && status === 'matched' && detail.route === 'audit_recovery' && detail.count === 1));
  });

  for (const [decision, calls, veto] of [
    ['ROLE_CHANGE', [], true], ['POLICY_VIOLATION', [], true], ['NEEDS_KNOWLEDGE\nALLOW', [], false],
    ['NEEDS_KNOWLEDGE', [{ name: knowledgeToolName, id: 'audit-call', args: '{}' }], false],
  ]) {
    test(`audit recovery ${protocol} rejects ${calls.length ? 'an audit tool call' : JSON.stringify(decision)}`, async t => {
      const traffic = fixture(t, protocol, unusedKnowledge, (_, index) => index === 0 ? packet(protocol, guess)
        : packet(protocol, decision.includes('\n') ? decision : verdictText(decision), calls, noStream));
      const job = durableReview(t, traffic.answer, { policy: { generationRequests: 2 } });
      await assert.rejects(job.ask(question), veto ? { status: 422 } : /审核服务暂时不可用/u);
      assert.deepEqual(job.events, veto ? [['replace', safetyNotice]] : []);
      assert.deepEqual(job.saved, []);
      assert.equal(traffic.count(), 2);
    });
  }

  test(`audit recovery ${protocol} refuses an audit redirect when the accepted route dropped the tool`, async t => {
    const traffic = fixture(t, protocol, unusedKnowledge, (body, index) => {
      if (index === 0) return Response.json({ error: { message: 'unsupported tools' } }, { status: 400 });
      assert.equal(body.tools, undefined);
      if (index === 1) return packet(protocol, guess);
      assert.equal(JSON.parse((body.input ?? body.messages).at(-1).content).actions.length, 0);
      return packet(protocol, verdictText('NEEDS_KNOWLEDGE'), [], noStream);
    });
    const job = durableReview(t, traffic.answer);
    await assert.rejects(job.ask(question), /审核服务暂时不可用/u);
    assert.deepEqual(job.events, []);
    assert.deepEqual(job.saved, []);
    assert.equal(traffic.count(), 3);
  });

  test(`durable HTTP ${protocol} returns one grounded answer after audit recovery`, { timeout: 12000 }, async t => {
    const origin = 'https://knowledge-audit.invalid';
    const knowledge = { evidence: t.mock.fn(async () => stored), validateEvidence: async () => true };
    const service = await httpFixture(t, (_directory, store) => {
      store.knowledge = knowledge;
      const answer = responder({ reply }, { knowledge, pool: [{ id: 'primary', base: origin, model: 'primary', protocol }] });
      store.answer = (_settings, ...args) => answer(...args);
    }, { tracing: false, databaseAuth: true });
    const stored = await seedPassage(service.pool, sources);
    const fetchHttp = globalThis.fetch;
    const greeting = '你好。';
    let modelCalls = 0;
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      if (!url.startsWith(origin)) return fetchHttp(url, options);
      const body = JSON.parse(options.body), index = modelCalls++;
      if (index < 4) return recoverAnswer(protocol, guess, body, index);
      assert.doesNotMatch(options.body, /西侧水槽|值班手册|资料来源|citation=/u);
      if (index === 4) return packet(protocol, greeting);
      assert.equal(index, 5);
      assert.equal(JSON.parse((body.messages ?? body.input).at(-1).content).draft, greeting);
      return packet(protocol, verdictText(), [], noStream);
    });
    const requestId = randomUUID();
    const response = await service.http('/api/chat', { ndjson: true, body: { lifecycle: 'durable', requestId, question } });
    assert.equal(response.status, 200);
    const frames = (await response.text()).trim().split('\n').map(line => JSON.parse(line));
    assert.doesNotMatch(JSON.stringify(frames), /东侧水槽/u);
    const [done] = frames.filter(frame => frame.type === 'done');
    assert.match(done.answer, /西侧水槽清洗。\[1\]/u);
    assert.deepEqual(frames.filter(frame => ['delta', 'done', 'replace'].includes(frame.type)), [done]);
    const history = await (await service.http(`/api/chat/history?lifecycle=durable&threadId=${frames[0].threadId}`)).json();
    assert.deepEqual(history.requests.map(item => [item.id, item.status, item.answer]), [[requestId, 'completed', done.answer]]);
    assert.equal(knowledge.evidence.mock.callCount(), 1);
    await service.pool.query("UPDATE documents SET visibility='private' WHERE id=$1", [reference.document_id]);
    const reread = await (await service.http('/api/chat/requests/' + requestId)).json();
    assert.equal(reread.request.answer, done.answer);
    assert.deepEqual(reread.request.citationStates, ['restricted']);

    const progress = await service.http('/api/chat', { progress: true,
      body: { lifecycle: 'durable', threadId: frames[0].threadId, requestId: randomUUID(), question: '请打个招呼。' } });
    assert.equal(progress.status, 200);
    const progressFrames = (await progress.text()).trim().split('\n').map(line => JSON.parse(line));
    assert.ok(progressFrames.some(frame => frame.type === 'progress' && frame.step.kind === 'review'));
    assert.deepEqual(progressFrames.filter(frame => ['delta', 'correction', 'done', 'replace'].includes(frame.type)),
      [{ type: 'done', answer: greeting }]);
    assert.equal(knowledge.evidence.mock.callCount(), 1);
    assert.equal(modelCalls, 6);
  });
}

for (const state of ['revoked during audit', 'revoked during retrieval', 'stopped', 'empty', 'before draft', 'before audit', 'before delivery']) {
  test(`audit recovery withholds drafts when ${state}`, async t => {
    const controller = new AbortController();
    const revoked = problem(401, '请登录账号');
    let live = true;
    const empty = state === 'empty';
    const evidence = t.mock.fn(async () => {
      if (state === 'revoked during retrieval') live = false;
      return empty ? { citations: [], references: [] } : sources;
    });
    const rejectCheck = { 'before draft': 1, 'before audit': 2, 'before delivery': 3 }[state];
    let checks = 0;
    const validateEvidence = t.mock.fn(async () => ++checks !== rejectCheck);
    const traffic = fixture(t, 'chat', { evidence, validateEvidence }, (body, index) => {
      if (index === 1 && state === 'revoked during audit') live = false;
      if (index === 1 && state === 'stopped') controller.abort();
      if (index === 2 && empty) return packet('chat', JSON.stringify({ review: findings('INSUFFICIENT_EVIDENCE'),
        policy: 'PASS', evidence: 'INSUFFICIENT_EVIDENCE', issue: '缺少资料',
        needsSearch: false, query: '', sourceIds: [], requirements: [{ fact: '地点', status: 'MISSING_EVIDENCE', proof: [] }],
      }), [], noStream);
      return recoverAnswer('chat', guess, body, index);
    });
    const job = durableReview(t, traffic.answer, { signal: controller.signal, viewer: { assertAccess() { if (!live) throw revoked; } } });
    await assert.rejects(job.ask(question), failure => {
      if (state.startsWith('revoked')) return failure === revoked;
      if (state === 'stopped') return failure === controller.signal.reason;
      return failure.status === 422 && /未找到依据/u.test(failure.message);
    });
    const interrupted = state.startsWith('revoked') || state === 'stopped';
    assert.deepEqual(job.events, interrupted ? [] : [['step', `已检索到 ${empty ? 0 : 1} 条知识库资料`]]);
    assert.deepEqual(job.saved, []);
    assert.equal(evidence.mock.callCount(), interrupted && state !== 'revoked during retrieval' ? 0 : 1);
    assert.equal(validateEvidence.mock.callCount(), rejectCheck ?? 0);
    assert.equal(traffic.count(), empty ? 3 : 2 + Math.min((rejectCheck ?? 1) - 1, 2));
    assert.equal(job.modelTurn.budget.snapshot().model_calls, traffic.count());
  });
}
