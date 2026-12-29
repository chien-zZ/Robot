import { withDeliveryReview } from './review-packets.mjs';
import { applicationPool } from './application-postgres.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createHandler } from '../reply.mjs';
import { hubRequest } from '../console-wechat.mjs';
import { startWechat } from '../wechat.mjs';

test('Agent WeChat 按原会话回复、恢复游标，过滤历史、全体和发件箱', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'robot-wx-'));
  const pool = await applicationPool(t);
  const config = { wechat: { groups: ['room'], friends: ['alice'] }, reply: { mode: 'model' } };
  const reviewed = [];
  const handle = createHandler(config, pool, withDeliveryReview(async () => '（该消息为机器人自动回复）\n# 收到\n\n```js\n  a * b\n```',
    material => reviewed.push(material.draft)));
  const events = [], messages = new Map(), sent = [];
  let drained = '0', failOnce = true;
  function add(chat, mentions, extra = {}, origin = 'live') {
    const id = String(events.length + 1);
    messages.set(id, { id, accountId: 'robot', threadId: chat, senderId: 'alice', type: 1, body: '@我', direction: 'incoming', mentions, ...extra });
    events.push({ cursor: id, kind: 'message.committed', data: { origin, messageId: id, threadId: chat }, createdAt: new Date().toISOString() });
  }
  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer test');
    const url = new URL(req.url, 'http://localhost');
    const suffix = url.pathname.replace('/v1/accounts/robot', '');
    let value;
    if (url.pathname === '/v1/status') value = { serverId: 'hub' };
    else if (!suffix) value = { id: 'robot', authenticated: true, ownUsername: 'me', connection: 'online' };
    else if (suffix === '/events') {
      const after = url.searchParams.get('after');
      const items = events.slice(Number(after));
      if (!items.length) drained = after;
      value = { items, nextCursor: items.at(-1)?.cursor ?? after };
    } else if (suffix.startsWith('/messages/')) {
      if (failOnce) { failOnce = false; res.writeHead(503).end(); return; }
      value = messages.get(suffix.split('/').at(-1));
    } else if (suffix.startsWith('/threads/')) {
      const id = suffix.split('/').at(-1);
      value = { id, accountId: 'robot', kind: id === 'room' ? 'group' : 'direct' };
    } else if (suffix === '/sends' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      sent.push({ ...JSON.parse(body), key: req.headers['idempotency-key'] });
      value = { state: 'queued', accountId: 'robot', destination: sent.at(-1).threadId };
    } else { res.writeHead(404).end(); return; }
    res.end(JSON.stringify(value));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  let stop;
  t.after(async () => {
    await stop?.();
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const credential = join(dir, 'console.env');
  await writeFile(credential, 'AGENT_WECHAT_TOKEN=test');
  const options = { pool, request: hubRequest(credential, '127.0.0.1:' + server.address().port), interval: 20 };
  const self = { state: 'known', self: true, all: false };
  stop = await startWechat(handle, options);
  add('alice');
  add('room', self);
  add('room', { ...self, all: true });
  add('room', { state: 'unknown' });
  add('alice', null, { direction: 'outgoing' });
  add('alice', null, {}, 'backfill');
  await t.waitFor(() => assert.equal(drained, '6'), { timeout: 4000 });
  await stop();
  add('alice');
  stop = await startWechat(handle, options);
  await t.waitFor(() => assert.equal(drained, '7'), { timeout: 4000 });
  const { rows } = await pool.query('SELECT cursor::text FROM wx_progress');
  assert.deepEqual(rows, [{ cursor: '7' }]);
  const expected = '（该消息为机器人自动回复）\n收到\n\n  a * b';
  assert.deepEqual(sent.map(x => [x.threadId, x.text]), [['alice', expected], ['room', expected], ['alice', expected]]);
  assert.equal(reviewed.length, 3);
  assert.ok(reviewed.every(text => text.endsWith('收到\n\n  a * b')));
  assert.equal(new Set(sent.map(x => x.key)).size, 3);
  assert.ok(sent.every(x => x.kind === 'text' && /^[0-9a-f]{64}$/.test(x.key)));
});
