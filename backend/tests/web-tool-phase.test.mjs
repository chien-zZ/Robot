import assert from 'node:assert/strict';
import test from 'node:test';
import { turnTools } from '../assistant-tools.mjs';
import { responder } from '../reply.mjs';
import { toolSuccess } from '../tool-result.mjs';
import { packet } from './knowledge-handoff-fixture.mjs';

for (const protocol of ['responses', 'chat']) {
  test(`${protocol} cannot dispatch a first-batch tool omitted from the continuation`, async t => {
    const name = 'read_fixture';
    const run = t.mock.fn(() => toolSuccess(name, { value: 7 }));
    const registration = {
      definition: { type: 'function', name, description: 'Synthetic first read', strict: false,
        parameters: { type: 'object', properties: {}, additionalProperties: false } },
      run, effect: 'read', available: () => true, phase: { firstOnly: true },
    };
    let round = 0;
    const post = t.mock.method(globalThis, 'fetch', async (_, { body }) => {
      const names = JSON.parse(body).tools?.map(tool => (tool.function ?? tool).name) ?? [];
      assert.equal(names.includes(name), round === 0);
      return packet(protocol, '', [{ name, id: 'round-' + round++, args: '{}' }], { stream: false });
    });
    const answer = responder({ reply: { mode: 'model' } }, { base: 'https://model.test', model: 'synthetic', protocol });
    assert.equal(await answer('查询样例', [], undefined, { webSearch: true, localToolRegistrations: [registration] }),
      '本轮工具调用未完成，请重试。');
    assert.equal(post.mock.callCount(), 2);
    assert.equal(run.mock.callCount(), 1);
  });

  test(`${protocol} asks for a missing reminder time before generation`, async t => {
    const post = t.mock.method(globalThis, 'fetch', assert.fail);
    const run = t.mock.fn(assert.fail);
    const answer = responder({ reply: { mode: 'model' } }, { base: 'https://model.test', model: 'synthetic', protocol });
    for (const request of ['帮我安排下次维护提醒。', '请安排一次复查提醒。']) {
      assert.match(await answer(request, [], undefined, { webSearch: true, reminderSession: { run } }), /什么时候提醒/u);
      assert.equal(turnTools(request, { reminderSession: { run } }).offer('create_reminder'), undefined);
    }
    assert.equal(post.mock.callCount(), 0);
    assert.equal(run.mock.callCount(), 0);
  });
}

test('mentioning a reminder does not offer a write when knowledge handoff is unavailable', () => {
  const options = { reminderSession: { run: assert.fail } };
  const mention = turnTools('备忘录写着明天上午九点提醒我开会。', options);
  assert.equal(mention.offer('create_reminder'), undefined);
  for (const request of [
    '同事说「帮我安排明天九点的复查提醒」。',
    '请把“安排明天九点的复查提醒”这句话抄下来。',
    '帮我安排明天九点的复查提醒方案。',
  ]) assert.equal(turnTools(request, options).offer('create_reminder'), undefined, request);
  assert.ok(turnTools('请明天上午九点提醒我开会。', options).offer('create_reminder'));
  assert.ok(turnTools('帮我安排明天上午九点的复查提醒。', options).offer('create_reminder'));
});
