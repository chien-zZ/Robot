import assert from 'node:assert/strict';
import test from 'node:test';
import { ConsoleStore } from '../console-store.mjs';
import { createHandler, responder } from '../reply.mjs';
import { reviewReply } from '../reply-review.mjs';

const base = 'https://api.nbility.ai/v1';
const source = 'https://nodejs.org/en/download';
const config = { reply: { mode: 'model', systemPrompt: '客服' }, qq: { friends: ['friend'] }, wechat: { friends: ['friend'] } };
const settings = { LLM_BASE_URL: base, LLM_MODEL: 'configured' };
const search = { webSearch: true };
const chat = text => Response.json({ choices: [{ message: { content: text } }] });
const rejected = (status, message) => Response.json({ error: { message } }, { status });
function completed(text, annotations = [], calls = []) {
  return Response.json({ status: 'completed', output: [...calls, {
    type: 'message', content: [{ type: 'output_text', text, annotations }],
  }] });
}
const event = platform => ({ platform, account: 'bot', kind: 'friend', chat: 'friend', sender: 'friend', text: '最新版本？', id: '1' });

for (const platform of ['qq', 'wechat']) {
  test(platform + ' 普通问题可自动搜索，重写复审和最终发送都保留完整来源', async t => {
    let reviews = 0;
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      const body = JSON.parse(options.body);
      if (url === base + '/responses') {
        assert.equal(body.model, 'configured');
        assert.deepEqual(body.tools.map(tool => tool.name ?? tool.type), ['web_search', 'get_current_time', 'calculate', 'add_days', 'days_between']);
        assert.equal(body.tool_choice, undefined);
        assert.match(body.instructions, /客服/u);
        assert.equal(body.input.at(-1).content, '最新版本？');
        const cite = { type: 'url_citation', url: source };
        return completed('版本说明 '.repeat(500), [cite, cite], [{ type: 'web_search_call', status: 'completed' }]);
      }
      assert.equal(url, base + '/chat/completions');
      assert.equal(body.tools, undefined);
      const material = JSON.parse(body.messages.at(-1).content);
      assert.ok(material.draft.endsWith(source));
      if (body.messages[0].content.includes('只返回一个判定词')) return chat(reviews++ ? 'ALLOW' : 'POLICY_VIOLATION');
      return chat('官方已发布。');
    });
    const answer = responder(config, settings);
    const handle = createHandler(config, ':memory:', (text, cfg, ...args) => answer(text, ...args), reviewReply);
    const sent = [];
    await handle(event(platform), text => sent.push(text));
    assert.deepEqual(sent, ['官方已发布。\n\n搜索来源\n[1] ' + source]);
    assert.equal(reviews, 2);
  });
}

test('无搜索直接回复；搜索后优先取正式引用，缺少引用时使用工具返回的网址', async t => {
  const answer = responder(config, settings);
  const sources = [{ url: source }, { url: 'javascript:noop' }];
  const calls = [{ type: 'web_search_call', action: { sources } }];
  const cite = { type: 'url_citation', url: source };
  const responses = [completed('你好'), completed('详情 ([官网](' + source + '))', [cite, cite], calls),
    completed('长'.repeat(1700), [], calls), completed('未核实的数字', [], [{ type: 'web_search_call' }])];
  t.mock.method(globalThis, 'fetch', async () => responses.shift());
  const ask = () => answer('问题', [], undefined, search);
  assert.equal(await ask(), '你好');
  assert.equal(await ask(), '详情 [1]\n\n搜索来源\n[1] ' + source);
  const long = await ask();
  assert.equal(long.length, 1500);
  assert.ok(long.endsWith(source));
  assert.doesNotMatch(await ask(), /未核实的数字/u);
});

test('仅支持聊天接口的 Nbility 模型仍可回答，保留原模型和本窗口上下文', async t => {
  const history = [{ role: 'assistant', content: '上一轮对话' }];
  const input = { role: 'user', content: '你好' };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/responses')) return rejected(400, 'model does not support Responses API');
    assert.equal(url, base + '/chat/completions');
    const body = JSON.parse(options.body);
    assert.equal(body.model, settings.LLM_MODEL);
    assert.equal(body.tools, undefined);
    assert.deepEqual(body.messages.slice(1), [...history, input]);
    return chat('你好呀');
  });
  assert.equal(await responder(config, settings)(input.content, history, undefined, search), '你好呀');
});

