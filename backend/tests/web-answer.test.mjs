import { applicationPool } from './application-postgres.mjs';
import { verdictText, withDeliveryReview } from './review-packets.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { durableReview, fixture, packet } from './knowledge-handoff-fixture.mjs';
import { ConsoleStore } from '../console-store.mjs';
import { createHandler, responder } from '../reply.mjs';
import { reviewReply } from '../reply-review.mjs';
import { replyFallback } from '../search-review.mjs';

const base = 'https://api.nbility.ai/v1';
const source = 'https://nodejs.org/en/download';
const config = { reply: { mode: 'model', systemPrompt: '客服' } };
const settings = { LLM_BASE_URL: base, LLM_MODEL: 'configured' };
const web = { webReply: true };
const chat = text => Response.json({ choices: [{ message: { content: text } }] });
const rejected = (status, message) => Response.json({ error: { message } }, { status });

test('只提供函数工具，取时回传只请求加密推理', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const request = JSON.parse(body);
    requests.push(request);
    const output = request.input.find(item => item.type === 'function_call_output');
    if (!output) return completed('', [], [timeCall('clock')]);
    const result = JSON.parse(output.output);
    assert.equal(result.ok, true);
    return completed(result.data.dateTime);
  });
  const response = await responder(config, settings)('现在几点？', [], undefined, {
    ...web, now: () => new Date('2026-11-24T06:30:00Z'),
  });
  assert.match(response, /14:30:00/u);
  assert.equal(requests.length, 2);
  for (const body of requests) {
    assert.deepEqual(body.include, ['reasoning.encrypted_content']);
    assert.ok(body.tools.every(tool => tool.type === 'function'));
  }
});

function completed(text, annotations = [], calls = []) {
  return Response.json({ status: 'completed', output: [...calls, {
    type: 'message', content: [{ type: 'output_text', text, annotations }],
  }] });
}
const event = () => ({ platform: 'web', account: 'web-chat', kind: 'friend', chat: 'friend', sender: 'friend', text: '最新版本？', id: '1' });

test('兼容重试耗尽生成预算时停止上游请求，下一条消息有新预算', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url, { body: raw }) => {
    const body = JSON.parse(raw);
    calls++;
    if (calls > 2) {
      return body.instructions?.startsWith('独立审核') ? completed(verdictText()) : completed('已回复。');
    }
    assert.ok(url.endsWith('/responses'));
    return body.tools ? rejected(400, 'unsupported tools') : rejected(404, 'responses unavailable');
  });
  const run = responder(config, settings);
  const limited = { ...config, reply: { ...config.reply, agentPolicy: { generationRequests: 3 } } };
  const handle = createHandler(limited, await applicationPool(t), (text, _, ...args) => run(text, ...args), reviewReply);
  const sent = [];
  await handle(event(), text => sent.push(text));
  assert.equal(calls, 2);
  assert.deepEqual(sent, [replyFallback.service]);
  await handle({ ...event(), id: '2' }, text => sent.push(text));
  assert.equal(calls, 4);
  assert.deepEqual(sent, [replyFallback.service, '已回复。']);
});

test('未经授权的操作和模型注释不能成为来源', async t => {
  const cite = { type: 'url_citation', url: source, snippet: '未核实。' };
  const outputs = [completed('你好', [cite]), completed('未核实', [], [{ type: 'web_search_call', status: 'completed', results: [cite] }])];
  t.mock.method(globalThis, 'fetch', async () => outputs.shift());
  const ask = () => responder(config, settings)('问题', [], undefined, { ...web, onSources: assert.fail });
  assert.equal(await ask(), '你好');
  assert.equal(await ask(), '本轮工具调用未完成，请重试。');
});

