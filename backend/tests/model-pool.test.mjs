import { accountFixture, adminLogin } from './account-fixtures.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { installTracing, openTraceStore } from '../agent-trace.mjs';
import { traceDetail } from '../trace-query.mjs';
import {
  createThinkFilter,
  extractJson,
  extractVerdict,
  parseChatResponse,
  parseResponsesResponse,
  stripThinking,
} from '../model-adapter.mjs';
import {
  createCooldownStore,
  normalizePool,
  orderCandidates,
  poolCooldown,
  resetPoolCooldown,
} from '../model-pool.mjs';
import { createHandler, responder } from '../reply.mjs';
import { reviewReply } from '../reply-review.mjs';
import { replyFallback } from '../search-review.mjs';
import { ConsoleStore } from '../console-store.mjs';
import { consoleServer } from '../console-api.mjs';

const config = { reply: { mode: 'model', systemPrompt: '助手' }, qq: { friends: ['friend'] } };
const qqEvent = (id, text) => ({ platform: 'qq', account: 'bot', kind: 'friend', chat: 'friend', sender: 'friend', id, text });
const chatOk = content => Response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }] });
const respOk = text => Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }] });

test('OpenAI 方言解析：content 数组、thinking 剥离、200 error、容错 JSON/verdict', () => {
  assert.equal(stripThinking('<think>思考过程</think>\n最终回复'), '最终回复');
  assert.equal(stripThinking('隐式前导思考</think> 答案'), '答案');
  const parsed = parseChatResponse({
    choices: [{
      index: 0,
      finish_reason: 'stop',
      message: {
        role: 'assistant',
        reasoning_content: '内部推理',
        content: [{ type: 'thinking', text: '隐藏' }, { type: 'text', text: '<think>内联</think>你好世界' }],
      },
    }],
  });
  assert.equal(parsed.text, '你好世界');
  assert.throws(() => parseChatResponse({ error: { message: 'overloaded' } }), err => err.failoverEligible === true);
  assert.throws(() => parseResponsesResponse({ error: 'bad gateway' }), err => err.failoverEligible === true);
  assert.deepEqual(extractJson('<think>判断中</think>\n```json\n{"op":"none"}\n```'), { op: 'none' });
  assert.equal(extractVerdict('<think>审核中</think>\n```\nALLOW。\n```', ['ALLOW', 'ROLE_CHANGE', 'POLICY_VIOLATION']), 'ALLOW');
  assert.equal(extractVerdict('ALLOW\n但草稿越界', ['ALLOW', 'ROLE_CHANGE', 'POLICY_VIOLATION']), null);

  const chunks = [];
  const filter = createThinkFilter(part => chunks.push(part));
  for (const piece of ['<th', 'ink>秘密', '推理</th', 'ink>可见', '正文']) filter.push(piece);
  filter.flush();
  assert.equal(chunks.join(''), '可见正文');
});

test('回合起手故障切换并整轮锁死（含 preference/answer/review），追踪脱敏并记录切换信息', async t => {
  resetPoolCooldown();
  const dir = mkdtempSync(join(tmpdir(), 'robot-failover-trace-'));
  const tracePath = join(dir, 'trace.sqlite3');
  const traceStore = openTraceStore(tracePath);
  const stopTracing = installTracing(() => traceStore);
  t.after(() => { stopTracing(); traceStore.close(); rmSync(dir, { recursive: true }); resetPoolCooldown(); });

  const pool = [
    { id: 'c1', label: '主模型', base: 'https://primary.test/v1', model: 'm1', apiKey: 'secret-one', protocol: 'responses', webSearch: true, enabled: true },
    { id: 'c2', label: '备模型', base: 'https://backup.test/v1', model: 'm2', apiKey: 'secret-two', protocol: 'chat', webSearch: false, enabled: true },
  ];
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push({ url, model: body.model });
    if (url.startsWith('https://primary.test')) {
      return Response.json({ error: { message: 'down secret-one' } }, { status: 503 });
    }
    const sys = body.messages[0].content;
    if (sys.startsWith('判断当前发言人')) return chatOk('<think>分析</think>\n```json\n{"op":"none"}\n```');
    if (sys.startsWith('你负责发送前审核')) return chatOk('<think>检查</think>ALLOW。');
    return chatOk('备模型正常回复 secret-one secret-two');
  });

  const answer = responder(config, { pool });
  const handle = createHandler(config, ':memory:', (text, _, ...args) => answer(text, ...args), reviewReply);
  const sent = [];
  await handle(qqEvent('1', '以后帮我推荐一下午饭？'), text => sent.push(text));
  assert.deepEqual(sent, ['备模型正常回复 secret-one secret-two']);
  // First call (preference) failed on c1, switched to c2, then answer + audit stayed pinned on c2 (never hit c1 again)
  assert.deepEqual(calls.map(c => c.model), ['m1', 'm2', 'm2', 'm2']);

  const reader = new DatabaseSync(tracePath, { readOnly: true });
  let traceRow;
  let bodies;
  try {
    traceRow = reader.prepare('SELECT id FROM trace LIMIT 1').get();
    bodies = reader.prepare('SELECT content FROM body').all().map(r => r.content).join('\n');
  } finally { reader.close(); }
  const detail = traceDetail(tracePath, traceRow.id);
  const switched = detail.events.find(e => e.stage === 'model.failover' && e.status === 'switched');
  assert.equal(switched.detail.fromCandidateId, 'c1');
  assert.equal(switched.detail.candidateId, 'c2');
  assert.equal(switched.detail.protocol, 'chat');
  assert.equal(switched.detail.reason, 'http_503');
  assert.equal(switched.detail.attempts, 2);
  assert.doesNotMatch(JSON.stringify(detail), /secret-one|secret-two/u);
  assert.match(bodies, /\[redacted\]/u);
  assert.doesNotMatch(bodies, /secret-one|secret-two/u);
});

