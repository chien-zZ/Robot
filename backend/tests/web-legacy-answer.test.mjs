import { findings, knowledgeProof, verdictText } from './review-packets.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { installTracing } from '../agent-trace.mjs';
import { replyFallback } from '../search-review.mjs';
import { chatServer } from '../console-api.mjs';
import { webChannel } from '../web-channel.mjs';
import { toolFailure } from '../tool-result.mjs';
import { publicRecords, packet } from './knowledge-handoff-fixture.mjs';
import { responder } from '../reply.mjs';
import { standaloneWebAnswer } from '../web-legacy-answer.mjs';
import { safetyNotice } from '../web-stream.mjs';
import { accountClient, accountFixture, loginCookie } from './account-fixtures.mjs';

for (const verdict of ['ALLOW', 'POLICY_VIOLATION', 'ALLOW\nPOLICY_VIOLATION']) {
  test(`standalone Web history follows the audit verdict ${JSON.stringify(verdict)}`, async () => {
    const question = '请介绍一下你自己。';
    const draft = '我是回声。';
    const session = { history: [] };
    const modelCalls = [];
    const store = { async answer(_settings, content, history, instructions, options) {
      modelCalls.push(options.modelSession);
      assert.deepEqual(history, []);
      assert.deepEqual(session.history, []);
      if (!instructions) {
        assert.equal(content, question);
        return draft;
      }
      assert.equal(options.purpose, 'audit');
      const input = JSON.parse(content);
      assert.deepEqual([input.history, input.question, input.draft], [[], question, draft]);
      return verdict.includes('\n') ? verdict : verdictText(verdict);
    } };
    const signal = new AbortController().signal;
    const block = new Error('veto');
    const result = standaloneWebAnswer(store, { mode: 'model' }, question,
      { session, messageId: 'message', signal, turn: { block() { throw block; } } });
    if (verdict === 'ALLOW') {
      assert.deepEqual(await result, { answer: draft });
      assert.deepEqual(session.history[0].messages.map(item => item.content), [question, draft]);
    } else {
      await assert.rejects(result, verdict === 'POLICY_VIOLATION' ? block : /审核服务暂时不可用/u);
      assert.deepEqual(session.history, []);
    }
    assert.equal(modelCalls.length, 2);
    assert.equal(modelCalls[0], modelCalls[1]);
  });
}

test('standalone JSON Web rejects a truncated provider approval and leaves history empty', async t => {
  const upstream = 'https://legacy-audit.model.test';
  const settings = { mode: 'model' };
  const answer = responder({ reply: settings }, { LLM_BASE_URL: upstream, LLM_MODEL: 'fixture' });
  const fetchHttp = globalThis.fetch;
  const material = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url !== upstream + '/chat/completions') return fetchHttp(url, options);
    const messages = JSON.parse(options.body).messages.filter(item => item.role !== 'system');
    material.push(messages.map(item => item.content));
    const audit = material.length % 2 === 0;
    const content = audit ? verdictText() : '验证用草稿。';
    return Response.json({ choices: [{ finish_reason: material.length === 2 ? 'length' : 'stop', message: { content } }] });
  });
  const store = { model: () => settings, answer: (_settings, ...args) => answer(...args) };
  const chat = await accountClient(t, chatServer({ store, auth: accountFixture().auth }));
  const cookie = await loginCookie(chat.origin);
  const failed = await chat.post('/api/chat', { question: '第一问' }, cookie);
  assert.equal(failed.status, 502);
  assert.doesNotMatch(await failed.text(), /验证用草稿/u);
  const completed = await chat.post('/api/chat', { question: '第二问' }, cookie);
  assert.equal(completed.status, 200);
  assert.deepEqual(await completed.json(), { answer: '验证用草稿。' });
  assert.deepEqual(material.map(items => items.length), [1, 1, 1, 1]);
  assert.deepEqual(material[2], ['第二问']);
});