for (const protocol of ['chat', 'responses']) {
  test(protocol + ' uses the actual offered name for a parameter-only tool rejection', async t => {
    const requests = [];
    const answer = responder(config, { ...settings, protocol });
    let param = 'get_current_time';
    t.mock.method(globalThis, 'fetch', async (_, { body }) => {
      const request = JSON.parse(body);
      requests.push(request);
      if (request.tools) return Response.json({ error: { param } }, { status: 422 });
      return protocol === 'chat' ? chat('你好') : completed('你好');
    });
    assert.equal(await answer('你好', [], undefined, web), '你好');
    assert.equal(await answer('现在几点？', [], undefined, web), '本轮无法确认实时时间。');
    param = 'unoffered_function';
    await assert.rejects(answer('你好', [], undefined, web), /422/u);
    assert.deepEqual(requests.map(body => Boolean(body.tools)), [true, false, true, true]);
    for (const body of requests.filter(request => request.tools)) {
      assert.ok(body.tools.some(tool => (tool.function ?? tool).name === 'get_current_time'));
    }
  });
}

test('review off withholds invented attribution and preserves links supplied in the question', async t => {
  const annotations = [{ type: 'url_citation', url: source, snippet: '伪造来源' }];
  const link = '[公告](https://other.test/notice)';
  const plain = '参考 https://other.test/notice';
  const rejected = '本轮工具调用未完成，请重试。';
  const cases = [[link, annotations, rejected], ['已查证。[1]', annotations, rejected], [source, annotations, rejected],
    [link, [], replyFallback.evidence], [plain, annotations, replyFallback.evidence], [source, [], replyFallback.evidence],
    [link, [], link, '排版 https://other.test/notice'], [plain, annotations, plain, '排版 https://other.test/notice'],
    [source, [], source, '排版 ' + source]];
  const model = fixture(t, 'responses', undefined, (_, index) => {
    const [draft, notes] = cases[index];
    return packet('responses', draft, [], { annotations: notes });
  });
  for (const [, , expected, question = '请核对公告'] of cases) {
    const job = durableReview(t, model.answer, { settings: { ...config.reply, deliveryReviewEnabled: false } });
    await job.ask(question);
    assert.deepEqual(job.events, [['send', expected]]);
    assert.deepEqual(job.saved, [[question, expected, 'request']]);
  }
  assert.equal(model.count(), cases.length);
});

test('仅支持聊天接口的 Nbility 模型仍可回答，保留原模型和本窗口上下文', async t => {
  const history = [{ role: 'assistant', content: '上一轮对话' }];
  const input = { role: 'user', content: '你好' };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/responses')) return rejected(400, 'model does not support Responses API');
    assert.equal(url, base + '/chat/completions');
    const body = JSON.parse(options.body);
    assert.equal(body.model, settings.LLM_MODEL);
    assert.ok(body.tools.every(tool => tool.type === 'function'));
    assert.deepEqual(body.messages.slice(1), [...history, input]);
    return chat('你好呀');
  });
  assert.equal(await responder(config, settings)(input.content, history, undefined, web), '你好呀');
});

test('不支持函数工具的通道可继续用原模型回答；限流不会触发重复请求', async t => {
  const requests = [];
  const answers = [rejected(400, 'invalid JSON body'),
    completed('无法核实'), rejected(429, 'rate limited')];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push([url, JSON.parse(options.body)]);
    return answers.shift();
  });
  const answer = responder(config, settings);
  const history = [{ role: 'assistant', content: '上一轮' }];
  const ask = () => answer('新问题', history, undefined, web);
  assert.equal(await ask(), '无法核实');
  const [url, fallback] = requests[1];
  assert.equal(url, base + '/responses');
  assert.equal(fallback.tools, undefined);
  assert.deepEqual(fallback.input, [...history, { role: 'user', content: '新问题' }]);
  assert.match(fallback.instructions, /无法核实/u);
  await assert.rejects(ask(), /429/u);
  assert.equal(requests.length, 3);
});

const timeCall = (call_id, args = {}) => ({
  type: 'function_call', id: 'fc_' + call_id, call_id, name: 'get_current_time', arguments: JSON.stringify(args),
});

function toolResults(body) {
  return body.input.filter(item => item.type === 'function_call_output');
}