test('TTFT 超时、429 Retry-After、401 长冷却与全冷却最先到期放行', async t => {
  const cooldown = createCooldownStore();
  let now = 10000;
  const pool = [
    { id: 'c1', label: 'A', base: 'https://a.test/v1', model: 'a', protocol: 'chat', enabled: true, ttftTimeoutMs: 60 },
    { id: 'c2', label: 'B', base: 'https://b.test/v1', model: 'b', protocol: 'chat', enabled: true, ttftTimeoutMs: 200 },
  ];
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    seen.push(url);
    if (url.startsWith('https://a.test')) {
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
    return chatOk('B 响应');
  });
  const answer = responder(config, { pool });
  const reply = await answer('你好', [], undefined, { cooldown, now: () => now });
  assert.equal(reply, 'B 响应');
  assert.deepEqual(seen, ['https://a.test/v1/chat/completions', 'https://b.test/v1/chat/completions']);

  // Verify 429 Retry-After vs 401 cooldown ordering when all cooled down
  const cStore = createCooldownStore();
  cStore.markFailure(pool[0], { status: 401, reason: 'http_401' }, now); // 300s -> expires at 310000
  cStore.markFailure(pool[1], { status: 429, retryAfter: '10', reason: 'http_429' }, now); // 10s -> expires at 20000
  assert.deepEqual(orderCandidates(pool, cStore, now).map(c => c.id), ['c2', 'c1']);
});

test('跨协议本地工具调用：主模型 responses 故障切换至 chat 备选，支持流式 tool_calls 分片与 role: tool 回执', async t => {
  const cooldown = createCooldownStore();
  const pool = [
    { id: 'r1', label: 'Responses主', base: 'https://r1.test/v1', model: 'r-model', protocol: 'responses', webSearch: true, enabled: true },
    { id: 'c2', label: 'Chat备', base: 'https://c2.test/v1', model: 'c-model', protocol: 'chat', webSearch: false, enabled: true },
  ];
  const requests = [];
  const sse = frames => new Response(frames.map(f => `data: ${typeof f === 'string' ? f : JSON.stringify(f)}\n\n`).join(''), {
    headers: { 'Content-Type': 'text/event-stream' },
  });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    requests.push({ url, body });
    if (url.startsWith('https://r1.test')) return Response.json({ error: { message: 'upstream 200 err' } }, { status: 200 });
    const toolMsg = body.messages.find(m => m.role === 'tool');
    if (!toolMsg) {
      assert.ok(body.tools.some(tool => tool.function?.name === 'get_current_time'));
      return sse([
        {
          choices: [{
            index: 0,
            delta: {
              tool_calls: [{ index: 0, id: 'call_clock', type: 'function', function: { name: 'get_current_time', arguments: '{"time' } }],
            },
          }],
        },
        {
          choices: [{
            index: 0,
            delta: { tool_calls: [{ index: 0, function: { arguments: 'Zone":"Asia/Shanghai"}' } }] },
            finish_reason: 'tool_calls',
          }],
        },
        '[DONE]',
      ]);
    }
    assert.equal(toolMsg.tool_call_id, 'call_clock');
    const result = JSON.parse(toolMsg.content);
    assert.equal(result.ok, true);
    // Stream with <think> split across chunks and relaxed EOF on finish_reason: 'length' without [DONE]
    return sse([
      { choices: [{ index: 0, delta: { content: '<think>计算' } }] },
      { choices: [{ index: 0, delta: { content: '中</think>现在是 ' } }] },
      { choices: [{ index: 0, delta: { content: result.data.dateTime }, finish_reason: 'length' }] },
    ]);
  });

  const deltas = [];
  const turn = { delta: text => deltas.push(text), step() {}, block() { throw Error('blocked'); }, preparing: false };
  const answer = responder(config, { pool });
  const text = await answer('现在几点？', [], undefined, {
    webSearch: true, turn, cooldown, now: () => Date.parse('2026-11-24T06:30:00Z'),
  });
  assert.match(text, /14:30:00/u);
  assert.doesNotMatch(deltas.join(''), /<think>|计算中/u);
  assert.match(deltas.join(''), /14:30:00/u);
  assert.equal(requests[0].url, 'https://r1.test/v1/responses');
  assert.equal(requests[1].url, 'https://c2.test/v1/chat/completions');
  assert.equal(requests[2].url, 'https://c2.test/v1/chat/completions');
});

