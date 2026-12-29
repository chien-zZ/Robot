import { withDeliveryReview } from './review-packets.mjs';
import { applicationPool } from './application-postgres.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { conversationMemory } from '../conversation.mjs';
import { createHandler } from '../reply.mjs';

const lists = { friends: ['a', 'b'], groups: ['a', 'b'] };
const config = { qq: lists, wechat: lists, reply: { mode: 'model' } };
const event = { platform: 'qq', account: 'owner', kind: 'friend', chat: 'a', sender: 'a', id: '1', text: '周五去杭州' };
const sent = async () => {};

for (const platform of ['qq', 'wechat']) {
  test(platform + ' 连续追问按到达顺序读取完整问答，各窗口独立处理', { timeout: 3000 }, async t => {
    const gate = Promise.withResolvers();
    const messages = [];
    const handle = createHandler(async input => {
      if (input.text === '周五去杭州') await gate.promise;
      return config;
    }, await applicationPool(t), withDeliveryReview(async (text, current, history) => {
      messages.push([text, history]);
      return text === '周五去杭州' ? '推荐西湖' : '收到';
    }));
    const first = handle({ ...event, platform }, sent);
    const second = handle({ ...event, platform, id: '2', text: '你推荐哪里？' }, sent);
    await handle({ ...event, platform, chat: 'b', sender: 'b', text: '另一个好友' }, sent);
    gate.resolve();
    await Promise.all([first, second]);
    assert.deepEqual(messages, [
      ['另一个好友', []], ['周五去杭州', []],
      ['你推荐哪里？', [{ role: 'user', content: '周五去杭州' }, { role: 'assistant', content: '推荐西湖' }]],
    ]);
  });
}

test('同号跨平台、机器人、群和私聊隔离；同群成员可区分', async t => {
  const requests = [];
  const handle = createHandler(config, await applicationPool(t), withDeliveryReview(async (text, current, history) => {
    requests.push({ text, history });
    return '好';
  }));
  const group = { ...event, kind: 'group', mentions: ['owner'] };
  for (const changes of [{}, { platform: 'wechat' }, { account: 'owner2' }, group, { ...group, chat: 'b' }]) {
    await handle({ ...event, ...changes }, sent);
    assert.deepEqual(requests.at(-1).history, []);
  }
  const memberA = requests[3].text;
  await handle({ ...group, id: '2', sender: 'b' }, sent);
  const memberB = requests.at(-1).text;
  assert.notEqual(memberB, memberA);
  await handle({ ...group, id: '3' }, sent);
  assert.equal(requests.at(-1).text, memberA);
  assert.deepEqual(requests.at(-1).history.filter(m => m.role === 'user').map(m => m.content), [memberA, memberB]);
});

test('近期完整问答与较早资料并存，发送未受理、重复投递和固定回复不进入记忆', async t => {
  let mode = 'model';
  let history;
  const handle = createHandler(() => ({ ...config, reply: { mode } }), await applicationPool(t), async (text, current, previous) => {
    history = previous;
    return '回复' + text;
  });
  for (let i = 1; i <= 10; i++) await handle({ ...event, id: String(i), text: String(i) }, sent);
  await handle({ ...event, id: '10', text: '重复' }, sent);
  await handle({ ...event, id: '11' }, async () => false);
  await assert.rejects(handle({ ...event, id: '12' }, async () => { throw Error('结果不明'); }));
  mode = 'fixed';
  await handle({ ...event, id: '13' }, sent);
  mode = 'model';
  await handle({ ...event, id: '14' }, sent);
  const expected = Array.from({ length: 8 }, (_, i) => [
    { role: 'user', content: String(i + 3) }, { role: 'assistant', content: '回复' + (i + 3) },
  ]).flat();
  assert.deepEqual(history.slice(1), expected);
  assert.match(history[0].content, /回复1/);
  assert.doesNotMatch(JSON.stringify(history), /周五去杭州|重复/);
});

test('重建摘要可查长消息深处的原话，过期轮次从原文和摘要同时移除', async t => {
  const db = await applicationPool(t);
  const memory = conversationMemory(db);
  await memory.remember('w', '最初会费是92元', '已记录');
  await memory.remember('w', '内容。'.repeat(3000) + '寄存柜编号是青鸟号', '知道了');
  for (let i = 0; i < 254; i++) await memory.remember('w', '练习签到', '收到');
  const reopened = conversationMemory(db);
  const lookup = async query => (await reopened.history('w', query)).map(m => m.content).join('\n');
  assert.match(await lookup('会费？'), /92元/);
  const context = await lookup('寄存柜编号？');
  assert.match(context, /青鸟号/);
  assert.ok(context.length < 4000);
  await memory.remember('w', '下一项', '好');
  assert.doesNotMatch(await lookup('会费？'), /92元/);
  const { rows: [{ count }] } = await db.query("SELECT count(*)::int FROM conversation_turns WHERE window_key='w'");
  assert.equal(count, 256);
});