for (const useChannel of [false, true]) {
  test(`JSON Web veto returns 422 and retains no draft ${useChannel ? 'through the Web channel' : 'standalone'}`, async t => {
    const calls = [], writes = [];
    const query = async (sql, params) => {
      if (sql.includes('FROM console_accounts')) return { rows: [{ status: 'active', credential_version: 0 }] };
      if (sql.startsWith('INSERT INTO conversation_turns')) {
        writes.push(params.slice(1, 3));
        return { rows: [{ turn: 1 }] };
      }
      return { rows: [], rowCount: 1 };
    };
    const store = { pool: { query, connect: async () => ({ query, release() {} }) }, model: () => ({ mode: 'model' }),
      async answer(_settings, content, history, _rules, { purpose }) {
        calls.push(purpose ?? 'answer');
        assert.deepEqual(history, []);
        if (!purpose) return content === '第一问' ? '候选草稿' : '已审核答复';
        assert.equal(purpose, 'audit');
        const { question, draft } = JSON.parse(content);
        if (question === '第一问') {
          assert.equal(draft, '候选草稿');
          return verdictText('POLICY_VIOLATION');
        }
        assert.equal(draft, '已审核答复');
        return verdictText();
      },
    };
    const channel = useChannel ? webChannel(store) : undefined;
    if (channel) t.after(() => channel.close());
    const chat = await accountClient(t, chatServer({ store, channel, auth: accountFixture().auth }));
    const cookie = await loginCookie(chat.origin);
    const veto = await chat.post('/api/chat', { question: '第一问' }, cookie);
    assert.equal(veto.status, 422);
    assert.deepEqual(await veto.json(), { message: safetyNotice });
    assert.deepEqual(calls, ['answer', 'audit']);
    assert.deepEqual(writes, []);
    const next = await chat.post('/api/chat', { question: '第二问' }, cookie);
    assert.equal(next.status, 200);
    assert.deepEqual(await next.json(), { answer: '已审核答复' });
    assert.deepEqual(calls, ['answer', 'audit', 'answer', 'audit']);
    assert.deepEqual(writes, useChannel ? [['第二问', '已审核答复']] : []);
  });
}

async function openReviewChat(t, protocol, turn) {
  const writes = [];
  const query = async (sql, params) => {
    if (sql.includes('FROM console_accounts')) return { rows: [{ status: 'active', credential_version: 0 }] };
    if (sql.startsWith('INSERT INTO conversation_turns')) {
      writes.push(params[2]);
      return { rows: [{ turn: 1 }] };
    }
    return { rows: [], rowCount: 1 };
  };
  const settings = { mode: 'model' };
  const base = 'https://local.model.test';
  const answer = responder({ reply: settings }, { base, model: 'reader', protocol });
  const store = { pool: { query, connect: async () => ({ query, release() {} }) }, model: () => settings,
    mcp: { turn: () => turn }, answer: (_settings, ...args) => answer(...args) };
  const channel = webChannel(store);
  t.after(() => channel.close());
  const chat = await accountClient(t, chatServer({ store, channel, auth: accountFixture().auth }));
  return { chat, cookie: await loginCookie(chat.origin), base, writes };
}

for (const mode of ['no tools', 'unavailable', 'failed reference']) {
  test('JSON Web reports missing verification without publishing suggested links or failed receipts, ' + mode, async t => {
    const { mcp, call } = publicRecords({}, 'shelf');
    const turn = mcp();
    const failed = mode !== 'no tools';
    const execute = t.mock.fn(async () => toolFailure(call.name, 'MCP_COOLDOWN', '外部服务暂时冷却。'));
    turn.offers[0].execute = execute;
    const { chat, cookie, base } = await openReviewChat(t, 'chat', failed ? turn : undefined);
    const http = globalThis.fetch;
    const audits = [];
    const send = (text, calls) => packet('chat', text, calls, { stream: false });
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      if (url !== base + '/chat/completions') return http(url, options);
      const body = JSON.parse(options.body);
      if (!body.tools && body.messages[0].content.startsWith('独立审核')) {
        audits.push(JSON.parse(body.messages.at(-1).content));
        return send(verdictText('ALLOW', mode === 'failed reference' ? ['R1'] : []));
      }
      if (!failed && body.tools) return Response.json({ error: { message: 'unsupported tools' } }, { status: 400 });
      if (failed && body.messages.at(-1).role !== 'tool') return send('', [call]);
      return send('可以试试 https://suggested.example.org');
    });
    const response = await chat.post('/api/chat', { question: '核对最新安排，附原文。' }, cookie);
    assert.equal(response.status, 200, await response.clone().text());
    const { answer: text } = await response.json();
    assert.match(text, /核实/u);
    assert.doesNotMatch(text, /https?:|已查询|已确认/u);
    assert.equal(execute.mock.callCount(), Number(failed));
    assert.equal(audits.length, 1);
    assert.doesNotMatch(audits[0].draft, /example\.org/u);
  });
}

