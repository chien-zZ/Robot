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
  return runtime.handler(config, (text, cfg, history, instructions, options) =>
    answer(text, history, instructions, { ...options, ...overrides }), review);
}

test('群聊、重复提醒和未指定时间的请求均不预约', async t => {
  const handle = conversation(replyRuntime(':memory:'));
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
  const handle = conversation(replyRuntime(':memory:'));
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
    const handle = conversation(replyRuntime(':memory:'));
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
  const handle = conversation(replyRuntime(':memory:'), undefined, { readUrl });
  const sent = [];
  await handle(event('qq', '请读这份公告 ' + url), text => sent.push(text));
  assert.equal(sent.length, 1);
  assert.ok(sent[0].includes(finalUrl));
  assert.ok(sent[0].includes('周五截止'));
});

test('历史中同主机的链接须在本轮再次给出才能读取', async t => {
  let reads = 0;
  const previous = 'https://example.org/notice/private';
  const runtime = replyRuntime(':memory:');
  const seed = runtime.handler(config, async () => '收到');
  await seed({ ...event('wechat', '之前的公告 ' + previous), id: 'earlier' }, () => true);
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
    const runtime = replyRuntime(':memory:');
    const handle = conversation(runtime, review);
    const sent = [];
    await handle(current, text => sent.push(text), async () => true);
    const rows = runtime.reminders.session(current).run('list_reminders', {}).data.reminders;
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