test('不支持内置工具的通道可继续用原模型回答；限流不会触发重复请求', async t => {
  const requests = [];
  const answers = [...Array.from({ length: 3 }, () => rejected(400, 'invalid JSON body')),
    completed('无法核实'), rejected(429, 'rate limited')];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push([url, JSON.parse(options.body)]);
    return answers.shift();
  });
  const answer = responder(config, settings);
  const history = [{ role: 'assistant', content: '上一轮' }];
  const ask = () => answer('新问题', history, undefined, search);
  assert.equal(await ask(), '无法核实');
  const [url, fallback] = requests[3];
  assert.equal(url, base + '/responses');
  assert.equal(fallback.tools, undefined);
  assert.deepEqual(fallback.input, [...history, { role: 'user', content: '新问题' }]);
  assert.match(fallback.instructions, /无法核实/u);
  await assert.rejects(ask(), /429/u);
  assert.equal(requests.length, 5);
});

const timeCall = (call_id, args = {}) => ({
  type: 'function_call', id: 'fc_' + call_id, call_id, name: 'get_current_time', arguments: JSON.stringify(args),
});

function toolResults(body) {
  return body.input.filter(item => item.type === 'function_call_output');
}

for (const platform of ['qq', 'wechat']) {
  test(platform + ' 发送当前日期与纠正，跨年按指定时区重新取时', async t => {
    const reasoning = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'encrypted' };
    const beijing = timeCall('beijing');
    const newYork = timeCall('new_york', { timeZone: 'America/New_York' });
    let instant = Date.parse('2025-12-31T16:00:01Z');
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      assert.equal(url, base + '/responses');
      const body = JSON.parse(options.body);
      const results = toolResults(body);
      assert.equal(body.store, false);
      assert.equal(body.previous_response_id, undefined);
      assert.ok(body.include.includes('reasoning.encrypted_content'));
      if (!results.length) {
        assert.match(body.instructions, /纠正.+重新取时/u);
        assert.match(body.instructions, /历史问题和假设情景/u);
        if (body.input.at(-1).content === '现在是几几年？') return completed('中间消息', [], [reasoning, beijing]);
        assert.match(body.input.at(-2).content, /2026年1月1日/u);
        return completed('另一个中间消息', [], [reasoning, newYork]);
      }
      const isBeijing = results[0].call_id === 'beijing';
      assert.deepEqual(body.input.slice(-4, -2), [reasoning, isBeijing ? beijing : newYork]);
      const result = JSON.parse(results[0].output);
      assert.deepEqual(result, isBeijing
        ? { timeZone: 'Asia/Shanghai', dateTime: '2026年1月1日星期四 00:00:01' }
        : { timeZone: 'America/New_York', dateTime: '2025年12月31日星期三 11:00:02' });
      return completed(result.dateTime);
    });
    const answer = responder(config, settings);
    const handle = createHandler(config, ':memory:', (text, cfg, history, instructions, options) =>
      answer(text, history, instructions, { ...options, now: () => instant }));
    const sent = [];
    await handle({ ...event(platform), text: '现在是几几年？' }, text => sent.push(text));
    instant += 1000;
    await handle({ ...event(platform), id: '2', text: '我问的是纽约，你刚才是不是说错了？' }, text => sent.push(text));
    assert.deepEqual(sent, ['2026年1月1日星期四 00:00:01', '2025年12月31日星期三 11:00:02']);
  });
}

test('北京时间跨午夜后，同一会话再次询问会读到新日期', async t => {
  const dbConfig = { ...config, qq: { friends: ['friend'] } };
  let instant = Date.parse('2026-12-31T15:59:59Z');
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const results = toolResults(JSON.parse(options.body));
    if (!results.length) return completed('', [], [timeCall('clock')]);
    return completed(JSON.parse(results[0].output).dateTime);
  });
  const answer = responder(dbConfig, settings);
  const handle = createHandler(dbConfig, ':memory:', (text, cfg, history, instructions, options) =>
    answer(text, history, instructions, { ...options, now: () => instant }));
  const replies = [];
  const question = { ...event('qq'), text: '今天几号？' };
  await handle(question, text => replies.push(text));
  instant += 2000;
  await handle({ ...question, id: '2' }, text => replies.push(text));
  assert.deepEqual(replies, ['2026年12月31日星期四 23:59:59', '2027年1月1日星期五 00:00:01']);
});

test('询问日程无需核对当前时刻', async t => {
  t.mock.method(globalThis, 'fetch', async () => completed('上午九点开始。'));
  assert.equal(await responder(config, settings)('你今天几点上班？', [], undefined, search), '上午九点开始。');
});

