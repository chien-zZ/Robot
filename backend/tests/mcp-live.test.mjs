import assert from 'node:assert/strict';
import test from 'node:test';
import { responder } from '../reply.mjs';
import { reviewReply } from '../reply-review.mjs';
import { normalizeCatalog, mcpData } from '../mcp-catalog.mjs';
import { callMcp, discoverMcp } from '../mcp-transport.mjs';
import { toolFailure, toolSuccess } from '../tool-result.mjs';
import { searchMaterial } from '../web-answer-material.mjs';
import { modelPacket, weatherModel } from './mcp-fixture.mjs';

const allowed = new Set(['geocode_location', 'get_weather_forecast', 'get_air_quality']);
const endpoint = 'https://weather.chukai.io/mcp';
const config = { endpoint, auth_mode: 'none', connect_ms: 10000, execution_ms: 30000, result_bytes: 32768 };
const live = process.env.ECHO_TEST_LIVE_MCP === '1';

for (const protocol of ['chat', 'responses']) {
  test(`live MCP Hangzhou geocoding and forecast via synthetic ${protocol} provider`, { skip: !live }, async t => {
    const entries = normalizeCatalog(await discoverMcp(config), config).filter(tool => allowed.has(tool.name));
    assert.equal(entries.length, allowed.size);
    assert.ok(entries.every(({ definition }) => definition.readOnly !== 'blocked' && definition.schema));
    const invoked = [];
    const offers = entries.map(({ name, definition }, index) => ({
      external: true, effect: 'read', definition: { type: 'function', name: 'mcp_' + String(index + 1).repeat(32),
        description: name + ': ' + definition.description, parameters: definition.schema, strict: false },
      async execute(args) {
        invoked.push(name);
        const result = await callMcp(config, name, args);
        return toolSuccess(this.definition.name, mcpData(result, '', config.result_bytes));
      },
    }));
    const http = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      if (new URL(url).origin === 'https://1.1.1.1') return http(url, options);
      assert.equal(new URL(url).origin, 'https://model.example.test');
      return Response.json(weatherModel(protocol, JSON.parse(options.body)));
    });
    const answer = responder({ reply: { mode: 'model' } }, {
      pool: [{ id: 'synthetic', base: 'https://model.example.test', model: 'fixture', protocol }],
    });
    const reply = await answer('请查杭州实时天气。', [], undefined, {
      webSearch: true, mcpTurn: { offers, assertDelivery() {} },
    });
    assert.match(reply, /^杭州当前气温 -?\d+(\.\d+)? °C。$/u);
    assert.deepEqual(invoked, ['geocode_location', 'get_weather_forecast']);
  });
}

test('live Exa accepts anonymous discovery without a business tool call', { skip: !live }, async () => {
  const tools = await discoverMcp({ ...config, endpoint: 'https://mcp.exa.ai/mcp' });
  assert.ok(tools.some(({ name }) => name === 'web_search_exa'));
});

async function mixedResult(t, failRemote) {
  const name = 'mcp_' + 'a'.repeat(32);
  const offer = { external: true, effect: 'read',
    definition: { type: 'function', name, parameters: { type: 'object', properties: {} }, strict: false, description: 'fixture' },
    execute: async () => failRemote ? toolFailure(name, 'MCP_NO_DATA', '外部工具未找到可用数据。')
      : toolSuccess(name, { source: 'untrusted_external_data', value: { temperature: 7 } }) };
  const outcomes = [];
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    const body = JSON.parse(options.body);
    const messages = body.messages.filter(message => message.role === 'tool');
    if (!messages.length) {
      const call = { id: 'external', name, args: {} };
      const packet = modelPacket('chat', { call });
      packet.choices[0].message.tool_calls.push({
        id: 'calculation', type: 'function', function: { name: 'calculate', arguments: failRemote ? '{"expression":"6*7"}' : '{}' },
      });
      return Response.json(packet);
    }
    const data = messages.map(message => JSON.parse(message.content));
    assert.equal(data[0].ok, !failRemote);
    assert.equal(data[1].ok, failRemote);
    assert.match(body.messages[0].content, /仍无法核实的所问事项说明一次/u);
    const text = failRemote ? '外部工具未找到可用数据。\n6 × 7 等于 42。天气暂时无法核实。' : '杭州气温 7 °C。';
    return Response.json(modelPacket('chat', { text }));
  });
  const answer = responder({ reply: { mode: 'model' } }, {
    pool: [{ id: 'synthetic', base: 'https://model.example.test', model: 'fixture', protocol: 'chat' }],
  });
  const reply = await answer(failRemote ? '查询该城市的天气并计算 6×7。' : '查询杭州的天气。', [], undefined, {
    webSearch: true, mcpTurn: { offers: [offer], assertDelivery() {}, take: () => assert.fail('local tools must not consume MCP slots') },
    onMcpResult: result => outcomes.push(result),
  });
  assert.equal(reply, failRemote ? '6 × 7 等于 42。天气暂时无法核实。' : '杭州气温 7 °C。');
  assert.equal(outcomes[0].result.ok, !failRemote);
}

