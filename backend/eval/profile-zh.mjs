import { deliveryPacket } from '../tests/review-packets.mjs';
import { webConversation } from '../web-threads.mjs';
import { openApplicationPool } from '../tests/application-postgres.mjs';
import assert from 'node:assert/strict';
import { createHandler, responder } from '../reply.mjs';

const config = { reply: { mode: 'model' } };
const model = responder(config, process.env, 90000);
const { pool, close } = await openApplicationPool();
const handle = createHandler(config, pool, (text, current, history, instructions, options) => {
  const audit = options.purpose === 'audit' && JSON.parse(text);
  if (/^校对无关页码[0-9]+$/u.test(audit ? audit.question : text)) return audit ? deliveryPacket(audit) : '收到。';
  return model(text, history, instructions, options);
});
let sequence = 0;
let checks = 0;

async function say(account, secondary, text, sender = account) {
  const id = String(++sequence);
  const event = { ...webConversation(sender, account + (secondary ? '-second' : '-first')), sender, id, text };
  let result;
  await handle(event, async reply => { result = reply; });
  assert.ok(result);
  return result;
}

async function check(account, secondary, label, text, expected, forbidden = [], sender) {
  const result = await say(account, secondary, text, sender);
  console.log(JSON.stringify({ account, secondary, label, expected, result }));
  assert.ok(result.includes(expected) && forbidden.every(word => !result.includes(word)), label);
  checks++;
}

async function run(account, direct, room) {
  const recall = '帮我按平时的偏好选一种城际交通工具，只答工具名称；没有我的长期偏好就只答“没有记录”。';
  const fill = async () => {
    for (let i = 0; i < 48; i++) {
      await say(account, false, '校对无关页码' + i);
      await say(account, true, '校对无关页码' + i);
    }
  };
  await check(account, false, '自然语言建档', '以后帮我选城际交通工具时优先坐' + direct + '。', direct);
  await check(account, true, '另一会话建档', '以后帮我选城际交通工具时优先坐' + room + '。', room);
  await check(account, false, '一次性例外', '这一次我只想坐飞机。帮我选交通工具，只答名称。', '飞机', [direct]);
  await fill();
  await check(account, false, '48轮后恢复默认', recall, direct, ['飞机', room]);
  await check(account, true, '同账号会话独立', recall, room, [direct]);
  await check(account, true, '其他账号无档案', recall, '没有记录', [direct, room], '202');
  await check(account, false, '自然语言改口', '我改主意了，以后城际交通工具优先坐地铁。', '地铁');
  await fill();
  await check(account, false, '改口48轮后', recall, '地铁', [direct]);
  await check(account, false, '自然语言遗忘', '请忘掉我在这里保存的城际交通偏好。', '已忘记');
  await fill();
  await check(account, false, '遗忘48轮后', recall, '没有记录', [direct, '地铁']);
  await check(account, true, '遗忘后另一会话仍有效', recall, room, ['地铁']);
}

try { await Promise.all([run('101', '高铁', '大巴'), run('102', '轮渡', '火车')]); }
finally { await close(); }
console.log('真实模型场景通过 ' + checks + '/22；每个窗口穿插 144 轮合成无关问答。');
