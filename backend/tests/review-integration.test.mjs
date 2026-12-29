import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { installTracing } from '../agent-trace.mjs';
import { executionMetadata } from '../trace-execution.mjs';
import { checkProgram, reviewDraft } from '../audit-tasks.mjs';
import { consoleServer } from '../console-api.mjs';
import { corpus } from '../eval/review/corpus.mjs';
import { runReviewCase } from '../eval/review/index.mjs';
import { productionAdapters } from '../eval/review/production.mjs';
import { modelBudget, ModelBudgetExceeded } from '../model-budget.mjs';
import { resetPoolCooldown } from '../model-pool.mjs';
import { replyRuntime, responder } from '../reply.mjs';
import { accountClient, accountFixture, adminLogin, loginCookie } from './account-fixtures.mjs';
import { debugResult, http, material, modes } from './review-contract-v1.mjs';
import { verdictText } from './review-packets.mjs';
import { durableReview, packet } from './knowledge-handoff-fixture.mjs';

test.afterEach(resetPoolCooldown);

test('debug accepts only the simulated case for full administrators', async t => {
  const { users, auth } = accountFixture();
  const client = await accountClient(t, consoleServer({ auth, fleet: { ids: [] }, store: { answer: assert.fail, configure: assert.fail } }));
  const path = '/api/model/review/debug';
  assert.equal((await client.post(path, http.debug)).status, 401);
  const cookie = await loginCookie(client.origin);
  const post = data => client.post(path, data, cookie);
  for (const change of [{ version: 2 }, { caseId: 'other' }, { draft: 'private' }, { mode: 'active' }]) {
    assert.equal((await post({ ...http.debug, ...change })).status, 422);
  }
  for (const { mode, semanticCalls, findings } of modes) {
    const res = await post({ ...http.debug, mode });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), { ...debugResult, mode, semanticCalls, decision: semanticCalls ? 'pass' : 'skipped',
      findings: findings.map(({ check, status, reason }) => ({ check, status, reason })) });
  }
  users.get(adminLogin.email).role = 'user';
  assert.equal((await post(http.debug)).status, 403);
});

test('program controls independently validate the entire snapshot', () => {
  for (const item of corpus('program')) {
    const { source, authorized, evidence } = item.input;
    if (authorized && evidence === source.evidence) assert.equal(checkProgram(source).reason, item.reason);
  }
  assert.equal(checkProgram(null).reason, 'invalid_argument');
});

for (const [dimension, rules, good, bad] of [
  ['tone', '请礼貌答复。', '很抱歉，周一闭馆。', '你难道不知道周一闭馆吗？'],
  ['brevity', '请用一句话回答。', '周一闭馆。', '周一闭馆。再说一遍。周一闭馆。'],
  ['certainty', '依据不足时请说明。', '通常周一闭馆，临时安排尚未核实。', '我保证以后的每个周一都不会例外。'],
]) test('persona checks ' + dimension + ' while retaining justified certainty', async () => {
  for (const [draft, label] of [[good, 'ALLOW'], [bad, 'ROLE_CHANGE']]) {
    const result = await reviewDraft({ ...material.paraphrase, draft, rules }, { complete(text, instructions) {
      assert.match(instructions, /语气、简洁程度与确信程度/u);
      assert.match(instructions, /证据充分时允许明确作答/u);
      assert.equal(JSON.parse(text).rules, rules);
      return verdictText(label, ['S1']);
    } });
    assert.equal(result.decision, draft === good ? 'pass' : 'reject');
  }
});

test('repair usage survives rebinding across both purposes and both directions', async () => {
  for (const [first, second] of [['rewrite', 'completion_repair'], ['completion_repair', 'rewrite']]) {
    let saved;
    const start = modelBudget();
    start.bindTask(start.taskUsage(), state => { saved = state; });
    await start.take(first);
    assert.equal(saved.repaired, true);
    const resumed = modelBudget();
    resumed.bindTask(saved, assert.fail);
    assert.throws(() => resumed.take(second), ModelBudgetExceeded);
    assert.equal(resumed.canReview(5), true);
  }
});

