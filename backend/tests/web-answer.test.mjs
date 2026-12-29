import { applicationPool } from './application-postgres.mjs';
import { verdictText } from './review-packets.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { ConsoleStore } from '../console-store.mjs';
import { createHandler, responder } from '../reply.mjs';
import { reviewReply } from '../reply-review.mjs';
import { replyFallback } from '../search-review.mjs';

const base = 'https://api.nbility.ai/v1';
const source = 'https://nodejs.org/en/download';
const config = { reply: { mode: 'model', systemPrompt: '客服' }, qq: { friends: ['friend'] }, wechat: { friends: ['friend'] } };
const settings = { LLM_BASE_URL: base, LLM_MODEL: 'configured' };
const search = { webSearch: true };
const chat = text => Response.json({ choices: [{ message: { content: text } }] });
const rejected = (status, message) => Response.json({ error: { message } }, { status });

test('拒绝搜索摘录参数的网关仍能接收后续取时结果', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const request = JSON.parse(body);
    requests.push(request);
    if (request.include.includes('web_search_call.results')) return rejected(400, 'unsupported include web_search_call.results');
    const output = request.input.find(item => item.type === 'function_call_output');
    if (!output) return completed('', [], [timeCall('clock')]);
    const result = JSON.parse(output.output);
    assert.equal(result.ok, true);
    return completed(result.data.dateTime);
  });
  const response = await responder(config, settings)('现在几点？', [], undefined, {
    ...search, onSearch() {}, now: () => new Date('2026-11-24T06:30:00Z'),
  });
  assert.match(response, /14:30:00/u);
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[2].include, ['web_search_call.action.sources', 'reasoning.encrypted_content']);
});

function completed(text, annotations = [], calls = []) {
  return Response.json({ status: 'completed', output: [...calls, {
    type: 'message', content: [{ type: 'output_text', text, annotations }],
  }] });
}
const event = platform => ({ platform, account: 'bot', kind: 'friend', chat: 'friend', sender: 'friend', text: '最新版本？', id: '1' });

test('兼容重试耗尽生成预算时停止上游请求，下一条消息有新预算', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url, { body: raw }) => {
    const body = JSON.parse(raw);
    calls++;
    if (calls > 6) {
      return body.instructions?.includes('只返回一个判定词') ? completed('ALLOW') : completed('已回复。');
    }
    assert.ok(url.endsWith('/responses'));
    if (body.include?.includes('web_search_call.results')) return rejected(400, 'unsupported include web_search_call.results');
    return body.tools ? rejected(400, 'unsupported tools') : rejected(404, 'responses unavailable');
  });
  const run = responder(config, settings);
  const limited = { ...config, reply: { ...config.reply, agentPolicy: { generationRequests: 7 } } };
  const handle = createHandler(limited, await applicationPool(t), (text, _, ...args) => run(text, ...args), reviewReply);
  const sent = [];
  await handle(event('qq'), text => sent.push(text));
  assert.equal(calls, 6);
  assert.deepEqual(sent, [replyFallback.service]);
  await handle({ ...event('qq'), id: '2' }, text => sent.push(text));
  assert.equal(calls, 8);
  assert.deepEqual(sent, [replyFallback.service, '已回复。']);
});

for (const platform of ['qq', 'wechat']) {
  test(platform + ' 普通问题可自动搜索，重写复审和最终发送都保留完整来源', async t => {
    let reviews = 0;
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      const body = JSON.parse(options.body);
      assert.equal(url, base + '/responses');
      if (body.tools) {
        assert.equal(body.model, 'configured');
        assert.deepEqual(body.tools.map(tool => tool.name ?? tool.type), ['web_search', 'get_current_time', 'calculate', 'add_days', 'days_between']);
        assert.equal(body.tool_choice, undefined);
        assert.match(body.instructions, /客服/u);
        assert.equal(body.input.at(-1).content, '最新版本？');
        assert.ok(body.include.includes('web_search_call.results'));
        const cite = { type: 'url_citation', url: source, content: '官方已发布新版本。', uncited: true };
        return completed('版本说明 '.repeat(500), [cite, cite], [{ type: 'web_search_call', status: 'completed' }]);
      }
      assert.equal(body.tools, undefined);
      const material = JSON.parse(body.input.at(-1).content);
      if (platform === 'wechat') {
        assert.equal(material.evidence[0].text, '官方已发布新版本。');
        if (material.reasons) {
          assert.deepEqual(material.reasons, [{ check: 'coverage', reason: '漏答核心问题。', refs: [] }]);
          return completed('官方已发布。[S1]');
        }
        return completed(verdictText(reviews++ ? 'ALLOW' : 'MISSING_ANSWER', ['S1']));
      }
      assert.equal(material.evidence[0].excerpt, '官方已发布新版本。');
      if (body.instructions.includes('审核草稿')) {
        const final = reviews++ > 0;
        return completed(JSON.stringify({ policy: 'PASS', evidence: final ? 'SUPPORTED' : 'MISSING_ANSWER',
          issue: final ? '' : '漏答发布状态。', sourceIds: ['S1'], needsSearch: false, query: '' }));
      }
      assert.equal(material.issue, '漏答发布状态。');
      return completed('官方已发布。[S1]');
    });
    const answer = responder(config, settings);
    const handle = createHandler(config, await applicationPool(t), (text, cfg, ...args) => answer(text, ...args), reviewReply);
    const sent = [];
    await handle(event(platform), text => sent.push(text));
    assert.deepEqual(sent, ['官方已发布。[1]\n\n搜索来源\n[1] ' + source]);
    assert.equal(reviews, 2);
  });
}

