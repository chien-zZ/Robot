import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import {
  extractVerdict,
  parseChatResponse,
  parseResponsesResponse,
  upstreamErrorPayload,
} from '../model-adapter.mjs';
import {
  classifyFailoverError,
  createCooldownStore,
  normalizePool,
} from '../model-pool.mjs';
import { ModelBudgetExceeded } from '../model-budget.mjs';
import { responder } from '../reply.mjs';
import { reviewReply } from '../reply-review.mjs';
import { ConsoleStore } from '../console-store.mjs';

const config = { reply: { mode: 'model', systemPrompt: '助手' }, qq: { friends: ['friend'] } };
const chatOk = content => Response.json({
  choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
});
const respOk = text => Response.json({
  status: 'completed',
  output: [{ type: 'message', content: [{ type: 'output_text', text }] }],
});
const sse = frames => new Response(
  frames.map(f => `data: ${typeof f === 'string' ? f : JSON.stringify(f)}\n\n`).join(''),
  { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
);

test('F1/F3/F4/F7: 角色空帧不提前锁死、单行围栏判定词、Responses 失败包与尾部无空行 SSE', async t => {
  assert.equal(extractVerdict('```ALLOW```', ['ALLOW', 'ROLE_CHANGE', 'POLICY_VIOLATION']), 'ALLOW');
  assert.equal(upstreamErrorPayload({ status: 'failed', output: [], error: null }), '上游模型执行失败');
  assert.throws(() => parseResponsesResponse({ status: 'failed', output: [], error: null }), err => err.failoverEligible === true);

  // Defensive guards on malformed tool_calls / non-array content
  const safeChat = parseChatResponse({
    choices: [{ index: 0, finish_reason: 'stop', message: { content: '正常', tool_calls: [null] } }],
  });
  assert.equal(safeChat.text, '正常');
  assert.deepEqual(safeChat.toolCalls, []);
  const safeResp = parseResponsesResponse({
    status: 'completed',
    output: [{ type: 'message', content: 'non-array' }, { type: 'message', content: [{ type: 'output_text', text: '好' }] }],
  });
  assert.equal(safeResp.text, '好');

  // Role-only delta followed by error frame fails over to backup; backup sends trailing frame without blank line
  const pool = [
    { id: 'c1', label: '主', base: 'https://c1.test/v1', model: 'm1', protocol: 'chat', enabled: true },
    { id: 'c2', label: '备', base: 'https://c2.test/v1', model: 'm2', protocol: 'chat', enabled: true },
  ];
  const seen = [];
  t.mock.method(globalThis, 'fetch', async url => {
    seen.push(url);
    if (url.startsWith('https://c1.test')) {
      return sse([
        { choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] },
        { error: { message: 'overloaded after role frame' } },
      ]);
    }
    const raw = 'data: {"choices":[{"index":0,"delta":{"content":"备选正文"},"finish_reason":"stop"}]}';
    return new Response(raw, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  });
  const deltas = [];
  const turn = { delta: p => deltas.push(p), step() {}, block() {} };
  const reply = await responder(config, { pool })('你好', [], undefined, { turn, cooldown: createCooldownStore() });
  assert.equal(reply, '备选正文');
  assert.deepEqual(deltas, ['备选正文']);
  assert.deepEqual(seen, ['https://c1.test/v1/chat/completions', 'https://c2.test/v1/chat/completions']);
});

test('F6/R43: responses webSearch=false 不传 web_search，supplementSearch 跳过非搜索候选不误锁', async t => {
  const pool = [
    { id: 'c1', label: 'Chat', base: 'https://chat.test/v1', model: 'c1', protocol: 'chat', webSearch: false, enabled: true },
    { id: 'r1', label: 'RespNoSearch', base: 'https://r-no.test/v1', model: 'r1', protocol: 'responses', webSearch: false, enabled: true },
    { id: 'r2', label: 'RespSearch', base: 'https://r-yes.test/v1', model: 'r2', protocol: 'responses', webSearch: true, enabled: true },
  ];
  const hits = [];
  t.mock.method(globalThis, 'fetch', async (url, opt) => {
    const body = JSON.parse(opt.body);
    hits.push({ url, tools: body.tools });
    return Response.json({
      status: 'completed',
      output: [
        { type: 'web_search_call', status: 'completed', results: [{ url: 'https://example.com', title: 'T', snippet: '新事实' }] },
        { type: 'message', content: [{ type: 'output_text', text: '结论' }] },
      ],
    });
  });

  // Unpinned supplementSearch skips c1 and r1, hits r2 directly
  const excerpts = await responder(config, { pool })('查事实', [], undefined, {
    supplement: true, cooldown: createCooldownStore(),
  });
  assert.equal(excerpts.length, 1);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].url, 'https://r-yes.test/v1/responses');

  // Pool with no webSearch candidates returns [] with 0 fetch calls
  const noSearchExcerpts = await responder(config, { pool: [pool[0], pool[1]] })('查事实', [], undefined, {
    supplement: true, cooldown: createCooldownStore(),
  });
  assert.deepEqual(noSearchExcerpts, []);
  assert.equal(hits.length, 1);

  // responses candidate with webSearch=false sends local tools without web_search
  await responder(config, { pool: [pool[1]] })('你好', [], undefined, {
    webSearch: true, cooldown: createCooldownStore(),
  });
  assert.equal(hits[1].url, 'https://r-no.test/v1/responses');
  assert.ok(!hits[1].tools.some(tool => tool.type === 'web_search'));
  assert.ok(hits[1].tools.some(tool => tool.name === 'get_current_time'));
});

