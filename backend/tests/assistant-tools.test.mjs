import { withDeliveryReview } from './review-packets.mjs';
import { applicationPool } from './application-postgres.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { replyRuntime, responder } from '../reply.mjs';
import { turnTools } from '../assistant-tools.mjs';

const actors = { friends: ['friend'], groups: ['group'] };
const config = { qq: actors, wechat: actors, reply: { mode: 'model' } };
const settings = { LLM_BASE_URL: 'https://api.nbility.ai/v1', LLM_MODEL: 'example' };
const event = (platform, text) => ({ platform, text, id: 'event', kind: 'friend', account: 'bot', sender: 'friend', chat: 'friend' });

function scriptedModel(t, name, args, afterTool) {
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, settings.LLM_BASE_URL + '/responses');
    const body = JSON.parse(options.body);
    const result = body.input.find(item => item.type === 'function_call_output');
    if (!result) {
      assert.ok(body.tools?.some(tool => tool.name === name), '模型本轮应能选择 ' + name);
      const call = { type: 'function_call', name, call_id: 'operation', arguments: JSON.stringify(args) };
      return Response.json({ status: 'completed', output: [call] });
    }
    assert.equal(result.call_id, 'operation');
    const payload = JSON.parse(result.output);
    assert.equal(payload.tool, name);
    const text = afterTool(payload);
    const message = { type: 'message', content: [{ type: 'output_text', text }] };
    return Response.json({ status: 'completed', output: [message] });
  });
}

function conversation(runtime, review, overrides = {}) {
  const answer = responder(config, settings);
  const generate = (text, cfg, history, instructions, options) => answer(text, history, instructions, { ...options, ...overrides });
  return runtime.handler(config, withDeliveryReview(generate), review);
}

test('私聊能按成功回执改期，隔了其他话题则确认同一条提醒', async t => {
  const runtime = replyRuntime(await applicationPool(t));
  t.after(() => runtime.close());
  const original = '2099-05-01T12:00:00+08:00';
  scriptedModel(t, 'create_reminder', { text: '交材料', dueAt: original }, () => '已创建');
  const create = conversation(runtime);
  let auditAvailable = true;
  const handle = runtime.handler(config, async () => '普通聊天回复', async ({ draft }) =>
    auditAvailable ? { text: draft } : { fallback: 'service' });
  const request = (id, text) => ({ ...event('qq', text), id });
  const send = async (handler, id, text) => {
    let reply;
    await handler(request(id, text), async message => { reply = message; });
    return reply;
  };
  const list = async () => (await runtime.reminders.session(request('list', '')).run('list_reminders', {})).data.reminders;
  await send(create, '1', '请在2099年5月1日中午12点提醒我交材料');
  const [{ code }] = await list();
  const extra = runtime.reminders.session(request('extra', ''));
  await extra.run('create_reminder', { text: '取件', dueAt: '2099-05-02T09:00:00+08:00' });
  const other = await extra.commit();
  assert.match(await send(handle, '2a', '改到11点'), /已把「交材料」.*12:00.*11:00/u);
  assert.match(await send(handle, '2', '把刚才那条提醒改到十一点？'), /已把「交材料」.*11:00/u);
  assert.equal((await list()).find(item => item.code === code).dueAt, '2099-05-01T03:00:00.000Z');
  await send(handle, '3', '你好');
  assert.match(await send(handle, '4', '改到10点'), /哪一条/u);
  const cancel = runtime.reminders.session(request('cancel', ''));
  await cancel.run('cancel_reminder', { code: other });
  await cancel.commit();
  assert.match(await send(handle, '5', '修改时间为10点'), /交材料.*11:00.*10:00.*吗/u);
  assert.equal((await list())[0].dueAt, '2099-05-01T03:00:00.000Z');
  auditAvailable = false;
  assert.doesNotMatch(await send(handle, '6a', '确认'), /已把/u);
  assert.equal((await list())[0].dueAt, '2099-05-01T03:00:00.000Z');
  auditAvailable = true;
  assert.match(await send(handle, '6', '确认'), /已把「交材料」.*10:00/u);
  assert.deepEqual((await list()).map(item => [item.code, item.dueAt]), [[code, '2099-05-01T02:00:00.000Z']]);
});