for (const failRemote of [true, false]) {
  test(`a failed ${failRemote ? 'MCP' : 'local'} lookup preserves an independent successful answer`, t => mixedResult(t, failRemote));
}

test('Web offers clock instructions without an MCP registry', async t => {
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    const { messages, tools } = JSON.parse(options.body);
    assert.ok(tools.some(tool => tool.function.name === 'get_current_time'));
    assert.match(messages[0].content, /必须在本轮调用 get_current_time/u);
    assert.doesNotMatch(messages[0].content, /本轮无法确认实时时间/u);
    return Response.json(modelPacket('chat', { text: '你好。' }));
  });
  const answer = responder({ reply: { mode: 'model' } }, {
    pool: [{ id: 'synthetic', base: 'https://model.example.test', model: 'fixture', protocol: 'chat' }],
  });
  assert.equal(await answer('打个招呼。', [], undefined, { webSearch: true }), '你好。');
});

test('mixed native search reconstructs only validated citations with successful or failed MCP results', async () => {
  const url = 'https://official.example.org/notice';
  const excerpts = [{ url, excerpt: '发布会明天举行。' }];
  for (const ok of [true, false]) {
    const mcpEvidence = [{ tool: 'fixture', result: ok ? toolSuccess('fixture', { temperature: 7 }) : toolFailure('fixture', 'MCP_NO_DATA', '无数据') }];
    const complete = async input => {
      const review = JSON.parse(input);
      assert.deepEqual(review.mcpEvidence, mcpEvidence);
      assert.equal(review.evidence[0].url, url);
      return JSON.stringify({ policy: 'PASS', evidence: 'SUPPORTED', issue: '', needsSearch: false, query: '', sourceIds: ['S1'],
        ...(ok && { toolQuotes: [] }) });
    };
    const options = { excerpts, mcpEvidence, complete };
    const result = await reviewReply({ ...options, draft: '发布会明天举行。[S1] [伪造](https://unverified.example.org/)' });
    assert.match(result.text, /搜索来源\n\[1\] https:\/\/official\.example\.org\/notice/u);
    assert.doesNotMatch(result.text, /unverified/u);
    assert.deepEqual(await reviewReply({ ...options, draft: '发布会明天举行。[S2]' }), { fallback: 'facts' });
  }
});

test('empty native search can pass strict review only on independent evidence and cannot certify a citation', async () => {
  const { searched, excerpts } = searchMaterial([
    { type: 'web_search_call', status: 'completed', results: null, query: '发布状态', durationMs: 12 },
    { type: 'web_search_call', status: 'failed', results: [{ url: 'https://example.org/failed', snippet: '发布会明天举行。' }] },
  ]);
  assert.equal(searched, true);
  assert.deepEqual(excerpts, []);
  const draft = '计算结果是 7，发布状态暂时无法核实。';
  const result = toolSuccess('fixture', { result: 7 });
  const complete = async (input, instructions, purpose) => {
    const review = JSON.parse(input);
    assert.deepEqual(review.evidence, []);
    assert.match(instructions, /拒绝任何无依据的事实、操作回执或引文/u);
    assert.equal(purpose, 'audit');
    return JSON.stringify({ policy: 'PASS', evidence: 'SUPPORTED', issue: '', needsSearch: false, query: '', sourceIds: [] });
  };
  for (const evidence of [{ localEvidence: [result] }, { mcpEvidence: [{ tool: 'fixture', result }] }]) {
    const options = { ...evidence, excerpts, draft, complete };
    assert.deepEqual(await reviewReply(options), { text: draft, rewritten: false });
    assert.deepEqual(await reviewReply({ ...options, draft: draft + '[S1]' }), { fallback: 'facts' });
    const invalidSource = async (...args) => {
      const verdict = JSON.parse(await complete(...args));
      return JSON.stringify({ ...verdict, sourceIds: ['S1'] });
    };
    assert.deepEqual(await reviewReply({ ...options, complete: invalidSource }), { fallback: 'service' });
  }
  assert.deepEqual(await reviewReply({
    excerpts, draft, mcpEvidence: [{ tool: 'fixture', result: toolFailure('fixture', 'MCP_NO_DATA', '无数据') }],
    complete: async () => '{"policy":"PASS","evidence":"SUPPORTED","issue":"","needsSearch":false,"query":"","sourceIds":[]}',
  }), { fallback: 'service' });
});