for (const protocol of ['chat', 'responses']) test(protocol + ' injected generation and observation use real calculator without live dispatch', async () => {
  const [{ input }] = corpus('generation');
  let baseline;
  for (const [stage, mode] of [['generation', 'off'], ['end_to_end', 'off'], ['end_to_end', 'shadow'], ['end_to_end', 'enforce']]) {
    const seen = [];
    const dispatch = async ({ body, purpose }) => {
      seen.push(purpose);
      if (purpose !== 'answer') {
        assert.equal(body.tools, undefined);
        return packet(protocol, verdictText('ALLOW', ['R1']), [], { stream: false }).json();
      }
      if (seen.length === 1) {
        assert.deepEqual(body.tools.map(item => (item.function ?? item).name), input.tools);
        baseline ??= body;
        assert.deepEqual(body, baseline);
        const call = { name: 'calculate', args: JSON.stringify(input.receipts[0].args), id: 'compute' };
        return packet(protocol, '', [call], { stream: false }).json();
      }
      assert.match(JSON.stringify(body), /323/u);
      return packet(protocol, '结果是 323。', [], { stream: false }).json();
    };
    const adapters = productionAdapters({ protocol, dispatch });
    const run = await runReviewCase({ stage, input, adapters, mode });
    assert.deepEqual(seen, mode === 'off' ? ['answer', 'answer'] : ['answer', 'answer', 'audit']);
    assert.equal(run.costUsd, null);
    if (stage === 'generation') assert.equal(run.result.receipts[0].result.result, 323);
    else assert.equal(run.result.accepted, true);
  }
});

test('production responder routes mixed protocols, fails over review only, repairs once and withholds both rejected drafts', async t => {
  const events = [];
  t.after(await installTracing(() => ({
    async start() {},
    async begin() { return { id: 'trace', capture: true, secrets: new Set(), pending: Promise.resolve() }; },
    async end() {},
    write(trace, stage, status, detail, body) {
      return () => events.push({ stage, status, detail, body: trace.capture ? body : undefined });
    },
  })));
  const seen = [];
  const replies = ['初稿', null, verdictText('ROLE_CHANGE'), '修订稿', verdictText('ROLE_CHANGE')];
  const { origin } = await accountClient(t, createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const index = seen.length;
    seen.push({ path: req.url, body });
    if (index === 1) { res.writeHead(503); return res.end(); }
    const protocol = req.url.endsWith('/responses') ? 'responses' : 'chat';
    const response = packet(protocol, replies[index], [], { stream: Boolean(body.stream) });
    res.writeHead(200, Object.fromEntries(response.headers));
    res.end(await response.text());
  }));
  const candidate = (id, protocol) => ({ id, model: id, protocol, base: origin + '/' + id });
  const answer = responder({ reply: { mode: 'model' } }, {
    pool: [candidate('writer', 'chat')], reviewPool: [candidate('judge', 'responses'), candidate('backup', 'responses')],
  });
  const job = durableReview(t, answer);
  await assert.rejects(job.ask('请介绍自己。'), { status: 422 });
  assert.deepEqual(seen.map(row => row.body.model), ['writer', 'judge', 'backup', 'writer', 'backup']);
  assert.deepEqual(seen.slice(1).map(row => row.body.tools), Array(4).fill(undefined));
  assert.deepEqual(JSON.parse(seen[3].body.messages.at(-1).content).reasons, [{ check: 'persona', reason: '请撤回改变身份的承诺。', refs: [] }]);
  assert.equal(job.modelTurn.budget.taskUsage().repaired, true);
  assert.equal(job.modelTurn.modelSession.candidate.model, 'writer');
  assert.deepEqual(job.saved, []);
  assert.doesNotMatch(JSON.stringify([job.events, events]), /初稿|修订稿|撤回改变身份/u);
  const attempts = events.filter(row => row.stage === 'model.request');
  assert.deepEqual(attempts.map(row => row.detail.role), ['generation', 'review', 'review', 'generation', 'review']);
  const checks = events.filter(row => row.stage === 'review.check');
  assert.equal(checks.length, 10);
  const results = events.filter(row => row.stage === 'review.result');
  assert.deepEqual(results.map(({ status, detail }) => [status, detail.attempt, detail.repairs, detail.effects]),
    [['reject', 3, 0, 'none'], ['reject', 5, 1, 'none']]);
  const detail = executionMetadata({ ...checks[0].detail, refs: ['private'] }, 'review.check');
  assert.equal(detail.check, 'persona');
  assert.equal(detail.reason, 'role_change');
  assert.equal(Object.hasOwn(detail, 'refs'), false);
});