test('QQ and WeChat require delivered proposals and settle a rolled back reminder once', async t => {
  const pool = await applicationPool(t);
  const runtime = replyRuntime(pool);
  t.after(() => runtime.close());
  const handle = runtime.handler(config, withDeliveryReview(async () => '收到'), async ({ draft }) => ({ text: draft }));
  const { replaceContext } = runtime.reminders;
  let fail = false;
  t.mock.method(runtime.reminders, 'replaceContext', function (...args) {
    if (fail) throw Error('Injected context save failure');
    return replaceContext.apply(this, args);
  });
  for (const platform of ['qq', 'wechat']) {
    const request = (id, text) => ({ ...event(platform, text), id });
    const reminder = runtime.reminders.session(request('seed', ''));
    const dueAt = '2099-05-01T04:00:00.000Z';
    await reminder.run('create_reminder', { text: '交材料', dueAt });
    const code = await reminder.commit();
    const transcript = () => runtime.transcript(request('', ''));
    const state = async () => (await pool.query('SELECT due,version FROM private_reminders WHERE code=$1', [code])).rows;
    await handle(request('unsent', '改到下午2点'), () => false);
    assert.deepEqual(await transcript(), []);
    const received = [];
    const send = text => received.push(text);
    await handle(request('without-consent', '确认'), send);
    assert.deepEqual(received, ['收到']);
    await handle(request('delivered', '改到下午2点'), send);
    assert.match(received.at(-1), /请回复/u);
    const before = await state();
    fail = true;
    await handle(request('confirmation', '确认'), send);
    await handle(request('confirmation', '确认'), send);
    assert.deepEqual(received.slice(2), ['本次提醒更改未保存，请查看提醒后再试。']);
    assert.deepEqual(await state(), before);
    fail = false;
  }
});

test('群聊、重复提醒和未指定时间的请求均不预约', async t => {
  const handle = conversation(replyRuntime(await applicationPool(t)));
  t.mock.method(globalThis, 'fetch', () => assert.fail('本轮无需调用模型'));
  for (const [request, expected] of [
    [event('qq', '每天上午九点提醒我喝水'), /一次性/u],
    [event('wechat', '提醒我喝水'), /什么时候/u],
    [{ ...event('qq', '十分钟后提醒我喝水'), chat: 'group', kind: 'group', mentions: ['bot'] }, /好友私聊/u],
  ]) {
    const replies = [];
    await handle(request, reply => replies.push(reply));
    assert.match(replies[0], expected);
  }
});

test('明确要求读网页时，模型跳过工具不能声称读完', async t => {
  const message = { type: 'message', content: [{ type: 'output_text', text: '已读完，报名截止日期为周五。' }] };
  t.mock.method(globalThis, 'fetch', () => Response.json({ status: 'completed', output: [message] }));
  const handle = conversation(replyRuntime(await applicationPool(t)));
  const sent = [];
  await handle(event('qq', '总结 https://example.org/notice'), text => sent.push(text));
  assert.deepEqual(sent, ['本轮未能读取该网页。']);
});

test('提醒内容可以包含网址，读取网页时只开放读取权限', () => {
  const options = { reminderSession: {} };
  const create = turnTools('十分钟后提醒我读 https://example.org/notice', options).available.map(tool => tool.name);
  assert.ok(create.includes('create_reminder') && !create.includes('read_url'));
  const read = turnTools('请读 https://example.org/notice ，总结有关提醒我的内容。', options).available.map(tool => tool.name);
  assert.ok(read.includes('read_url') && !read.includes('create_reminder'));
});

for (const platform of ['qq', 'wechat']) {
  test(platform + ' 普通消息计算分摊金额并仅发送结果', async t => {
    const expression = '268*85%/3';
    scriptedModel(t, 'calculate', { expression, decimalPlaces: 2 }, result => {
      assert.deepEqual(result, {
        tool: 'calculate', ok: true, data: { expression, result: 75.93, rounded: true }, error: null,
      });
      return '每人 ' + result.data.result + ' 元';
    });
    const sent = [];
    const handle = conversation(replyRuntime(await applicationPool(t)));
    await handle(event(platform, '268 元打八五折，三人平摊到分是多少？'), text => sent.push(text));
    assert.deepEqual(sent, ['每人 75.93 元']);
  });
}

