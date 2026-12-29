import { findings, knowledgeProof, verdictText } from './review-packets.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { installTracing, traced } from '../agent-trace.mjs';
import { modelBudget, ModelBudgetExceeded } from '../model-budget.mjs';
import { createCooldownStore } from '../model-pool.mjs';
import { responder } from '../reply.mjs';
import { traceExecution } from '../trace-execution.mjs';
import { standaloneWebAnswer } from '../web-legacy-answer.mjs';
import { durableReview, fixture, packet } from './knowledge-handoff-fixture.mjs';

const config = { reply: { mode: 'model' } };
const trace = work => traced('web', 'accounting-test', null, work);
const plain = { stream: false };
const paths = { chat: '/chat/completions', responses: '/responses' };

async function traceEvents(t) {
  const events = [];
  const stop = await installTracing(() => ({
    async start() {},
    async begin() { return { id: 'accounting-test', secrets: new Set(), pending: Promise.resolve() }; },
    async end() {},
    write(_trace, stage, status, detail) { return () => events.push({ stage, status, ...detail }); },
  }));
  t.after(stop);
  return events;
}

for (const [primary, backup] of [['responses', 'chat'], ['chat', 'responses']]) {
  test(`standalone Web ${primary} to ${backup} failover accounts for all POSTs and pinned audit fallback`, async t => {
    const events = await traceEvents(t);
    const posts = [];
    const draft = '你好。';
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      const prompt = (body.input ?? body.messages).at(-1).content;
      const audit = prompt.startsWith('{');
      posts.push([req.method, req.url, audit ? 'audit' : 'answer']);
      const status = req.url.startsWith('/primary') ? 503 : req.url.endsWith('/responses') ? 404 : 200;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(status === 200 ? await packet('chat', audit ? verdictText() : draft, [], plain).text() : '{}');
    });
    server.listen(0, '127.0.0.1');
    t.after(() => { server.close(); server.closeAllConnections(); });
    await once(server, 'listening');
    const pool = [['primary', primary], ['backup', backup]].map(([id, protocol]) => ({ id, protocol,
      base: `http://127.0.0.1:${server.address().port}/${id}`, model: id }));
    const settings = { ...config.reply, agentPolicy: { generationRequests: 4 } };
    const answer = responder(config, { pool });
    const budgets = [];
    const store = { answer(_settings, text, history, instructions, options) {
      budgets.push(options.generationBudget);
      return answer(text, history, instructions, { ...options, cooldown: createCooldownStore() });
    } };
    assert.deepEqual(await trace(() => standaloneWebAnswer(store, settings, '你好', { session: { history: [] }, messageId: 'one' })),
      { answer: draft });
    assert.equal(budgets.length, 2);
    assert.equal(budgets[0], budgets[1]);
    assert.deepEqual(budgets[0].snapshot(), { model_calls: posts.length, model_limit: 4 });
    const fallbacks = backup === 'responses';
    const backupPosts = purpose => [...(fallbacks ? [['POST', '/backup/responses', purpose]] : []), ['POST', '/backup/chat/completions', purpose]];
    assert.deepEqual(posts, [['POST', '/primary' + paths[primary], 'answer'], ...backupPosts('answer'),
      ['POST', '/primary' + paths[primary], 'audit'], ...backupPosts('audit')]);
    const requests = events.filter(({ stage }) => stage === 'model.request');
    assert.deepEqual(requests.map(({ attempt, candidateId, path, purpose }) => [attempt, candidateId + path, purpose]),
      posts.map(([, path, purpose], index) => [index + 1, path.slice(1), purpose]));
    assert.deepEqual(requests.map(({ protocolFallback }) => protocolFallback),
      fallbacks ? [false, false, true, false, false, true] : [false, false, false, false]);
    const responses = events.filter(({ stage }) => stage === 'model.response');
    const statuses = fallbacks ? [503, 404, 200, 503, 404, 200] : [503, 200, 503, 200];
    assert.deepEqual(responses.map(({ attempt, http, status }) => [attempt, http, status]),
      statuses.map((http, index) => [index + 1, http, http === 200 ? 'received' : 'http_error']));
    const { purposes } = traceExecution(events.map(({ stage, status, ...detail }) => ({ stage, status, detail })), true);
    const fallbackCount = Number(fallbacks);
    assert.deepEqual(Object.entries(purposes).map(([purpose, { attempts, protocolFallbacks }]) => [purpose, attempts, protocolFallbacks.total]),
      [['answer', backupPosts('answer').length + 1, fallbackCount], ['audit', backupPosts('audit').length + 1, fallbackCount]]);
  });
}