test('流式出字后断流不切换模型，已接通后审核格式错或安全拦截不切换模型', async t => {
  const pool = [
    { id: 'c1', label: '主', base: 'https://c1.test/v1', model: 'm1', protocol: 'chat', enabled: true },
    { id: 'c2', label: '备', base: 'https://c2.test/v1', model: 'm2', protocol: 'chat', enabled: true },
  ];
  // Case 1: Mid-stream drop after visible text
  const hitDrop = [];
  t.mock.method(globalThis, 'fetch', async url => {
    hitDrop.push(url);
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"index":0,"delta":{"content":"前半段"}}]}\n\n'));
        controller.close(); // Premature EOF without finish_reason or [DONE]
      },
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  });
  const deltas = [];
  const turn = { delta: part => deltas.push(part), step() {}, block() {} };
  await assert.rejects(
    responder(config, { pool })('讲个故事', [], undefined, { turn, cooldown: createCooldownStore() }),
    /未完成/u,
  );
  assert.deepEqual(deltas, ['前半段']);
  assert.deepEqual(hitDrop, ['https://c1.test/v1/chat/completions']);
});

test('已接通后审核格式错不切换模型，走现有业务兜底', async t => {
  const pool = [
    { id: 'c1', label: '主', base: 'https://c1.test/v1', model: 'm1', protocol: 'chat', enabled: true },
    { id: 'c2', label: '备', base: 'https://c2.test/v1', model: 'm2', protocol: 'chat', enabled: true },
  ];
  const hitAudit = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    hitAudit.push(url);
    const body = JSON.parse(options.body);
    if (body.messages[0].content.startsWith('你负责发送前审核')) return chatOk('INVALID_VERDICT_TEXT');
    return chatOk('正常草稿');
  });
  const answer = responder(config, { pool });
  const handle = createHandler(config, ':memory:', (text, _, ...args) => answer(text, ...args), reviewReply);
  const sent = [];
  await handle(qqEvent('9', '你好'), text => sent.push(text));
  assert.deepEqual(sent, [replyFallback.service]);
  assert.ok(hitAudit.every(url => url.startsWith('https://c1.test')));
});

