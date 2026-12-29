import { applicationPool } from './application-postgres.mjs';
import { legacyAccountAuth, loginCookie } from './account-fixtures.mjs';
import { modelConnections } from './model-connection-fixture.mjs';
import { verdictText } from './review-packets.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { ConsoleStore } from '../console-store.mjs';
import { webChannel } from '../web-channel.mjs';
import { upstreamStream } from '../web-stream.mjs';
import { responder } from '../reply.mjs';
import { chatServer } from '../console-api.mjs';

async function localStore(t) {
  const db = await applicationPool(t);
  await db.query('UPDATE console_model SET settings = $1', [{ mode: 'fixed', text: '测试回复' }]);
  return new ConsoleStore(db, randomBytes(32));
}

test('模型测试与保存：加密持久化、地址换 key、失败保留、版本冲突', async t => {
  const store = await localStore(t);
  const model = createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer test-secret') res.writeHead(401);
    res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
  }).listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => model.close());
  const input = { revision: 0, text: '固定', mode: 'model', model: 'test', base: 'http://127.0.0.1:' + model.address().port, apiKey: 'test-secret' };
  assert.equal((await store.model()).systemPrompt, '');
  input.systemPrompt = '你是客服。\n退款请转人工。';
  assert.equal((await store.configure(input, false)).hasKey, true);
  assert.equal((await store.model()).systemPrompt, '');
  assert.equal((await store.model()).revision, 0);
  const saved = await store.configure(input, true);
  assert.equal(saved.hasKey, true);
  assert.equal((await store.model()).systemPrompt, input.systemPrompt);
  assert.equal(saved.secret, undefined);
  assert.notEqual((await store.model()).secret, input.apiKey);
  await assert.rejects(store.configure(input, true), { status: 409 });
  await assert.rejects(store.configure({ ...input, revision: 1, base: input.base + '/v1', apiKey: '' }, true), { status: 422 });
  await assert.rejects(store.configure({ ...input, revision: 1, apiKey: 'wrong' }, false), { status: 502 });
  assert.equal(await store.answer(await store.model(), '测试'), 'OK');
  for (const systemPrompt of [null, {}, '字'.repeat(2001)]) {
    await assert.rejects(store.configure({ ...input, revision: 1, systemPrompt }, true), { status: 422 });
  }
  const fixed = await store.configure({ revision: 1, mode: 'fixed', text: '固定' }, true);
  assert.equal(fixed.systemPrompt, input.systemPrompt);
  const { systemPrompt, ...legacy } = input;
  assert.equal((await store.configure({ ...legacy, revision: 2 }, true)).systemPrompt, systemPrompt);
  await store.configure({ ...input, revision: 3, systemPrompt: '   ' }, true);
  assert.equal((await store.model()).systemPrompt, '');
});

test('生产网页通道：审核后交付、否决、修订与断线后的下一轮', { timeout: 15000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'console-web-turn-'));
  const histories = [];
  let upstream, verdict = 'ALLOW';
  const model = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const { stream, messages } = JSON.parse(raw);
    if (!stream) return res.end(JSON.stringify({ choices: [{ message: { content: verdictText(verdict) } }] }));
    histories.push(messages.map(message => message.content));
    upstream = res;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const frame = Buffer.from('data: {"choices":[{"delta":{"reasoning_content":"私有","content":"正文"}}]}\r\n\r\n');
    res.write(frame.subarray(0, frame.indexOf('正') + 1));
    res.write(frame.subarray(frame.indexOf('正') + 1));
  }).listen(0, '127.0.0.1');
  await once(model, 'listening');
  const answer = responder({ reply: { mode: 'model' } }, { LLM_BASE_URL: `http://127.0.0.1:${model.address().port}`, LLM_MODEL: 'local' });
  const connections = modelConnections();
  const store = { pool: await applicationPool(t), model: () => ({ mode: 'model' }),
    answer: connections.observe((_config, ...args) => answer(...args)) };
  const channel = webChannel(store);
  const server = chatServer({ store, channel, auth: await legacyAccountAuth(store.pool) }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const s of [server, model]) { s.closeAllConnections(); s.close(); }
    await channel.close();
    rmSync(directory, { recursive: true });
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const headers = { origin, accept: 'application/x-ndjson', 'content-type': 'application/json', cookie: await loginCookie(origin) };
  const post = (question, revises, signal) => fetch(origin + '/api/chat', { method: 'POST', headers, signal, body: JSON.stringify({ question, revises }) });
  async function open(text, revises, signal) {
    const response = await post(text, revises, signal);
    assert.equal(response.status, 200);
    let pending = '';
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    const next = async () => {
      while (!pending.includes('\n')) { const part = await reader.read(); assert.ok(!part.done); pending += part.value; }
      const index = pending.indexOf('\n'), value = JSON.parse(pending.slice(0, index));
      pending = pending.slice(index + 1);
      return value;
    };
    const { type, id } = await next();
    assert.equal(type, 'start');
    await connections.next();
    return { next, id };
  }
  const finish = () => upstream.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  const first = await open('原问题');
  assert.equal((await post('冲突')).status, 409);
  finish(); assert.deepEqual(await first.next(), { type: 'done', answer: '正文' });
  const transcript = await fetch(origin + '/api/chat/history', { headers: { Cookie: headers.cookie } });
  assert.equal(transcript.status, 200);
  assert.deepEqual(await transcript.json(), { history: [{ question: '原问题', reply: '正文' }] });
  const revised = await open('编辑问题', first.id);
  assert.ok(!histories.at(-1).includes('原问题'));
  verdict = 'POLICY_VIOLATION'; finish();
  assert.match((await revised.next()).text, /安全/);
  assert.equal((await revised.next()).type, 'error');
  const abort = new AbortController();
  await open('停止', undefined, abort.signal);
  const closed = once(upstream, 'close'); abort.abort(); await closed;
  const last = await open('继续'); verdict = 'ALLOW'; finish();
  assert.equal((await last.next()).type, 'done');
});

test('Responses 的原始推理、工具及 commentary 均不是可发布正文', async () => {
  const output = [{ type: 'message', phase: 'commentary' }, { type: 'reasoning' }, { type: 'function_call' }, { type: 'message' }];
  const items = output.flatMap((item, output_index) => [
    { type: 'response.output_item.added', output_index, item },
    { type: 'response.output_text.delta', output_index, delta: output_index === 3 ? '回答' : '内部' },
  ]);
  items.push({ type: 'response.completed', response: { status: 'completed', output } });
  const stream = new Response(items.map(item => `data: ${JSON.stringify(item)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } });
  const chunks = [];
  const result = await upstreamStream(stream, '/responses', { delta: text => chunks.push(text) }).json();
  assert.deepEqual(chunks, ['回答']);
  assert.deepEqual(result.output, output.slice(1));
});