test('unrelated native excerpts do not require a citation for a supported partial tool answer', async () => {
  const draft = '计算结果是 42。杭州天气暂时无法核实。';
  const options = {
    question: '查杭州天气并计算 6×7。', draft,
    excerpts: [{ url: 'https://weather.example.test/', excerpt: '北京天气晴。' }],
    localEvidence: [toolSuccess('calculate', { result: 42, unrelated: { value: 19 } })],
    complete: async (input, instructions, purpose) => {
      assert.equal(purpose, 'audit');
      assert.match(instructions, /仍缺少依据的事项应说明一次/u);
      assert.match(instructions, /sourceIds 为空，toolQuotes 必填/u);
      assert.equal(JSON.parse(input).draft, draft);
      return JSON.stringify({ policy: 'PASS', evidence: 'SUPPORTED', issue: '', needsSearch: false, query: '',
        sourceIds: [], toolQuotes: ['42'] });
    },
  };
  assert.deepEqual(await reviewReply(options), { text: draft, rewritten: false });
  for (const quote of ['r', 'result', '4', '19']) {
    const complete = async (...args) => JSON.stringify({ ...JSON.parse(await options.complete(...args)), toolQuotes: [quote] });
    assert.deepEqual(await reviewReply({ ...options, complete }), { fallback: 'service' });
  }
});

test('ordinary and search audits can distinguish which city recovered from the same bare weather outcomes', async t => {
  const name = 'mcp_' + 'b'.repeat(32);
  const cities = ['Hangzhou', 'Shanghai'];
  let available;
  const offer = { external: true, effect: 'read', definition: { type: 'function', name, parameters: { type: 'object' } },
    execute: async ({ city }) => city === available ? toolSuccess(name, 7) : toolFailure(name, 'MCP_TIMEOUT', '查询超时。') };
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    const { messages } = JSON.parse(options.body);
    if (messages.some(message => message.role === 'tool')) return Response.json(modelPacket('chat', { text: '查询完成。' }));
    const tool_calls = cities.map(city => ({ id: 'private-' + city, type: 'function',
      function: { name, arguments: JSON.stringify({ city, hidden: 'private argument' }) } }));
    return Response.json({ choices: [{ message: { tool_calls }, finish_reason: 'tool_calls' }] });
  });
  const run = responder({ reply: { mode: 'model' } }, { pool: [{ base: 'https://model.invalid', model: 'test', protocol: 'chat' }] });
  const question = '查 Hangzhou 和 Shanghai 的气温。';
  for (const city of cities) {
    available = city;
    const mcpEvidence = [];
    await run(question, [], undefined, { webSearch: true, mcpTurn: { offers: [offer], assertDelivery() {} },
      onMcpResult: item => mcpEvidence.push(item) });
    assert.deepEqual(mcpEvidence.map(item => [item.subjects, item.result.ok]), cities.map(subject => [[subject], subject === city]));
    assert.doesNotMatch(JSON.stringify(mcpEvidence), /private/u);
    for (const excerpts of [undefined, [{ url: 'https://weather.invalid/', excerpt: '北京天气晴。' }]]) {
      const complete = async (input, instructions) => {
        const material = JSON.parse(input);
        assert.match(instructions, /同一工具的各次读取独立核对/u);
        const [supported] = material.mcpEvidence.find(item => item.result.ok).subjects;
        const correct = material.draft.startsWith(supported + ' 气温 7');
        return excerpts ? JSON.stringify({ policy: 'PASS', evidence: correct ? 'SUPPORTED' : 'CONTRADICTED',
          issue: correct ? '' : '张冠李戴', needsSearch: false, query: '', sourceIds: [], toolQuotes: ['7'] })
          : correct ? 'ALLOW' : 'UNSUPPORTED_TOOL_CLAIM';
      };
      const verify = (first, other) => reviewReply({ question, mcpEvidence, excerpts, complete, toolCloseout: true,
        draft: `${first} 气温 7 °C。${other} 气温无法核实。` });
      const other = cities.find(item => item !== city);
      assert.equal((await verify(city, other)).text, `${city} 气温 7 °C。${other} 气温无法核实。`);
      assert.deepEqual(await verify(other, city), { fallback: 'facts' });
    }
  }
});
