import { applicationPool } from './application-postgres.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createHandler, responder } from '../reply.mjs';

const config = { reply: { mode: 'fixed' } };
const event = { platform: 'web', account: 'web-chat', kind: 'friend', sender: 'reader', chat: 'reader', id: '1', text: '你好' };

test('生成失败可重试，重复投递和送达不明不会二次发送', async t => {
  let calls = 0, sends = 0;
  const handle = createHandler(config, await applicationPool(t), async () => {
    if (!calls++) throw Error('模型超时');
    return '收到';
  });
  const send = async () => { sends++; throw Error('发送超时'); };
  await assert.rejects(handle(event, send));
  await Promise.allSettled([handle(event, send), handle(event, send)]);
  await handle(event, send);
  assert.equal(sends, 1);
  assert.equal(calls, 2);
});

test('固定回复中的字面 Markdown 符号原样发送', async t => {
  const fixed = { reply: { mode: 'fixed', text: '**按原样发送**' } };
  const handle = createHandler(fixed, await applicationPool(t), async () => fixed.reply.text);
  const sent = [];
  await handle(event, value => sent.push(value));
  assert.deepEqual(sent, [fixed.reply.text]);
});

test('模型模式向兼容接口提交本条消息并取回文本', async t => {
  let body;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    body = JSON.parse(Buffer.concat(chunks));
    res.end(JSON.stringify({ choices: [{ message: { content: '测试回复' } }] }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  process.env.LLM_BASE_URL = 'http://127.0.0.1:' + server.address().port;
  process.env.LLM_MODEL = 'local-test';
  delete process.env.LLM_API_KEY;
  assert.equal(await responder({ reply: { mode: 'model' } })('你好'), '测试回复');
  assert.deepEqual(body.messages.at(-1), { role: 'user', content: '你好' });
});