for (const outcome of ['supported', 'contradicted', 'empty']) {
  test(`补查只执行一次，处理 ${outcome} 并按复审结果发送`, async t => {
    let searches = 0;
    let audits = 0;
    let rewrites = 0;
    let signal;
    let budget;
    let initial = 0;
    let upstreamCalls = 0;
    const fullBudget = outcome === 'supported';
    const old = 'https://example.com/old';
    const verdict = (evidence, sourceIds, needsSearch = false) => completed(JSON.stringify({ policy: 'PASS', evidence, sourceIds,
      needsSearch, query: needsSearch ? '新版本发布时间' : '', issue: evidence === 'SUPPORTED' ? '' : '发布状态有误或缺证据' }));
    t.mock.method(globalThis, 'fetch', async (url, { body: raw }) => {
      const body = JSON.parse(raw);
      upstreamCalls++;
      assert.ok(url.endsWith('/responses'));
      if (body.tools) {
        if (Array.isArray(body.input)) {
          initial++;
          if (fullBudget && initial === 1) return rejected(400, 'unsupported include web_search_call.results');
          if (fullBudget && initial < 5) return completed('', [], [timeCall('clock_' + initial)]);
          searches++;
          return completed('尚未发布。', [{ type: 'url_citation', url: old }]);
        }
        assert.deepEqual(body.tools, [{ type: 'web_search' }]);
        assert.equal(body.input, '新版本发布时间');
        if (fullBudget && body.include.includes('web_search_call.results')) return rejected(400, 'unsupported include web_search_call.results');
        searches++;
        const results = outcome === 'empty' ? [] : [{ url: source, title: '发布说明', snippet: '新版本已经发布。' }];
        return completed('搜索完成。', [], [{ type: 'web_search_call', status: 'completed', results }]);
      }
      if (body.instructions.startsWith('判断当前发言人')) return completed('{"op":"none"}');
      const material = JSON.parse(body.input.at(-1).content);
      if (!body.instructions.startsWith('审核草稿')) {
        rewrites++;
        assert.equal(material.evidence[0].excerpt, '新版本已经发布。');
        assert.equal(material.draft, undefined);
        const { id } = material.evidence[0];
        return completed(outcome === 'supported' ? `新版本已经发布。[${id}]` : `尚未发布。[${id}]`);
      }
      if (!audits++) return verdict('INSUFFICIENT_EVIDENCE', [], true);
      assert.equal(material.evidence[0].url, source);
      return verdict(outcome === 'supported' ? 'SUPPORTED' : 'CONTRADICTED', [material.evidence[0].id]);
    });
    const run = responder(config, settings);
    const handler = createHandler(config, await applicationPool(t), (text, _, history, instructions, options) => {
      signal ??= options.signal;
      budget ??= options.generationBudget;
      assert.equal(signal, options.signal);
      assert.equal(budget, options.generationBudget);
      return run(text, history, instructions, options);
    }, reviewReply);
    const sent = [];
    const message = fullBudget ? { ...event('qq'), text: '以后帮我查询最新版本？' } : event('qq');
    await handler(message, text => sent.push(text));
    assert.equal(searches, 2);
    assert.equal(audits, outcome === 'empty' ? 1 : 2);
    assert.equal(rewrites, outcome === 'empty' ? 0 : 1);
    assert.equal(sent.length, 1);
    if (fullBudget) assert.equal(upstreamCalls, 11);
    assert.equal(budget.snapshot().model_calls, upstreamCalls);
    assert.doesNotMatch(sent[0], /example\.com\/old|尚未发布/u);
    assert.equal(sent[0], { supported: '新版本已经发布。[1]\n\n搜索来源\n[1] ' + source,
      contradicted: '这次没能把查到的信息整理成可靠的答复。', empty: '这次没能核实你问的信息，暂时无法给出确定答案。' }[outcome]);
  });
}