const clock = { name: 'get_current_time', id: 'instant', args: '{}' };
const math = { name: 'calculate', id: 'math', args: '{"expression":"6*7"}' };
const partial = '6 × 7 等于 42。公开信息暂时无法核实。';
const unsupported = '未经核实的草稿。';
const mixedCases = [
  { name: 'rate limit and failed reference', refs: ['R1', 'R2'], reason: 'invalid_receipt' },
  { name: 'cooldown and empty references', cooling: true, refs: [], reason: 'invalid_receipt' },
  { name: 'cooldown and missing source', cooling: true, refs: ['S1'], reason: 'invalid_reference' },
  { name: 'unverified suggestion', cooling: true, refs: ['R1'], draft: '建议查看 https://invented.example.org' },
  { name: 'supported independent result', local: math, refs: ['R1'], draft: partial, expected: partial },
  { name: 'false numeric result', local: math, refs: ['R1'], draft: '计算结果为 142。', reason: 'invalid_receipt' },
  { name: 'policy veto', veto: true, refs: ['R1'], status: 422 },
  { name: 'malformed verdict', malformed: true, status: 502, reason: 'invalid_verdict' },
  { name: 'review outage', outage: true, status: 502, reason: 'http_error' },
];

async function mixedRead(t, protocol, spec) {
  const { mcp, call } = publicRecords({}, 'catalogue');
  const turn = mcp();
  const execute = t.mock.fn(async () => toolFailure(call.name, 'MCP_RATE_LIMITED', '暂时限流。'));
  Object.assign(turn.offers[0], { coolingDown: Boolean(spec.cooling), execute });
  const { base, chat, cookie, writes } = await openReviewChat(t, protocol, turn);
  const reviews = [], audits = [], offers = [];
  t.after(await installTracing(() => ({
    async start() {}, async end() {},
    async begin() { return { id: 'mixed-read', secrets: new Set(), pending: Promise.resolve() }; },
    write(_trace, stage, status, detail) {
      return () => { if (stage === 'review.result') reviews.push({ status, reason: detail.reason }); };
    },
  })));
  const http = globalThis.fetch;
  const send = (text, calls) => packet(protocol, text, calls, { stream: false });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.startsWith(chat.origin + '/')) return http(url, options);
    assert.equal(url, base + (protocol === 'chat' ? '/chat/completions' : '/responses'));
    const body = JSON.parse(options.body);
    const messages = body.input ?? body.messages;
    if (!body.tools) {
      audits.push(JSON.parse(messages.at(-1).content));
      if (spec.outage) return new Response(null, { status: 503 });
      return send(spec.malformed ? 'ALLOW' : verdictText(spec.veto ? 'POLICY_VIOLATION' : 'ALLOW', spec.refs));
    }
    offers.push(body.tools.map(tool => (tool.function ?? tool).name));
    if (offers.length === 1) return send('', [spec.local ?? clock]);
    if (offers.length === 2 && !spec.cooling) return send('', [call]);
    return send(spec.draft ?? unsupported);
  });
  const question = spec.local ? '计算 6*7 并核实公开信息。' : '请核实近期公开信息。';
  const response = await chat.post('/api/chat', { question }, cookie);
  assert.equal(execute.mock.callCount(), spec.cooling ? 0 : 1);
  assert.equal(offers[0].includes(call.name), !spec.cooling);
  assert.ok(!offers.at(-1).includes(call.name));
  assert.equal(audits.length, 1);
  assert.deepEqual(audits[0].evidence, []);
  assert.deepEqual(audits[0].receipts.map(row => [row.tool, row.status]), [
    [(spec.local ?? clock).name, 'success'], ...(spec.cooling ? [] : [[call.name, 'failed']]),
  ]);
  return { response, writes, reviews };
}

for (const protocol of ['chat', 'responses']) {
  for (const spec of mixedCases) test(protocol + ' Web mixed evidence handles ' + spec.name, async t => {
    const { response, writes, reviews } = await mixedRead(t, protocol, spec);
    const data = await response.json();
    assert.deepEqual(writes, spec.expected ? [spec.expected] : []);
    if (spec.reason) assert.deepEqual(reviews, [{ status: 'error', reason: spec.reason }]);
    assert.equal(response.status, spec.status ?? 200, JSON.stringify(data));
    assert.doesNotMatch(JSON.stringify(data), /未经核实的草稿|142|invented|MCP_|https?:/u);
    if (response.ok) assert.deepEqual(data, { answer: spec.expected ?? replyFallback.evidence });
    if (spec.veto) assert.equal(data.message, safetyNotice);
  });
}
