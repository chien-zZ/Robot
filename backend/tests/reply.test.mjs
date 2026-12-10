import { applicationPool } from './application-postgres.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { qqEvent, connectQQ } from '../qq.mjs';
import { wechatEvent } from '../wechat.mjs';
import { createHandler, responder } from '../reply.mjs';

const lists = { friends: ['11'], groups: ['22'] };
const config = { qq: lists, wechat: lists, reply: { mode: 'fixed', text: '收到' } };
const qq = { post_type: 'message', message_type: 'private', sub_type: 'friend', self_id: 99, user_id: 11, message_id: 1 };
const segment = text => ({ type: 'text', data: { text } });
const mention = qq => ({ type: 'at', data: { qq } });
const group = { ...qq, message_type: 'group', group_id: 22 };
const wx = { type: 1, threadId: '11', senderId: '11', id: '1', body: '你好', direction: 'incoming', accountId: 'robot' };
const mentioned = { state: 'known', self: true, all: false };
const wxEvent = (changes, kind = 'direct') => {
  const message = { ...wx, ...changes };
  return wechatEvent(message, { id: message.threadId, accountId: 'robot', kind }, '99');
};
const qqMsg = (packet, ...message) => qqEvent({ ...packet, message });

for (const [name, event, expected] of [
  ['微信指定私聊', wxEvent({}), true],
  ['微信其他好友', wxEvent({ threadId: '33', senderId: '33' }), false],
  ['微信私聊会话不符', wxEvent({ senderId: '44' }), false],
  ['微信自己发言', wxEvent({ direction: 'outgoing' }), false],
  ['微信指定群点名', wxEvent({ threadId: '22', mentions: mentioned }, 'group'), true],
  ['微信非指定群点名', wxEvent({ threadId: '33', mentions: mentioned }, 'group'), false],
  ['微信纯文本冒充提及', wxEvent({ threadId: '22', body: '@我' }, 'group'), false],
  ['微信提及未知', wxEvent({ threadId: '22', mentions: { ...mentioned, state: 'unknown' } }, 'group'), false],
  ['微信其他成员', wxEvent({ threadId: '22', mentions: { ...mentioned, self: false } }, 'group'), false],
  ['微信全体', wxEvent({ threadId: '22', mentions: { ...mentioned, all: true } }, 'group'), false],
  ['微信非文字', wxEvent({ type: 3 }), false],
  ['QQ指定私聊', qqMsg(qq, segment('hi')), true],
  ['QQ非指定好友', qqMsg({ ...qq, user_id: 44 }, segment('hi')), false],
  ['QQ临时会话', qqMsg({ ...qq, sub_type: 'group' }, segment('hi')), false],
  ['QQ指定群点名', qqMsg(group, mention(99)), true],
  ['QQ其他群', qqMsg({ ...group, group_id: 33 }, mention(99)), false],
  ['QQ群普通发言', qqMsg(group, segment('@99')), false],
  ['QQ其他人和全体', qqMsg(group, mention('all'), mention('991')), false],
  ['QQ自身消息', qqMsg({ ...group, user_id: 99 }, mention(99)), false],
]) {
  test(name, async t => {
    let calls = 0;
    const replies = [];
    const handle = createHandler(config, await applicationPool(t), async () => { calls++; return '收到'; });
    await handle(event, async text => replies.push(text));
    assert.deepEqual(replies, expected ? ['收到'] : []);
    assert.equal(calls, Number(expected));
  });
}

test('模型失败可重试，重复投递和送达不明不会二次发送', async t => {
  let calls = 0, sends = 0;
  const handle = createHandler(config, await applicationPool(t), async () => {
    if (!calls++) throw Error('模型超时');
    return '收到';
  });
  const send = async () => { sends++; throw Error('发送超时'); };
  const event = wxEvent({});
  await assert.rejects(handle(event, send));
  await Promise.allSettled([handle(event, send), handle(event, send)]);
  await handle(event, send);
  assert.equal(sends, 1);
  assert.equal(calls, 2);
});

test('OneBot 本机连接鉴权、收群消息、回原群并读取送达确认', { timeout: 5000 }, async t => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const connection = once(server, 'connection');
  const modelConfig = { ...config, reply: { mode: 'model' } };
  const draft = '# 收到\n\n3. **办理** [手册](https://example.org/manual)\n4. 使用 `a*b`\n\n资料来源\n[1] 手册.md';
  const handle = createHandler(modelConfig, await applicationPool(t), async () => draft);
  const completed = Promise.withResolvers();
  const { close, sendReminder } = connectQQ(async (...args) => { await handle(...args); completed.resolve(); }, {
    QQ_TOKEN: 'test-only', QQ_WS_PORT: String(server.address().port),
  });
  t.after(() => { close(); server.close(); });
  const [peer, request] = await connection;
  assert.equal(request.headers.authorization, 'Bearer test-only');
  const sent = once(peer, 'message');
  peer.send(JSON.stringify({ ...group, message: [mention('99'), segment('在吗')] }));
  const action = JSON.parse((await sent)[0].toString());
  assert.equal(action.action, 'send_group_msg');
  const body = '收到\n\n3、办理 手册（https://example.org/manual）\n4、使用 a*b\n\n资料来源\n[1] 手册.md';
  assert.deepEqual(action.params, { group_id: '22', message: [segment('（该消息为机器人自动回复）\n' + body)] });
  peer.send(JSON.stringify({ status: 'ok', retcode: 0, echo: action.echo }));
  await completed.promise;

  const login = once(peer, 'message');
  const reminder = sendReminder({ account: '99', chat: '11', text: '**按原样发送**' });
  const [loginPacket] = await login;
  const reminderSend = once(peer, 'message');
  peer.send(JSON.stringify({ status: 'ok', retcode: 0, echo: JSON.parse(loginPacket).echo, data: { user_id: 99 } }));
  const packet = JSON.parse((await reminderSend)[0]);
  assert.equal(packet.action, 'send_private_msg');
  assert.deepEqual(packet.params, { user_id: '11', message: [segment('（该消息为机器人自动回复）\n提醒：**按原样发送**')] });
  peer.send(JSON.stringify({ status: 'ok', retcode: 0, echo: packet.echo }));
  await reminder;
});

test('固定回复中的字面 Markdown 符号原样发送', async t => {
  const fixed = { ...config, reply: { mode: 'fixed', text: '**按原样发送**' } };
  const handle = createHandler(fixed, await applicationPool(t), async () => fixed.reply.text);
  const sent = [];
  await handle(wxEvent({}), value => sent.push(value));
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
