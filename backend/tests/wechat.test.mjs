import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';
import os from 'node:os';
import test from 'node:test';
import { types } from 'wechaty-puppet';
import { PuppetMock } from 'wechaty-puppet-mock';
import { PuppetServer } from 'wechaty-puppet-service';
import { startWechat } from '../wechat.mjs';
import { createHandler } from '../reply.mjs';

test('微信本机 gRPC 接收真实格式的提及列表并向原群发送文字', { timeout: 15000 }, async t => {
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const endpoint = '127.0.0.1:' + probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  t.mock.method(os, 'homedir', () => os.tmpdir());
  const token = 'insecure_local-test-' + process.pid;
  const puppet = new PuppetMock();
  const sent = Promise.withResolvers();
  const now = Math.floor(Date.now() / 1000);
  puppet.messagePayload = async id => ({
    id, talkerId: 'friend', roomId: 'group', type: types.Message.Text, text: '在吗', mentionIdList: ['me'], timestamp: now,
  });
  puppet.messageSendText = async (id, text) => { sent.resolve([id, text]); };
  const server = new PuppetServer({ puppet, endpoint, token, tls: { disable: true } });
  await server.start();
  let stop, timer;
  t.after(async () => { clearInterval(timer); try { await stop?.(); } finally { await server.stop(); } });
  process.env.WECHATY_PUPPET_SERVICE_TOKEN = token;
  process.env.WECHATY_PUPPET_SERVICE_ENDPOINT = endpoint;
  process.env.WECHATY_PUPPET_SERVICE_NO_TLS_INSECURE_CLIENT = 'true';
  const handle = createHandler({ wechat: { groups: ['group'] } }, ':memory:', async () => '收到');
  const processed = Promise.withResolvers();
  stop = await startWechat(async (...args) => { await handle(...args); processed.resolve(); });
  timer = setInterval(() => {
    puppet.emit('login', { contactId: 'me' });
    puppet.emit('message', { messageId: 'sample' });
  }, 200);
  assert.deepEqual(await sent.promise, ['group', '收到']);
  await processed.promise;
});