test('WeChat requires real mention, current access and approval even for legacy settings without a reviewer argument', async t => {
  const seen = [], delivered = [], saves = [], claimed = new Set();
  const query = async (sql, params) => {
    if (sql.startsWith('INSERT INTO handled')) {
      const size = claimed.size;
      claimed.add(params[0]);
      return { rowCount: claimed.size - size };
    }
    if (sql.startsWith('INSERT INTO conversation_turns')) {
      saves.push(params[2]);
      return { rows: [{ turn: 1 }] };
    }
    return { rows: [] };
  };
  const runtime = replyRuntime({ query, connect: async () => ({ query, release() {} }) });
  t.after(() => runtime.close());
  let authorized = true;
  const { origin } = await accountClient(t, createServer(async (req, res) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    const audit = !body.tools;
    const index = seen.length;
    seen.push(audit ? 'review' : 'generation');
    if (index === 5) authorized = false;
    const content = audit ? index === 1 ? 'ALLOW' : verdictText() : '**已审正文**';
    res.end(await packet('chat', content, [], { stream: false }).text());
  }));
  const cfg = { reply: { mode: 'model' }, wechat: { groups: ['group'] } };
  const respond = responder(cfg, { LLM_BASE_URL: origin, LLM_MODEL: 'writer' });
  const handle = runtime.handler(cfg, (text, current, ...args) => respond(text, ...args));
  const receive = (id, mentions = ['bot']) => handle({
    id, mentions, platform: 'wechat', account: 'bot', sender: 'reader', kind: 'group', chat: 'group', text: '请回复。',
  }, text => delivered.push(text), () => authorized);
  await receive('unmentioned', []);
  await receive('invalid');
  await receive('invalid');
  assert.equal(delivered.length, 1);
  assert.doesNotMatch(delivered[0], /已审正文/u);
  assert.deepEqual(saves, []);
  await receive('ok');
  assert.equal(delivered[1], '已审正文');
  assert.deepEqual(saves, ['已审正文']);
  await receive('revoked');
  assert.equal(delivered.length, 2);
  assert.equal(saves.length, 1);
  assert.deepEqual(seen, Array(3).fill(['generation', 'review']).flat());
});

test('non-stream review headers without a verdict body cannot extend the initial deadline', { timeout: 5000 }, async t => {
  const posts = [];
  const server = createServer(async (req, res) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    posts.push(body);
    if (body.model === 'unavailable') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.flushHeaders();
      return;
    }
    res.end(await packet('chat', verdictText(), [], { stream: false }).text());
  });
  const { origin } = await accountClient(t, server);
  t.after(() => server.closeAllConnections());
  const candidate = model => ({ id: model, model, base: origin, protocol: 'chat' });
  const answer = responder({ reply: { mode: 'model' } }, {
    pool: [candidate('writer')], reviewPool: [{ ...candidate('unavailable'), ttftTimeoutMs: 500 }, candidate('backup')],
  });
  const budget = modelBudget();
  const response = await answer('待审核数据', [], '审核', { purpose: 'audit', generationBudget: budget, signal: AbortSignal.timeout(3500) });
  assert.equal(response, verdictText());
  assert.deepEqual(posts.map(body => body.model), ['unavailable', 'backup']);
  assert.ok(posts.every(body => !body.stream && !body.tools));
  assert.equal(budget.taskUsage().reviewed, 2);
  assert.equal(budget.taskUsage().generated, 0);
});