for (const protocol of ['chat', 'responses']) {
  test(`${protocol} refusal is terminal and an unrecognized purpose stays out of metadata`, async t => {
    const events = await traceEvents(t);
    const answer = responder(config, { base: 'https://refusal.model.test', model: 'fixture', protocol });
    t.mock.method(globalThis, 'fetch', async () => packet(protocol, '', [], { ...plain, refused: true }));
    await trace(() => assert.rejects(answer('你好', [], undefined, { purpose: 'unlisted-private-value' }), /未知/u));
    await trace(() => assert.rejects(answer('你好'), /安全策略/u));
    assert.deepEqual(events.filter(({ stage }) => stage === 'model.response').map(({ status, purpose }) => [status, purpose]),
      [['refused', 'answer']]);
    assert.doesNotMatch(JSON.stringify(events), /unlisted-private-value/u);
  });

  test(`${protocol} authorization denial, cancellation and exhaustion debit zero unsent requests`, async t => {
    const events = await traceEvents(t);
    const post = t.mock.method(globalThis, 'fetch', assert.fail);
    const generationBudget = modelBudget({ generationRequests: 2, finalizeWithEvidence: false });
    const answer = responder(config, { base: 'https://unsent.model.test', model: 'fixture', protocol });
    const denied = new Error('access revoked');
    const controller = new AbortController();
    await trace(async () => {
      const invoke = options => answer('你好', [], undefined, { generationBudget, ...options });
      await assert.rejects(invoke({ async assertAccess() { throw denied; } }), denied);
      await assert.rejects(invoke({ signal: controller.signal, async assertAccess() { controller.abort(); } }), { name: 'AbortError' });
      assert.equal(generationBudget.snapshot().model_calls, 0);
      generationBudget.generation('prior');
      generationBudget.generation('prior');
      await assert.rejects(invoke({}), ModelBudgetExceeded);
      assert.equal(generationBudget.snapshot().model_calls, 2);
    });
    assert.equal(post.mock.callCount(), 0);
    assert.equal(events.filter(({ stage }) => stage === 'model.request').length, 0);
  });

  test(`${protocol} cancellation after a POST charges one attempt with unknown HTTP and usage`, async t => {
    const events = await traceEvents(t);
    const budget = modelBudget();
    const controller = new AbortController();
    const answer = responder(config, { base: 'https://cancel.model.test', model: 'fixture', protocol });
    const post = t.mock.method(globalThis, 'fetch', async (url, { method, signal }) => {
      assert.deepEqual([method, new URL(url).pathname], ['POST', paths[protocol]]);
      controller.abort();
      signal.throwIfAborted();
    });
    await trace(() => assert.rejects(answer('你好', [], undefined, { signal: controller.signal, generationBudget: budget }), { name: 'AbortError' }));
    assert.equal(post.mock.callCount(), 1);
    assert.equal(budget.snapshot().model_calls, post.mock.callCount());
    assert.deepEqual(events.filter(({ stage }) => stage === 'model.response').map(({ status, http, firstOutputMs, tokens }) =>
      [status, http, firstOutputMs, tokens]), [['cancelled', null, null, {}]]);
  });
}

test('a travel hook that omits its signal still blocks dispatch after the candidate signal aborts', async t => {
  const answer = responder(config, { base: 'https://travel.model.test', model: 'fixture' });
  const controller = new AbortController();
  const post = t.mock.method(globalThis, 'fetch', assert.fail);
  let dispatchError;
  const runTravelModelAttempt = t.mock.fn((send, signal) => {
    controller.abort();
    assert.equal(signal.reason, controller.signal.reason);
    try { return send(); }
    catch (error) { dispatchError = error; throw error; }
  });
  await assert.rejects(answer('测试意图', [], '意图分类', {
    purpose: 'web_intent', signal: controller.signal, runTravelModelAttempt, takeModelCall: assert.fail,
  }), { name: 'AbortError' });
  assert.equal(runTravelModelAttempt.mock.callCount(), 1);
  assert.equal(dispatchError, controller.signal.reason);
  assert.equal(post.mock.callCount(), 0);
});