test('F8/R44: 调用方取消不切模不污染冷却、已锁候选故障记冷却、预算超限与内部 TypeError 不切模', async t => {
  assert.equal(classifyFailoverError(new ModelBudgetExceeded()).reason, 'budget_exceeded');
  assert.equal(classifyFailoverError(new TypeError("Cannot read properties of null (reading 'foo')")).eligible, false);

  const cooldown = createCooldownStore();
  const pool = [
    { id: 'c1', label: 'A', base: 'https://a.test/v1', model: 'a', protocol: 'chat', enabled: true },
    { id: 'c2', label: 'B', base: 'https://b.test/v1', model: 'b', protocol: 'chat', enabled: true },
  ];
  const ac = new AbortController();
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    calls.push(url);
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      setTimeout(() => ac.abort(new DOMException('cancelled', 'AbortError')), 15);
    });
  });
  await assert.rejects(responder(config, { pool })('你好', [], undefined, { signal: ac.signal, cooldown }));
  assert.deepEqual(calls, ['https://a.test/v1/chat/completions']);
  assert.deepEqual(cooldown.snapshot(), {});

  // Pinned candidate hitting 503 mid-turn stays pinned (no switch) AND records cooldown for next turn
  const pinnedSession = { candidate: normalizePool({ pool })[0], pinned: true };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ error: { message: 'boom' } }, { status: 503 }));
  await assert.rejects(responder(config, { pool })('后续', [], undefined, { modelSession: pinnedSession, cooldown }));
  assert.ok(Object.keys(cooldown.snapshot()).length === 1);
});

test('F9/R40/R41/R46/R47: chat tools 降级、runPlainCompletion 404 降级、non_sse/invalid_json 切换、search-review 围栏 JSON', async t => {
  const cooldown = createCooldownStore();
  // R40: chat tools_rejected -> retries tool-free on '你好', stops on '现在几点？'
  const chatPool = [{ id: 'c1', label: 'C', base: 'https://c.test/v1', model: 'm1', protocol: 'chat', enabled: true }];
  const chatBodies = [];
  t.mock.method(globalThis, 'fetch', async (_, opt) => {
    const body = JSON.parse(opt.body);
    chatBodies.push(body);
    if (body.tools) return Response.json({ error: { message: 'unsupported tools' } }, { status: 400 });
    return chatOk('无工具正常回答');
  });
  assert.equal(await responder(config, { pool: chatPool })('你好', [], undefined, { webSearch: true, cooldown }), '无工具正常回答');
  assert.equal(chatBodies.length, 2);
  assert.equal(chatBodies[1].tools, undefined);
  assert.equal(await responder(config, { pool: chatPool })('现在几点？', [], undefined, { webSearch: true, cooldown }), '本轮无法确认实时时间。');

  // R41 + F9: runPlainCompletion charges both the rejected Responses POST and the Chat fallback.
  const respPool = [{ id: 'r1', label: 'R', base: 'https://r.test/v1', model: 'm1', protocol: 'responses', webSearch: true, enabled: true }];
  let budgetCount = 0;
  const post = t.mock.method(globalThis, 'fetch', async url => (
    url.endsWith('/responses') ? Response.json({}, { status: 404 }) : chatOk('降级成功')
  ));
  const fallbackReply = await responder(config, { pool: respPool })('你好', [], undefined, {
    purpose: 'answer', cooldown: createCooldownStore(), takeModelCall() { budgetCount++; },
  });
  assert.equal(fallbackReply, '降级成功');
  assert.equal(budgetCount, post.mock.callCount());
  assert.equal(budgetCount, 2);

  // R46: non_sse 200 in streaming mode and non-JSON HTML 200 in non-streaming mode both fail over
  const pair = [
    { id: 'p1', label: 'P1', base: 'https://p1.test/v1', model: 'm1', protocol: 'chat', enabled: true },
    { id: 'p2', label: 'P2', base: 'https://p2.test/v1', model: 'm2', protocol: 'chat', enabled: true },
  ];
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.startsWith('https://p1.test')) {
      return new Response('<html>gateway</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
    }
    return sse([{ choices: [{ index: 0, delta: { content: '流式切回成功' }, finish_reason: 'stop' }] }, '[DONE]']);
  });
  const turn = { delta() {}, step() {}, block() {} };
  assert.equal(await responder(config, { pool: pair })('测试', [], undefined, { turn, cooldown: createCooldownStore() }), '流式切回成功');

  t.mock.method(globalThis, 'fetch', async url => (
    url.startsWith('https://p1.test') ? new Response('<html>502</html>', { status: 200 }) : chatOk('非流式切回成功')
  ));
  assert.equal(await responder(config, { pool: pair })('测试', [], undefined, { cooldown: createCooldownStore() }), '非流式切回成功');

  // R47: search-review parses Markdown-fenced JSON verdict
  const audited = await reviewReply({
    question: '发布了么',
    history: [],
    draft: '官方已发布新版本。',
    rules: '遵守规则',
    excerpts: [{ url: 'https://example.com/news', title: 'News', excerpt: '官方已发布新版本。' }],
    currentDate: '2026-12-03',
    outputFormat: 'plain',
    complete: async () => '```json\n{"policy":"PASS","evidence":"SUPPORTED","issue":"","sourceIds":["S1"],"needsSearch":false,"query":""}\n```',
  });
  assert.match(audited.text, /官方已发布新版本/u);
  assert.match(audited.text, /https:\/\/example\.com\/news/u);
});

