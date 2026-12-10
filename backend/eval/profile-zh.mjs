import { openApplicationPool } from '../tests/application-postgres.mjs';
import assert from 'node:assert/strict';
import { createHandler, responder } from '../reply.mjs';
import { qqEvent } from '../qq.mjs';
import { wechatEvent } from '../wechat.mjs';

const lists = { friends: ['101'], groups: ['101'] };
const config = { qq: lists, wechat: lists, reply: { mode: 'model' } };
const model = responder(config, process.env, 90000);
const { pool, close } = await openApplicationPool();
const handle = createHandler(config, pool, (text, current, history, instructions) =>
  text.includes('校对无关页码') ? '收到。' : model(text, history, instructions));
let sequence = 0;
let checks = 0;

async function say(platform, group, text, sender = '101') {
  const id = String(++sequence);
  const kind = group ? 'group' : 'direct';
  const event = platform === 'qq'
    ? qqEvent({ post_type: 'message', message_type: group ? 'group' : 'private', sub_type: 'friend', self_id: '999',
      user_id: sender, group_id: '101', message_id: id, message: [{ type: 'at', data: { qq: '999' } }, { type: 'text', data: { text } }] })
    : wechatEvent({ id, senderId: sender, threadId: '101', accountId: 'bot', direction: 'incoming', type: 1, body: text,
      mentions: { state: 'known', self: true, all: false } }, { accountId: 'bot', id: '101', kind }, '999');
  let result;
  await handle(event, async reply => { result = reply; });
  assert.ok(result);
  return result;
}

async function check(platform, group, label, text, expected, forbidden = [], sender) {
  const result = await say(platform, group, text, sender);
  console.log(JSON.stringify({ platform, group, label, expected, result }));
  assert.ok(result.includes(expected) && forbidden.every(word => !result.includes(word)), label);
  checks++;
}

async function run(platform, direct, room) {
  const recall = '帮我按平时的偏好选一种城际交通工具，只答工具名称；没有我的长期偏好就只答“没有记录”。';
  const fill = async () => {
    for (let i = 0; i < 48; i++) {
      await say(platform, false, '校对无关页码' + i);
      await say(platform, true, '校对无关页码' + i);
    }
  };
  await check(platform, false, '自然语言建档', '以后帮我选城际交通工具时优先坐' + direct + '。', direct);
  await check(platform, true, '同人群内建档', '以后帮我选城际交通工具时优先坐' + room + '。', room);
  await check(platform, false, '一次性例外', '这一次我只想坐飞机。帮我选交通工具，只答名称。', '飞机', [direct]);
  await fill();
  await check(platform, false, '48轮后恢复默认', recall, direct, ['飞机', room]);
  await check(platform, true, '同号群聊独立', recall, room, [direct]);
  await check(platform, true, '同群另一人无档案', recall, '没有记录', [direct, room], '202');
  await check(platform, false, '自然语言改口', '我改主意了，以后城际交通工具优先坐地铁。', '地铁');
  await fill();
  await check(platform, false, '改口48轮后', recall, '地铁', [direct]);
  await check(platform, false, '自然语言遗忘', '请忘掉我在这里保存的城际交通偏好。', '已忘记');
  await fill();
  await check(platform, false, '遗忘48轮后', recall, '没有记录', [direct, '地铁']);
  await check(platform, true, '私聊遗忘后群内仍有效', recall, room, ['地铁']);
}

try { await Promise.all([run('qq', '高铁', '大巴'), run('wechat', '轮渡', '火车')]); }
finally { await close(); }
console.log('真实模型场景通过 ' + checks + '/22；每个窗口穿插 144 轮合成无关问答。');