test('Web 发送当前日期与纠正，跨年按指定时区重新取时', async t => {
  const reasoning = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'encrypted' };
  const beijing = timeCall('beijing');
  const newYork = timeCall('new_york', { timeZone: 'America/New_York' });
  let instant = Date.parse('2025-12-31T16:00:01Z');
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, base + '/responses');
    const body = JSON.parse(options.body);
    const results = toolResults(body);
    if (body.instructions?.startsWith('独立审核')) {
      assert.equal(JSON.parse(body.input.at(-1).content).receipts[0].tool, 'get_current_time');
      return completed(verdictText('ALLOW', ['R1']));
    }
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
    assert.deepEqual(result, {
      tool: 'get_current_time', ok: true, error: null,
      data: isBeijing
        ? { timeZone: 'Asia/Shanghai', dateTime: '2026年1月1日星期四 00:00:01' }
        : { timeZone: 'America/New_York', dateTime: '2025年12月31日星期三 11:00:02' },
    });
    return completed(result.data.dateTime);
  });
  const answer = responder(config, settings);
  const handle = createHandler(config, await applicationPool(t), (text, cfg, history, instructions, options) =>
    answer(text, history, instructions, { ...options, now: () => instant }));
  const sent = [];
  await handle({ ...event(), text: '现在是几几年？' }, text => sent.push(text));
  instant += 1000;
  await handle({ ...event(), id: '2', text: '我问的是纽约，你刚才是不是说错了？' }, text => sent.push(text));
  assert.deepEqual(sent, ['2026年1月1日星期四 00:00:01', '2025年12月31日星期三 11:00:02']);
});

test('北京时间跨午夜后，同一会话再次询问会读到新日期', async t => {
  const dbConfig = { ...config };
  let instant = Date.parse('2026-12-31T15:59:59Z');
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    if (body.instructions?.startsWith('独立审核')) return completed(verdictText('ALLOW', ['R1']));
    const results = toolResults(body);
    if (!results.length) return completed('', [], [timeCall('clock')]);
    return completed(JSON.parse(results[0].output).data.dateTime);
  });
  const answer = responder(dbConfig, settings);
  const handle = createHandler(dbConfig, await applicationPool(t), (text, cfg, history, instructions, options) =>
    answer(text, history, instructions, { ...options, now: () => instant }));
  const replies = [];
  const question = { ...event(), text: '今天几号？' };
  await handle(question, text => replies.push(text));
  instant += 2000;
  await handle({ ...question, id: '2' }, text => replies.push(text));
  assert.deepEqual(replies, ['2026年12月31日星期四 23:59:59', '2027年1月1日星期五 00:00:01']);
});

test('询问日程无需核对当前时刻', async t => {
  t.mock.method(globalThis, 'fetch', async () => completed('上午九点开始。'));
  assert.equal(await responder(config, settings)('你今天几点上班？', [], undefined, web), '上午九点开始。');
});

test('无效时区通过原 call_id 回传且不发送模型猜测的时间', async t => {
  let count = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const badCalculation = { type: 'function_call', name: 'calculate', call_id: 'bad_calculation', arguments: '{}' };
    if (!count++) return completed('', [], [timeCall('bad_zone', { timeZone: 'Mars/Olympus' }), badCalculation]);
    const [clock, calculation] = toolResults(JSON.parse(options.body));
    assert.deepEqual(clock, {
      type: 'function_call_output', call_id: 'bad_zone', output: JSON.stringify({
        tool: 'get_current_time', ok: false, data: null,
        error: { code: 'INVALID_TIME_ZONE', message: '时区无效，请使用 IANA 时区名称。' },
      }),
    });
    assert.equal(calculation.call_id, 'bad_calculation');
    assert.equal(JSON.parse(calculation.output).error.code, 'INVALID_ARGUMENTS');
    return completed('猜测日期');
  });
  assert.equal(await responder(config, settings)('现在几点？', [], undefined, web), '时区无效，请使用 IANA 时区名称。');
});

test('同轮取时成功时仅回答已核实的时间并保留所有调用编号', async t => {
  let count = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (!count++) return completed('', [], [
      timeCall('valid'), timeCall('bad_zone', { timeZone: 'Mars/Olympus' }), timeCall('typo', { timezone: 'America/New_York' }),
    ]);
    const results = toolResults(JSON.parse(options.body));
    assert.deepEqual(results.map(item => item.call_id), ['valid', 'bad_zone', 'typo']);
    assert.equal(JSON.parse(results[0].output).data.timeZone, 'Asia/Shanghai');
    assert.equal(JSON.parse(results[1].output).error.code, 'INVALID_TIME_ZONE');
    assert.equal(JSON.parse(results[2].output).error.code, 'INVALID_ARGUMENTS');
    return completed('时区无效，请使用 IANA 时区名称。\n取时参数无效。\n北京时间已确认。');
  });
  const answer = await responder(config, settings)('现在几点？', [], undefined, web);
  assert.equal(answer, '北京时间已确认。');
});