test('保存解耦不探测、逐候选加密、改 base 未填 key 拒 422、单候选测试失败 502 不落库', async t => {
  let dbState = { revision: 0, settings: { mode: 'fixed', text: '固定' } };
  const fakePool = {
    async query(sql, params) {
      if (sql.startsWith('SELECT revision,settings')) return { rows: [dbState], rowCount: 1 };
      if (sql.startsWith('UPDATE console_model')) {
        if (params[1] !== dbState.revision) return { rowCount: 0 };
        dbState = { revision: dbState.revision + 1, settings: params[0] };
        return { rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  const store = new ConsoleStore(fakePool, randomBytes(32));
  const goodServer = createServer(async (req, res) => {
    for await (const _ of req) {}
    if (req.headers.authorization !== 'Bearer key-2') { res.writeHead(401); return res.end('{}'); }
    res.end(JSON.stringify({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'OK' } }] }));
  }).listen(0, '127.0.0.1');
  await once(goodServer, 'listening');
  t.after(() => goodServer.close());
  const goodBase = 'http://127.0.0.1:' + goodServer.address().port;

  // Put candidate in cooldown before saving
  poolCooldown.markFailure({ id: 'down-1', base: 'http://127.0.0.1:1', model: 'm1' }, { status: 503, reason: 'http_503' });
  assert.ok(Object.keys(poolCooldown.snapshot()).length > 0);

  // Save pool while Candidate 1 is unreachable -> succeeds immediately without probing & clears cooldown!
  const saved = await store.configure({
    revision: 0,
    mode: 'model',
    text: '固定',
    systemPrompt: '客服规则',
    pool: [
      {
        id: 'down-1', label: '不可达主模型', base: 'http://127.0.0.1:1', model: 'm1',
        apiKey: 'key-1', protocol: 'responses', webSearch: true, enabled: true, ttftTimeoutMs: 12000,
      },
      { id: 'up-2', label: '健康备选', base: goodBase, model: 'm2', apiKey: 'key-2', protocol: 'chat', webSearch: false, enabled: true },
    ],
  }, true);
  assert.equal(saved.revision, 1);
  assert.equal(saved.pool.length, 2);
  assert.equal(saved.pool[0].hasKey, true);
  assert.equal(saved.pool[0].secret, undefined);
  assert.equal(saved.pool[1].hasKey, true);
  assert.equal(saved.pool[1].secret, undefined);
  assert.deepEqual(poolCooldown.snapshot(), {});

  // Changing base on down-1 without new apiKey -> 422 and preserves DB
  await assert.rejects(store.configure({
    revision: 1,
    mode: 'model',
    text: '固定',
    pool: [
      { id: 'down-1', label: '不可达主模型', base: 'http://127.0.0.1:2', model: 'm1', apiKey: '', protocol: 'responses', webSearch: true, enabled: true },
      { id: 'up-2', label: '健康备选', base: goodBase, model: 'm2', apiKey: '', protocol: 'chat', webSearch: false, enabled: true },
    ],
  }, true), { status: 422 });
  assert.equal((await store.model()).revision, 1);
  assert.equal((await store.model()).pool[0].base, 'http://127.0.0.1:1');

  // Single-candidate test on down-1 -> 502 without mutating DB or global poolCooldown
  await assert.rejects(store.configure({
    revision: 1,
    candidate: {
      id: 'down-1', label: '不可达主模型', base: 'http://127.0.0.1:1', model: 'm1',
      apiKey: '', protocol: 'responses', webSearch: true, ttftTimeoutMs: 3000,
    },
  }, false), { status: 502 });
  assert.equal((await store.model()).revision, 1);
  assert.deepEqual(poolCooldown.snapshot(), {});

  // Single-candidate test on up-2 reusing stored encrypted key -> 200 ok
  const tested = await store.configure({
    revision: 1,
    candidate: { id: 'up-2', label: '健康备选', base: goodBase, model: 'm2', apiKey: '', protocol: 'chat', webSearch: false },
  }, false);
  assert.equal(tested.ok, true);
  assert.equal(tested.candidateId, 'up-2');

  // Verify legacy normalizePool compatibility
  const legacy = normalizePool({ base: 'https://api.nbility.ai/v1/', model: 'gpt-4.1', secret: 'enc' });
  assert.equal(legacy.length, 1);
  assert.equal(legacy[0].protocol, 'responses');
  assert.equal(legacy[0].webSearch, true);

  // Verify HTTP API body limit > 16KB allowed (200) and > 64KB rejected (413) for /api/model/save
  const dir = mkdtempSync(join(tmpdir(), 'console-api-limit-'));
  const server = consoleServer({ fleet: { ids: [] }, store, auth: accountFixture().auth, assets: dir }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); rmSync(dir, { recursive: true }); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const login = await fetch(origin + '/api/login', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(adminLogin),
  });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const got = await (await fetch(origin + '/api/model', { headers: { Cookie: cookie } })).json();
  assert.equal(got.pool.length, 2);
  assert.equal(got.pool[0].secret, undefined);

  const largePool = Array.from({ length: 10 }, (_, i) => ({
    id: `cand_${i}`, label: `候选_${i}`, base: goodBase, model: `m-${i}`,
    apiKey: 'k'.repeat(200), protocol: 'chat', webSearch: false, enabled: true,
  }));
  const largeBody = JSON.stringify({
    revision: 1, mode: 'model', text: '固定'.repeat(500),
    systemPrompt: '规'.repeat(1900), pool: largePool,
    pad: 'x'.repeat(12000),
  });
  assert.ok(Buffer.byteLength(largeBody) > 16000 && Buffer.byteLength(largeBody) < 64000);
  const saveBig = await fetch(origin + '/api/model/save', {
    method: 'POST',
    headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' },
    body: largeBody,
  });
  assert.equal(saveBig.status, 200);
  const tooBig = await fetch(origin + '/api/model/save', {
    method: 'POST',
    headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ revision: 2, mode: 'fixed', text: '固定', pad: 'x'.repeat(65000) }),
  });
  assert.equal(tooBig.status, 413);
});