test('取时和搜索共存，最终回复保留前序搜索引用', async t => {
  const cite = { type: 'url_citation', url: source };
  const searchCall = { type: 'openrouter:web_search', action: { sources: [] } };
  const responses = [completed('中间消息', [cite], [searchCall, timeCall('now')]), completed('最终回复')];
  t.mock.method(globalThis, 'fetch', async () => responses.shift());
  let links;
  const result = await responder(config, settings)('帮我查一下', [], undefined, {
    ...search, onSources: value => { links = value; },
  });
  assert.deepEqual(links, [source]);
  assert.equal(result, '最终回复\n\n搜索来源\n[1] ' + source);
});

test('无效时区通过原 call_id 回传且不发送模型猜测的时间', async t => {
  let count = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (!count++) return completed('', [], [timeCall('bad_zone', { timeZone: 'Mars/Olympus' })]);
    assert.deepEqual(toolResults(JSON.parse(options.body)), [{
      type: 'function_call_output', call_id: 'bad_zone', output: JSON.stringify({ error: '时区无效，请使用 IANA 时区名称。' }),
    }]);
    return completed('猜测日期');
  });
  assert.equal(await responder(config, settings)('现在几点？', [], undefined, search), '时区无效，请使用 IANA 时区名称。');
});

test('同轮部分取时成功时保留无效时区与未知参数的错误', async t => {
  let count = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (!count++) return completed('', [], [
      timeCall('valid'), timeCall('bad_zone', { timeZone: 'Mars/Olympus' }), timeCall('typo', { timezone: 'America/New_York' }),
    ]);
    const results = toolResults(JSON.parse(options.body));
    assert.deepEqual(results.map(item => item.call_id), ['valid', 'bad_zone', 'typo']);
    assert.equal(JSON.parse(results[0].output).timeZone, 'Asia/Shanghai');
    assert.match(JSON.parse(results[1].output).error, /时区无效/u);
    assert.match(JSON.parse(results[2].output).error, /参数无效/u);
    return completed('北京时间已确认。');
  });
  const answer = await responder(config, settings)('现在几点？', [], undefined, search);
  assert.equal(answer, '时区无效，请使用 IANA 时区名称。\n取时参数无效。\n北京时间已确认。');
});

test('把现实年份纠正与历史假设区分，缺少本轮取时时不采用模型猜测', async t => {
  t.mock.method(globalThis, 'fetch', async () => completed('2025 年。'));
  const answer = responder(config, settings);
  const history = [{ role: 'assistant', content: '2025 年。' }];
  assert.equal(await answer('今年是2026年了', history, undefined, search), '本轮无法确认实时时间。');
  assert.equal(await answer('假设现在是2025年，举个例子。', [], undefined, search), '2025 年。');
  assert.equal(await answer('这段历史发生在哪一年？', [], undefined, search), '2025 年。');
});

test('控制自定义工具轮数，模型持续请求时不发送中间回复', async t => {
  let count = 0;
  t.mock.method(globalThis, 'fetch', async () => completed('中间消息', [], [timeCall('repeat_' + count++)]));
  assert.equal(await responder(config, settings)('现在几点？', [], undefined, search), '本轮无法确认实时时间。');
  assert.equal(count, 4);
});

test('函数不兼容时普通问题仍可搜索，直接询问时间时才停止无工具降级', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    requests.push(body);
    if (body.tools.some(tool => tool.type === 'function')) return rejected(422, 'custom function tool is unsupported');
    return completed('来源', [{ type: 'url_citation', url: source }]);
  });
  const answer = responder(config, settings);
  assert.match(await answer('请查官网', [], undefined, search), /搜索来源/u);
  assert.deepEqual(requests.at(-1).tools, [{ type: 'web_search' }]);
  assert.equal(await answer('现在几点？', [], undefined, search), '本轮无法确认实时时间。');
  assert.equal(requests.length, 5);
});

test('管理台测试连接、偏好识别和其他供应商都只发送聊天请求', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    requests.push([url, body]);
    return chat(body.messages.at(-1).content.includes('当前原话') ? '{"op":"list"}' : 'OK');
  });
  const store = new ConsoleStore({}, null);
  const model = { mode: 'model', model: 'configured', base, text: '固定', revision: 1 };
  store.model = async () => model;
  await store.configure(model, false);
  const answer = responder(config, settings);
  const handle = createHandler(config, ':memory:', (text, cfg, ...args) => answer(text, ...args));
  await handle({ ...event('qq'), text: '以后出行我更喜欢高铁' }, () => {});
  await responder(config, { ...settings, LLM_BASE_URL: 'https://other.example/v1' })('你好', [], undefined, search);
  assert.equal(requests.length, 3);
  assert.ok(requests.every(([url, body]) => url.endsWith('/chat/completions') && !body.tools));
  assert.match(requests[0][1].messages.at(-1).content, /连接测试/u);
  assert.match(requests[1][1].messages.at(-1).content, /当前原话/u);
});