test('supplemental search compatibility and rewrite use generation slots while audits use review slots', async t => {
  const events = await traceEvents(t);
  const latest = '新版本已发布。';
  const publicSource = 'https://release.example.test/current';
  const verdict = (evidence, refs) => packet('responses', verdictText(evidence, refs), [], plain);
  const knowledge = { evidence: assert.fail, validateEvidence: assert.fail };
  const traffic = fixture(t, 'responses', knowledge, (body, index) => {
    if (index === 0) return packet('responses', '尚未发布。', [], { annotations: [
      { type: 'url_citation', url: 'https://release.example.test/old', snippet: '以前尚未发布。' },
    ] });
    if (index === 1) return verdict('INSUFFICIENT_EVIDENCE', [], true);
    if (index === 2 || index === 3) {
      assert.equal(body.input, '以前尚未发布。');
      assert.equal(body.include.includes('web_search_call.results'), index === 2);
      if (index === 2) return Response.json({ error: { param: 'include' } }, { status: 422 });
      return Response.json({ status: 'completed', output: [{ type: 'web_search_call', status: 'completed',
        results: [{ url: publicSource, snippet: latest }] }] });
    }
    const material = JSON.parse(body.input.at(-1).content);
    const { id } = material.evidence.find(item => item.text.includes(latest));
    if (index === 4) return packet('responses', `${latest}[${id}]`, [], plain);
    assert.equal(index, 5);
    assert.match(material.draft, /新版本已发布/u);
    return verdict('SUPPORTED', [id]);
  }, true);
  const job = durableReview(t, traffic.answer, { policy: { generationRequests: 5 } });
  await trace(() => job.ask('最新版本发布了吗？'));
  const { budget, modelSession } = job.modelTurn;
  assert.match(job.saved[0][1], /新版本已发布。\[1\]/u);
  assert.equal(budget.canGenerate(), false);
  assert.equal(budget.canReview(3), true);
  await assert.rejects(traffic.answer('重复纠正', [], '规则', { purpose: 'rewrite', generationBudget: budget, modelSession }),
    ModelBudgetExceeded);
  assert.equal(traffic.count(), 6);
  assert.deepEqual(budget.snapshot(), { model_calls: traffic.count(), model_limit: 5 });
  assert.deepEqual(events.filter(({ stage }) => stage === 'model.request').map(({ purpose }) => purpose),
    ['answer', 'audit', 'search_supplement', 'search_supplement', 'rewrite', 'reaudit']);
});

test('a pinned audit fallback cannot post revoked MCP evidence or spend another review slot', async t => {
  const events = await traceEvents(t);
  const generationBudget = modelBudget({ generationRequests: 2 });
  const answer = responder(config, { base: 'https://audit.model.test', model: 'fixture', protocol: 'responses' });
  const revoked = Object.assign(new Error('external approval revoked'), { status: 409, details: { code: 'MCP_REVOKED' } });
  let live = true;
  const post = t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(new URL(url).pathname, '/responses');
    live = false;
    return Response.json({}, { status: 404 });
  });
  await trace(() => assert.rejects(answer(JSON.stringify({ mcpEvidence: ['synthetic evidence'] }), [], '审核', {
    purpose: 'audit', generationBudget, assertMcpEvidence() { if (!live) throw revoked; },
  }), revoked));
  assert.equal(post.mock.callCount(), 1);
  assert.equal(generationBudget.snapshot().model_calls, 1);
  assert.deepEqual(events.filter(({ stage }) => stage === 'model.request').map(({ purpose, path }) => [purpose, path]), [['audit', '/responses']]);
});

for (const protocol of ['chat', 'responses']) {
  test(`${protocol} partial stream consumes one attempt and stays pinned`, async t => {
    const events = await traceEvents(t);
    const posts = [];
    const generationBudget = modelBudget({ generationRequests: 2 });
    const pool = ['primary', 'backup'].map(id => ({ id, base: `https://${id}.partial.test`, model: id, protocol }));
    t.mock.method(globalThis, 'fetch', async (url, { method }) => {
      posts.push([method, url]);
      return packet(protocol, '未完成的正文', [], { failed: true });
    });
    await trace(() => assert.rejects(responder(config, { pool })('你好', [], undefined, { turn: {}, generationBudget })));
    assert.deepEqual(posts, [['POST', 'https://primary.partial.test' + paths[protocol]]]);
    assert.equal(generationBudget.snapshot().model_calls, 1);
    assert.deepEqual(events.filter(({ stage }) => stage === 'model.request').map(({ purpose }) => purpose), ['answer']);
    assert.deepEqual(events.filter(({ stage }) => stage === 'model.response').map(({ status }) => status), ['partial']);
  });
}