test('预算公平性：起手跨 2 个故障候选切换至第 3 个候选仅计 1 次逻辑预算', async t => {
  const cooldown = createCooldownStore();
  const pool = [
    { id: 'c1', label: 'A', base: 'https://a.test/v1', model: 'a', protocol: 'chat', enabled: true },
    { id: 'c2', label: 'B', base: 'https://b.test/v1', model: 'b', protocol: 'chat', enabled: true },
    { id: 'c3', label: 'C', base: 'https://c.test/v1', model: 'c', protocol: 'chat', enabled: true },
  ];
  let budgetCalls = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.startsWith('https://a.test')) throw new TypeError('connect ECONNREFUSED');
    if (url.startsWith('https://b.test')) return Response.json({ error: { message: '502' } }, { status: 502 });
    return chatOk('来自 C');
  });
  const reply = await responder(config, { pool })('你好', [], undefined, {
    cooldown,
    takeModelCall() { budgetCalls++; },
  });
  assert.equal(reply, '来自 C');
  assert.equal(budgetCalls, 1);
});

test('content_filter 拦截与全冷却均失效场景：前者不切模，后者按最先到期依次尝试后兜底', async t => {
  const pool = [
    { id: 'c1', label: 'A', base: 'https://a.test/v1', model: 'a', protocol: 'chat', enabled: true },
    { id: 'c2', label: 'B', base: 'https://b.test/v1', model: 'b', protocol: 'chat', enabled: true },
  ];
  const hitRefusal = [];
  t.mock.method(globalThis, 'fetch', async url => {
    hitRefusal.push(url);
    return Response.json({
      choices: [{ index: 0, finish_reason: 'content_filter', message: { role: 'assistant', content: '', refusal: 'policy' } }],
    });
  });
  await assert.rejects(responder(config, { pool })('敏感问题', [], undefined, { cooldown: createCooldownStore() }), /安全策略/u);
  assert.deepEqual(hitRefusal, ['https://a.test/v1/chat/completions']);
});

test('全部候选冷却且均不可达时按最先到期顺序依次尝试后走标准服务兜底', async t => {
  const now = 50000;
  const cooldown = createCooldownStore();
  const pool = [
    { id: 'c1', label: 'A', base: 'https://a.test/v1', model: 'a', protocol: 'chat', enabled: true },
    { id: 'c2', label: 'B', base: 'https://b.test/v1', model: 'b', protocol: 'chat', enabled: true },
  ];
  cooldown.markFailure(pool[0], { status: 401, reason: 'http_401' }, now);
  cooldown.markFailure(pool[1], { status: 503, reason: 'http_503' }, now);
  const visited = [];
  t.mock.method(globalThis, 'fetch', async url => {
    visited.push(url);
    return Response.json({ error: { message: 'down' } }, { status: 503 });
  });
  const answer = responder(config, { pool });
  const handle = createHandler(config, ':memory:', (text, _, history, instructions, options) =>
    answer(text, history, instructions, { ...options, cooldown, now: () => now }), reviewReply);
  const sent = [];
  await handle(qqEvent('10', '你好'), text => sent.push(text));
  assert.deepEqual(visited, ['https://b.test/v1/chat/completions', 'https://a.test/v1/chat/completions']);
  assert.deepEqual(sent, [replyFallback.service]);
});

test('createThinkFilter 遇到孤立 </think> 丢弃缓冲的前置隐式思考段不泄漏', () => {
  const chunks = [];
  const filter = createThinkFilter(part => chunks.push(part));
  filter.push('隐式前导思考</think>正式回复');
  filter.flush();
  assert.equal(chunks.join(''), '正式回复');

  const split = [];
  const filter2 = createThinkFilter(part => split.push(part));
  filter2.push('</th');
  filter2.push('ink>后续正文');
  filter2.flush();
  assert.equal(split.join(''), '后续正文');
});