test('把现实年份纠正与历史假设区分，缺少本轮取时时不采用模型猜测', async t => {
  t.mock.method(globalThis, 'fetch', async () => completed('2025 年。'));
  const answer = responder(config, settings);
  const history = [{ role: 'assistant', content: '2025 年。' }];
  assert.equal(await answer('今年是2026年了', history, undefined, web), '本轮无法确认实时时间。');
  assert.equal(await answer('假设现在是2025年，举个例子。', [], undefined, web), '2025 年。');
  assert.equal(await answer('这段历史发生在哪一年？', [], undefined, web), '2025 年。');
});

test('控制自定义工具轮数，已取时但缺少最终答复时保留通用失败提示', async t => {
  let count = 0;
  t.mock.method(globalThis, 'fetch', async () => completed('中间消息', [], [timeCall('repeat_' + count++)]));
  assert.equal(await responder(config, settings)('现在几点？', [], undefined, web), '本轮工具调用未完成，请重试。');
  assert.equal(count, 4);
});

test('重复读取后按预算无工具收尾，不再尝试其他操作', async t => {
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (_, { body: raw }) => {
    const body = JSON.parse(raw);
    if (++requests <= 3) return completed('', [], [timeCall('repeat_' + requests)]);
    assert.equal(body.tools, undefined);
    assert.equal(body.include, undefined);
    const outputs = toolResults(body);
    assert.deepEqual(outputs.map(item => item.call_id), ['repeat_1', 'repeat_2', 'repeat_3']);
    assert.equal(new Set(outputs.map(item => item.output)).size, 1);
    return completed('已确认时间。');
  });
  assert.equal(await responder(config, settings)('请核实时间。', [], undefined, web), '已确认时间。');
  assert.equal(requests, 4);
});

test('通道拒绝函数时无法用无工具答复代替取时', async t => {
  const post = t.mock.method(globalThis, 'fetch', async () => rejected(422, 'custom function tool is unsupported'));
  assert.equal(await responder(config, settings)('现在几点？', [], undefined, web), '本轮无法确认实时时间。');
  assert.equal(post.mock.callCount(), 1);
});

test('管理台测试连接与偏好识别不携带工具，其他供应商使用 chat 协议并支持本地工具', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    requests.push([url, body]);
    const last = (body.input ?? body.messages).at(-1).content;
    const text = last.includes('当前原话') ? '{"op":"list"}' : 'OK';
    return url.endsWith('/responses') ? completed(text) : chat(text);
  });
  const store = new ConsoleStore({}, null);
  const model = { mode: 'model', model: 'configured', base, text: '固定', revision: 1 };
  store.model = async () => model;
  await store.configure(model, false);
  const answer = responder(config, settings);
  const handle = createHandler(config, await applicationPool(t), withDeliveryReview((text, cfg, ...args) => answer(text, ...args)));
  await handle({ ...event(), text: '以后出行我更喜欢高铁' }, () => {});
  await responder(config, { ...settings, LLM_BASE_URL: 'https://other.example/v1' })('你好', [], undefined, web);
  assert.equal(requests.length, 3);
  assert.equal(requests[0][0], base + '/responses');
  assert.equal(requests[0][1].tools, undefined);
  assert.match(requests[0][1].input.at(-1).content, /连接测试/u);
  assert.equal(requests[1][0], base + '/responses');
  assert.equal(requests[1][1].tools, undefined);
  assert.match(requests[1][1].input.at(-1).content, /当前原话/u);
  assert.equal(requests[2][0], 'https://other.example/v1/chat/completions');
  assert.ok(requests[2][1].tools.some(tool => tool.function?.name === 'get_current_time'));
  assert.ok(!requests[2][1].tools.some(tool => tool.type === 'web_search'));
});