test('F10/F11/R42: 禁用候选跳过、legacy chat 能力不变量与 ConsoleStore 422 校验全覆盖', async t => {
  // F10: legacy api.nbility.ai with explicit protocol: 'chat' keeps webSearch: false
  const nbChat = normalizePool({ base: 'https://api.nbility.ai/v1', model: 'm', protocol: 'chat' });
  assert.equal(nbChat[0].protocol, 'chat');
  assert.equal(nbChat[0].webSearch, false);

  // R42: enabled: false candidate is skipped at runtime
  const pool = [
    { id: 'off', label: '禁用', base: 'https://off.test/v1', model: 'm0', protocol: 'chat', enabled: false },
    { id: 'on', label: '启用', base: 'https://on.test/v1', model: 'm1', protocol: 'chat', enabled: true },
  ];
  const called = [];
  t.mock.method(globalThis, 'fetch', async url => { called.push(url); return chatOk('来自启用'); });
  assert.equal(await responder(config, { pool })('你好', [], undefined, { cooldown: createCooldownStore() }), '来自启用');
  assert.deepEqual(called, ['https://on.test/v1/chat/completions']);

  // ConsoleStore 422 checks: all-disabled, duplicate id, >10, array ttftTimeoutMs, CR/LF in apiKey, normalized prev.base
  let dbState = {
    revision: 1,
    settings: {
      mode: 'model', text: '固定',
      pool: [{ id: 'c1', label: 'A', base: 'https://API.EXAMPLE.COM:443/v1', model: 'm1', secret: '', protocol: 'chat', webSearch: false, enabled: true }],
    },
  };
  const fakePool = {
    async query(sql, params) {
      if (sql.startsWith('SELECT')) return { rows: [dbState], rowCount: 1 };
      dbState = { revision: dbState.revision + 1, settings: params[0] };
      return { rowCount: 1 };
    },
  };
  const store = new ConsoleStore(fakePool, randomBytes(32));
  const baseCand = { id: 'c1', label: 'A', base: 'https://api.example.com/v1', model: 'm1', apiKey: 'k1', protocol: 'chat', enabled: true };
  // Save with secret first
  await store.configure({ revision: 1, mode: 'model', text: '固定', pool: [baseCand] }, true);
  // Save again with equivalent normalized base URL and empty apiKey -> should succeed (not false 422)
  const resaved = await store.configure({
    revision: 2, mode: 'model', text: '固定',
    pool: [{ ...baseCand, base: 'https://API.EXAMPLE.COM:443/v1/', apiKey: '' }],
  }, true);
  assert.equal(resaved.revision, 3);

  await assert.rejects(store.configure({ revision: 3, mode: 'model', text: '固定', pool: [{ ...baseCand, enabled: false }] }, true), { status: 422 });
  await assert.rejects(store.configure({ revision: 3, mode: 'model', text: '固定', pool: [baseCand, baseCand] }, true), { status: 422 });
  await assert.rejects(store.configure({
    revision: 3, mode: 'model', text: '固定',
    pool: Array.from({ length: 11 }, (_, i) => ({ ...baseCand, id: `c_${i}` })),
  }, true), { status: 422 });
  await assert.rejects(store.configure({
    revision: 3, mode: 'model', text: '固定', pool: [{ ...baseCand, ttftTimeoutMs: [5000] }],
  }, true), { status: 422 });
  await assert.rejects(store.configure({
    revision: 3, mode: 'model', text: '固定', pool: [{ ...baseCand, apiKey: 'bad\r\nkey' }],
  }, true), { status: 422 });
});
