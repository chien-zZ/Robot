import { withDeliveryReview } from './review-packets.mjs';
import { applicationPool } from './application-postgres.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHandler } from '../reply.mjs';
import { preferenceIntent } from '../preferences.mjs';

const lists = { friends: ['a'], groups: ['a'] };
const config = { qq: lists, wechat: lists, reply: { mode: 'model' } };
const base = { platform: 'qq', account: 'bot', kind: 'friend', chat: 'a', sender: 'a', mentions: ['bot'] };

test('档案跨重开和256轮裁剪；改口及遗忘清理关联问答，保留独立事实、其他档案和他人记录', async t => {
  const database = await applicationPool(t);
  let context;
  const answer = withDeliveryReview(async (question, current, history, instructions) => {
    assert.equal(instructions, undefined);
    context = JSON.stringify(history);
    return question.includes('帮我选') ? '订高铁，办理口令是蓝莓。' : '好。';
  });
  let handle = createHandler(config, database, answer);
  let sequence = 0;
  async function say(text, changes = {}) {
    let result;
    await handle({ ...base, id: String(++sequence), text, ...changes }, async value => { result = value; });
    return result;
  }
  await say('记住我的出行方式：高铁');
  await say('记住我的饮品：茶');
  await say('记住我的出行方式：轮渡', { platform: 'wechat' });
  await say('记住我的出行方式：大巴', { kind: 'group' });
  await say('记住我的出行方式：飞机', { kind: 'group', sender: 'b' });
  await say('今天只坐单车');
  for (let i = 0; i < 270; i++) await say('核对页码' + i);
  handle = createHandler(config, database, answer);
  assert.match(await say('查看我的偏好'), /高铁/u);
  await say('帮我选');
  assert.match(context, /高铁/u);
  assert.doesNotMatch(context, /单车|轮渡|大巴|飞机/u);
  await say('会议地点是青石厅。');
  await say('记住我的出行方式：步行');
  await say('行程怎么安排？');
  assert.match(context, /步行/u);
  assert.doesNotMatch(context, /高铁|蓝莓/u);
  await say('忘掉我的出行方式');
  await say('行程怎么安排？');
  assert.match(context, /青石厅/u);
  assert.doesNotMatch(context, /步行|高铁|蓝莓/u);
  assert.equal(await say('查看我的偏好'), '饮品：茶');
  assert.match(await say('查看我的偏好', { platform: 'wechat' }), /轮渡/u);
  assert.match(await say('查看我的偏好', { kind: 'group' }), /大巴/u);
  assert.match(await say('查看我的偏好', { kind: 'group', sender: 'b' }), /飞机/u);
  await say('忘掉我的全部偏好');
  assert.match(await say('查看我的偏好'), /没有保存/u);
});

test('只有本人原话可作档案值；明确转为长期的上一轮也随遗忘清除', async t => {
  const result = await preferenceIntent('以后都这样', [], () => ['这次喝热茶'], async () => '{"op":"set","topic":"饮品","value":"咖啡"}');
  assert.equal(result.op, 'clarify');
  const negative = await preferenceIntent('以后不要喝咖啡', [], () => [], async () => '{"op":"set","topic":"饮品","value":"咖啡"}');
  assert.equal(negative.op, 'clarify');
  const ambiguous = await preferenceIntent('换成咖啡', [], () => [], async () => assert.fail());
  assert.equal(ambiguous, null);
  let observed;
  const handle = createHandler(config, await applicationPool(t), async (text, current, history, instructions) => {
    if (instructions) {
      assert.deepEqual(JSON.parse(text).本人最近发言, ['这次想喝热茶']);
      return '{"op":"set","topic":"饮品","value":"热茶"}';
    }
    observed = JSON.stringify(history);
    return '收到';
  });
  let id = 0;
  const say = (text, sender = 'a', guard) => handle({ ...base, kind: 'group', id: String(++id), sender, text }, async () => {}, guard);
  await say('这次想喝热茶');
  await say('这次想喝咖啡', 'b');
  await say('以后都这样', 'a', async () => false);
  await say('以后都这样');
  await say('推荐一下');
  assert.match(observed, /饮品/u);
  await say('忘记我的饮品');
  await say('推荐一下');
  assert.doesNotMatch(observed, /热茶/u);
  assert.match(observed, /咖啡/u);
});