test('读取本轮给出的链接并保留实际读到的最终网址', async t => {
  const url = 'https://example.org/notice';
  const finalUrl = 'https://example.org/news/7';
  scriptedModel(t, 'read_url', { url }, page => {
    assert.equal(page.data.url, finalUrl);
    return '报名在周五截止。';
  });
  const readUrl = async args => {
    assert.equal(args.url, url);
    return { tool: 'read_url', ok: true, data: { title: '报名公告', url: finalUrl, text: '本周五截止报名。' }, error: null };
  };
  const handle = conversation(replyRuntime(await applicationPool(t)), undefined, { readUrl });
  const sent = [];
  await handle(event('qq', '请读这份公告 ' + url), text => sent.push(text));
  assert.equal(sent.length, 1);
  assert.ok(sent[0].includes(finalUrl));
  assert.ok(sent[0].includes('周五截止'));
});

test('历史中同主机的链接须在本轮再次给出才能读取', async t => {
  let reads = 0;
  const previous = 'https://example.org/notice/private';
  const runtime = replyRuntime(await applicationPool(t));
  const seed = runtime.handler(config, withDeliveryReview(async () => '收到'));
  await seed({ ...event('wechat', '之前的公告 ' + previous), id: 'earlier' }, () => true);
  assert.equal((await runtime.transcript(event('wechat', ''))).length, 1);
  scriptedModel(t, 'read_url', { url: previous }, result => {
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'URL_NOT_PROVIDED');
    return '需要你提供该页的链接。';
  });
  const readUrl = async () => { reads++; throw Error('不应读取'); };
  const handle = conversation(runtime, undefined, { readUrl });
  const sent = [];
  await handle(event('wechat', '读一下 https://example.org/notice。'), text => sent.push(text));
  assert.equal(reads, 0);
  assert.equal(sent.length, 1);
  assert.ok(!sent[0].includes(previous));
});

for (const verdict of ['allow', 'reject', 'rewrite']) {
  test('提醒创建经审核 ' + verdict + ' 后核验私聊回执及持久状态', async t => {
    const when = '2099-05-01T12:00:00+08:00';
    const current = event('qq', '请在2099年5月1日中午12点提醒我交作业');
    scriptedModel(t, 'create_reminder', { text: '交作业', dueAt: when }, () => '模型生成的回执');
    const review = async ({ draft }) => {
      if (verdict === 'allow') return { text: draft, rewritten: false };
      if (verdict === 'rewrite') return { text: '请重新说明提醒内容。', rewritten: true };
      return null;
    };
    const runtime = replyRuntime(await applicationPool(t));
    const handle = conversation(runtime, review);
    const sent = [];
    await handle(current, text => sent.push(text), async () => true);
    const rows = (await runtime.reminders.session(current).run('list_reminders', {})).data.reminders;
    if (verdict === 'allow') {
      assert.equal(rows.length, 1);
      assert.equal(rows[0].text, '交作业');
      assert.match(rows[0].code, /^R-/u);
      assert.equal(sent.length, 1);
      assert.ok(sent[0].includes(rows[0].code));
      assert.ok(sent[0].includes('交作业'));
    } else {
      assert.equal(rows.length, 0);
      if (verdict === 'reject') assert.deepEqual(sent, ['这次没能完成查询，请稍后再试。']);
      assert.ok(sent.every(text => !text.includes('R-')));
    }
  });
}

test('重复或混合的提醒写入批次不暂存也不写入提醒库', async t => {
  const runtime = replyRuntime(await applicationPool(t));
  t.after(() => runtime.close());
  const question = '请在2099年5月1日中午12点提醒我交作业';
  const create = { type: 'function_call', name: 'create_reminder', call_id: 'create',
    arguments: JSON.stringify({ dueAt: '2099-05-01T12:00:00+08:00', text: '交作业' }) };
  const calculation = { type: 'function_call', name: 'calculate', call_id: 'read', arguments: '{"expression":"1+2"}' };
  const batches = [[create, create], [create, { ...create, call_id: 'another-write' }], [create, calculation]];
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (_, { body }) => {
    const request = JSON.parse(body);
    assert.ok(request.tools.some(tool => tool.name === create.name));
    return Response.json({ status: 'completed', output: batches[requests++] });
  });
  const answer = responder(config, settings);
  for (const [index] of batches.entries()) {
    const session = runtime.reminders.session(event('qq', question));
    assert.match(await answer(question, [], undefined, { webSearch: true, reminderSession: session }), /本轮没有更改提醒/u);
    assert.equal(session.pending, false);
    await session.commit();
    assert.deepEqual((await session.run('list_reminders', {})).data.reminders, []);
    assert.equal(requests, index + 1);
  }
});