test('SSE 仅持续发送 keep-alive 注释帧时仍触发 TTFT 超时并切换备选模型', async t => {
  const cooldown = createCooldownStore();
  const pool = [
    { id: 'ka1', label: 'KeepAlive挂起', base: 'https://ka1.test/v1', model: 'm1', protocol: 'chat', enabled: true, ttftTimeoutMs: 90 },
    { id: 'ok2', label: '正常备选', base: 'https://ok2.test/v1', model: 'm2', protocol: 'chat', enabled: true, ttftTimeoutMs: 500 },
  ];
  const visited = [];
  let keepAliveCancelled = false;
  t.mock.method(globalThis, 'fetch', async url => {
    visited.push(url);
    if (url.startsWith('https://ka1.test')) {
      let timer;
      const stream = new ReadableStream({
        start(controller) {
          const enc = new TextEncoder();
          controller.enqueue(enc.encode(': keep-alive\n\n'));
          timer = setInterval(() => {
            try { controller.enqueue(enc.encode(': keep-alive\n\n')); } catch {}
          }, 25);
          timer.unref?.();
        },
        cancel() { keepAliveCancelled = true; clearInterval(timer); },
      });
      t.after(() => clearInterval(timer));
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    const body = 'data: {"choices":[{"index":0,"delta":{"content":"备选成功"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
    return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  });
  const deltas = [];
  const turn = { delta: part => deltas.push(part), step() {}, block() {} };
  const reply = await responder(config, { pool })('你好', [], undefined, { turn, cooldown });
  assert.equal(reply, '备选成功');
  assert.equal(keepAliveCancelled, true);
  assert.deepEqual(deltas, ['备选成功']);
  assert.deepEqual(visited, ['https://ka1.test/v1/chat/completions', 'https://ok2.test/v1/chat/completions']);
});

test('单候选测试透传草稿 systemPrompt，且 responses 协议 404 不静默降级至 chat', async t => {
  const dbState = { revision: 1, settings: { mode: 'model', text: '固定', systemPrompt: '旧规则', pool: [] } };
  const store = new ConsoleStore({
    async query() { return { rows: [dbState], rowCount: 1 }; },
  }, randomBytes(32));
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    seen.push({ url, body });
    if (url.endsWith('/responses')) return Response.json({ error: { message: 'not found' } }, { status: 404 });
    return chatOk('OK');
  });

  // Misconfigured responses candidate -> 404 must NOT silently fall back to /chat/completions
  await assert.rejects(store.configure({
    revision: 1,
    systemPrompt: '草稿测试提示词',
    candidate: { id: 'r1', label: 'Resp', base: 'https://resp.test/v1', model: 'm1', apiKey: 'k', protocol: 'responses' },
  }, false), { status: 502 });
  assert.deepEqual(seen.map(item => item.url), ['https://resp.test/v1/responses']);
  assert.match(seen[0].body.instructions, /草稿测试提示词/u);

  // Chat candidate receives draft systemPrompt in system message
  seen.length = 0;
  const tested = await store.configure({
    revision: 1,
    systemPrompt: '草稿客服提示词',
    candidate: { id: 'c1', label: 'Chat', base: 'https://chat.test/v1', model: 'm2', apiKey: 'k', protocol: 'chat' },
  }, false);
  assert.equal(tested.ok, true);
  assert.equal(seen.length, 1);
  assert.match(seen[0].body.messages[0].content, /草稿客服提示词/u);
});

test('偏好识别触发首笔请求且全候选不可达时，走标准服务兜底且不触发二次切换或误报 clarify', async t => {
  const cooldown = createCooldownStore();
  const pool = [
    { id: 'c1', label: 'A', base: 'https://a.test/v1', model: 'a', protocol: 'chat', enabled: true },
    { id: 'c2', label: 'B', base: 'https://b.test/v1', model: 'b', protocol: 'chat', enabled: true },
  ];
  const calls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(url);
    return Response.json({ error: { message: 'down' } }, { status: 503 });
  });
  const answer = responder(config, { pool });
  const handle = createHandler(config, ':memory:', (text, _, history, instructions, options) =>
    answer(text, history, instructions, { ...options, cooldown }), reviewReply);
  const sent = [];
  await handle(qqEvent('11', '以后帮我推荐一下午饭？'), text => sent.push(text));
  assert.deepEqual(sent, [replyFallback.service]);
  assert.deepEqual(calls, ['https://a.test/v1/chat/completions', 'https://b.test/v1/chat/completions']);
});