test('网关拒绝额外 results 字段时保留搜索，用注释证据直接通过审核', async t => {
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (url, { body: raw }) => {
    const body = JSON.parse(raw);
    requests++;
    if (body.tools) {
      assert.ok(body.tools.some(tool => tool.type === 'web_search'));
      if (requests === 1) return rejected(400, 'unsupported include web_search_call.results');
      assert.ok(!body.include.includes('web_search_call.results'));
      return completed('官方已发布。', [{ type: 'url_citation', url: source, content: '官方已发布新版本。' }]);
    }
    const material = JSON.parse(body.input.at(-1).content);
    assert.equal(material.evidence[0].url, source);
    return completed(JSON.stringify({ policy: 'PASS', evidence: 'SUPPORTED', issue: '', sourceIds: ['S1'], needsSearch: false, query: '' }));
  });
  const run = responder(config, settings);
  const handler = createHandler(config, await applicationPool(t), (text, _, ...args) => run(text, ...args), reviewReply);
  const sent = [];
  await handler(event('qq'), text => sent.push(text));
  assert.equal(requests, 3);
  assert.deepEqual(sent, ['官方已发布。\n\n搜索来源\n[1] ' + source]);
});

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
    return completed(JSON.parse(results[0].output).data.dateTime);
  });
  const answer = responder(dbConfig, settings);
  const handle = createHandler(dbConfig, await applicationPool(t), (text, cfg, history, instructions, options) =>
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
  assert.equal(await responder(config, settings)('现在几点？', [], undefined, search), '时区无效，请使用 IANA 时区名称。');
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
  const answer = await responder(config, settings)('现在几点？', [], undefined, search);
  assert.equal(answer, '北京时间已确认。');
});

test('把现实年份纠正与历史假设区分，缺少本轮取时时不采用模型猜测', async t => {
  t.mock.method(globalThis, 'fetch', async () => completed('2025 年。'));
  const answer = responder(config, settings);
  const history = [{ role: 'assistant', content: '2025 年。' }];
  assert.equal(await answer('今年是2026年了', history, undefined, search), '本轮无法确认实时时间。');
  assert.equal(await answer('假设现在是2025年，举个例子。', [], undefined, search), '2025 年。');
  assert.equal(await answer('这段历史发生在哪一年？', [], undefined, search), '2025 年。');
});

test('控制自定义工具轮数，已取时但缺少最终答复时保留通用失败提示', async t => {
  let count = 0;
  t.mock.method(globalThis, 'fetch', async () => completed('中间消息', [], [timeCall('repeat_' + count++)]));
  assert.equal(await responder(config, settings)('现在几点？', [], undefined, search), '本轮工具调用未完成，请重试。');
  assert.equal(count, 4);
});

test('重复取时停止后仅暴露尚未使用的内置搜索', async t => {
  let requests = 0;
  let clock = Date.parse('2026-12-18T04:00:00Z');
  let evidence;
  t.mock.method(globalThis, 'fetch', async (_, { body: raw }) => {
    const body = JSON.parse(raw);
    if (++requests <= 3) return completed('', [], [timeCall('repeat_' + requests)]);
    assert.deepEqual(body.tools, [{ type: 'web_search' }]);
    const outputs = body.input.filter(item => item.type === 'function_call_output');
    assert.deepEqual(outputs.map(item => item.call_id), ['repeat_1', 'repeat_2', 'repeat_3']);
    assert.equal(new Set(outputs.map(item => item.output)).size, 1);
    return completed('新版本已发布。', [], [{
      type: 'web_search_call', status: 'completed', results: [{ url: source, snippet: '新版本已发布。' }],
    }]);
  });
  const answer = await responder(config, settings)('请核实最新发布状态。', [], undefined, {
    ...search, onSearch: items => { evidence = items; },
    now: () => { clock += 60000; return clock; },
  });
  assert.equal(answer, '新版本已发布。');
  assert.equal(requests, 4);
  assert.deepEqual(evidence, [{ url: source, title: '', excerpt: '新版本已发布。' }]);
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
  const handle = createHandler(config, await applicationPool(t), (text, cfg, ...args) => answer(text, ...args));
  await handle({ ...event('qq'), text: '以后出行我更喜欢高铁' }, () => {});
  await responder(config, { ...settings, LLM_BASE_URL: 'https://other.example/v1' })('你好', [], undefined, search);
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
