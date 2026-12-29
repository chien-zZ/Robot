import { applicationPool } from './application-postgres.mjs';
import { withDeliveryReview } from './review-packets.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { replyRuntime } from '../reply.mjs';

const event = { platform: 'web', account: 'web-chat', kind: 'friend', chat: '456', sender: '456', id: '1', text: '周五见' };

test('清理与在途回复顺序执行，下一条从空记忆开始，重投旧消息仍去重', async t => {
  const runtime = replyRuntime(await applicationPool(t));
  const config = { reply: { mode: 'model' } };
  const seen = [];
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const handle = runtime.handler(config, withDeliveryReview(async (text, current, history) => {
    seen.push(history);
    started.resolve();
    await finish.promise;
    return '收到';
  }));
  const send = async () => {};
  const first = handle(event, send);
  await started.promise;
  const clear = runtime.clearMemory(event, async () => {});
  const next = handle({ ...event, id: '2' }, send);
  finish.resolve();
  await Promise.all([first, clear, next]);
  await handle(event, send);
  assert.deepEqual(seen, [[], []]);
});
