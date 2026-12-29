import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { installTracing, traced } from '../agent-trace.mjs';
import { ModelBudgetExceeded } from '../model-budget.mjs';
import { responder } from '../reply.mjs';
import { executionMetadata, traceExecution } from '../trace-execution.mjs';
import { toolLoop } from '../tool-loop.mjs';
import { toolFailure, toolSuccess } from '../tool-result.mjs';

const toolName = 'test_scale_count';
const emptyName = 'test_empty_input';
const unavailable = '本轮工具调用未完成，请重试。';
const paths = { responses: '/responses', chat: '/chat/completions' };
const countField = { count: { type: 'integer', minimum: 1, maximum: 3 } };
const proposal = (name, id, args) => ({ name, id, args });

async function traceTools(t) {
  const events = [];
  t.after(await installTracing(() => ({
    async start() {}, async end() {},
    async begin() { return { id: 'tool-accounting', secrets: new Set(), pending: Promise.resolve() }; },
    write(_trace, stage, status, detail) { return () => events.push({ stage, status, detail }); },
  })));
  return { events, run: work => traced('web', 'test', null, work, { requestAttempt: 2 }),
    results: () => events.filter(({ stage }) => stage === 'tool.result') };
}

function register(name, run, { properties = countField, available = () => true, effect = 'none' } = {}) {
  return {
    definition: {
      type: 'function', name, description: 'Synthetic tool used only by this test.', strict: false,
      parameters: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false },
    },
    available, effect, run,
  };
}

function packet(protocol, { calls = [], text = '' }) {
  if (protocol === 'responses') {
    const output = calls.map(({ name, id, args }) => ({
      type: 'function_call', id: 'item-' + id, call_id: id, name, arguments: args,
    }));
    if (text) output.push({ type: 'message', content: [{ type: 'output_text', text }] });
    return Response.json({ status: 'completed', output });
  }
  const tool_calls = calls.map(({ id, name, args }) => ({ id, type: 'function', function: { name, arguments: args } }));
  return Response.json({ choices: [{ finish_reason: calls.length ? 'tool_calls' : 'stop', message: { content: text, tool_calls } }] });
}

function chatSse(chunks) {
  const stream = chunks.map(chunk => 'data: ' + JSON.stringify(chunk) + '\n\n').join('') + 'data: [DONE]\n\n';
  return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
}

function chatStream({ calls = [], text = '' }) {
  const frame = (delta, finish_reason) => ({ choices: [{ index: 0, delta, finish_reason }] });
  const chunks = calls.length ? [
    frame({ tool_calls: calls.map(({ id, name, args }, index) => ({
      index, id, type: 'function', function: { name, arguments: args.slice(0, 1) },
    })) }),
    frame({ tool_calls: calls.map(({ args }, index) => ({ index, function: { arguments: args.slice(1) } })) }, 'tool_calls'),
  ] : [frame({ content: text }, 'stop')];
  return chatSse(chunks);
}

function fixture(t, protocol, receive, agentPolicy) {
  const answer = responder({ reply: { mode: 'model', agentPolicy } }, {
    pool: [{ id: 'synthetic', protocol, base: 'https://model.test', model: 'fixture' }],
  });
  let index = 0;
  const fetch = t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    assert.equal(new URL(url).origin, 'https://model.test');
    return receive(JSON.parse(body), index++, new URL(url).pathname);
  });
  return {
    ask: (text, options) => answer(text, [], undefined, { webSearch: true, ...options }),
    count: () => fetch.mock.callCount(),
  };
}

function declarations(protocol, body) {
  return (body.tools ?? []).map(tool => protocol === 'chat' ? tool.function : tool);
}

function feedback(protocol, body) {
  if (protocol === 'responses') return body.input.filter(item => item.type === 'function_call_output')
    .map(item => [item.call_id, JSON.parse(item.output)]);
  return body.messages.filter(item => item.role === 'tool')
    .map(item => [item.tool_call_id, JSON.parse(item.content)]);
}

for (const protocol of ['responses', 'chat']) {
  test(`${protocol} executes a temporary registration alongside built-ins and keeps it scoped to the turn`, async t => {
    const invocations = [];
    const pages = [];
    const url = 'https://example.org/notice';
    const finalUrl = 'https://example.org/news/7';
    const registration = register(toolName, ({ count }) => {
      invocations.push(count);
      return toolSuccess(toolName, { total: count * 7 });
    });
    const calls = [proposal(toolName, 'provider-scale', '{"count":3}'),
      proposal('calculate', 'provider-calc', '{"expression":"268*85%/3","decimalPlaces":2}'),
      proposal('get_current_time', 'provider-clock', '{}'), proposal('read_url', 'provider-url', JSON.stringify({ url }))];
    const transport = protocol === 'chat' ? chatStream : data => packet(protocol, data);
    const model = fixture(t, protocol, (body, round, path) => {
      assert.equal(path, paths[protocol]);
      if (round === 0) {
        const offered = declarations(protocol, body);
        const expected = protocol === 'chat' ? {
          name: toolName, description: registration.definition.description, parameters: registration.definition.parameters,
        } : registration.definition;
        assert.deepEqual(offered.find(tool => tool.name === toolName), expected);
        assert.ok(calls.every(call => offered.some(tool => tool.name === call.name)));
        return transport({ calls });
      }
      if (round === 1) {
        const results = feedback(protocol, body);
        assert.deepEqual(results.map(([id]) => id), calls.map(call => call.id));
        const [scale, calculation, clock, page] = results.map(([, result]) => result);
        assert.deepEqual(scale, toolSuccess(toolName, { total: 21 }));
        assert.deepEqual(calculation, toolSuccess('calculate', { expression: '268*85%/3', result: 75.93, rounded: true }));
        assert.deepEqual(clock, toolSuccess('get_current_time', { timeZone: 'Asia/Shanghai', dateTime: '2027年1月1日星期五 00:00:01' }));
        assert.deepEqual(page, toolSuccess('read_url', { url: finalUrl, text: '合成公告' }));
        return transport({ text: `样例合计 ${scale.data.total}，人均 ${calculation.data.result}。` });
      }
      assert.equal(round, 2);
      const offered = declarations(protocol, body);
      assert.ok(offered.some(tool => tool.name === 'calculate'));
      assert.ok(!offered.some(tool => tool.name === toolName));
      return packet(protocol, { calls: [calls[0]] });
    });
    const answer = await model.ask('读一下 ' + url, {
      ...(protocol === 'chat' && { turn: { delta() {}, step() {} } }),
      localToolRegistrations: [registration], now: () => Date.parse('2026-12-31T16:00:01Z'),
      readUrl: async ({ url }) => { pages.push(url); return toolSuccess('read_url', { url: finalUrl, text: '合成公告' }); },
    });
    assert.equal(answer, `样例合计 21，人均 75.93。\n\n网页来源\n[1] ${finalUrl}`);
    assert.equal(await model.ask('继续计算'), unavailable);
    assert.deepEqual(invocations, [3]);
    assert.deepEqual(pages, [url]);
    assert.equal(model.count(), 3);
  });

  test(`${protocol} correlates schema and handler failures without running malformed proposals`, async t => {
    const invocations = [];
    const refused = toolFailure(toolName, 'SYNTHETIC_DENIED', '样例次数已用完。');
    const registrations = [register(toolName, ({ count }) => { invocations.push(count); return refused; }),
      register(emptyName, () => { invocations.push('empty'); return toolSuccess(emptyName, {}); }, { properties: {} })];
    const invalid = ['{', '[]', '{}', '{"count":2,"extra":true}', '{"count":"2"}', '{"count":4}']
      .map((args, index) => proposal(toolName, 'bad-' + index, args));
    invalid.push(proposal(emptyName, 'explicit-null', null));
    const calls = [...invalid, proposal(toolName, 'handler-error', '{"count":3}'), proposal(emptyName, 'explicit-empty', '{}')];
    const model = fixture(t, protocol, (body, round) => {
      if (round === 0) return packet(protocol, { calls });
      assert.equal(round, 1);
      const expected = invalid.map(call => [call.id, toolFailure(call.name, 'INVALID_ARGUMENTS', '工具参数格式无效。')]);
      assert.deepEqual(feedback(protocol, body), [...expected, ['handler-error', refused], ['explicit-empty', toolSuccess(emptyName, {})]]);
      return packet(protocol, { text: '模型声称操作成功。' });
    }, { invalidArgumentsPerTool: 8 });
    assert.equal(await model.ask('计算样例', { localToolRegistrations: registrations }), unavailable);
    assert.deepEqual(invocations, [3, 'empty']);
    assert.equal(model.count(), 2);
  });

  for (const scenario of ['unknown', 'unoffered', 'revoked']) {
    test(`${protocol} rejects ${scenario} tool proposals with zero handler effects`, async t => {
      let allowed = scenario !== 'unoffered';
      const invocations = [];
      const registration = register(toolName, args => { invocations.push(args); return toolSuccess(toolName, args); },
        { available: () => allowed });
      const known = proposal(toolName, 'provider-call', '{"count":2}');
      const model = fixture(t, protocol, (body, round) => {
        if (round === 0) {
          assert.equal(declarations(protocol, body).some(tool => tool.name === toolName), allowed);
          allowed = scenario !== 'revoked';
          const calls = scenario === 'unknown' ? [known, proposal(toolName.toUpperCase(), 'unknown-call', known.args)] : [known];
          return packet(protocol, { calls });
        }
        assert.equal(scenario, 'revoked');
        assert.equal(round, 1);
        assert.deepEqual(feedback(protocol, body), [[known.id, toolFailure(toolName, 'TOOL_NOT_AVAILABLE', '本轮无法使用该工具。')]]);
        return packet(protocol, { text: '已执行。' });
      });
      assert.equal(await model.ask('计算样例', { localToolRegistrations: [registration] }), unavailable);
      assert.deepEqual(invocations, []);
      assert.equal(model.count(), scenario === 'revoked' ? 2 : 1);
    });
  }

  test(`${protocol} cancellation between admitted calls prevents the next handler and feedback`, async t => {
    const controller = new AbortController();
    const invocations = [];
    const registrations = [register(emptyName, () => {
      controller.abort();
      return toolSuccess(emptyName, {});
    }, { properties: {} }), register(toolName, args => { invocations.push(args); return toolSuccess(toolName, args); })];
    const model = fixture(t, protocol, (_, round) => {
      assert.equal(round, 0);
      return packet(protocol, { calls: [proposal(emptyName, 'stop-first', '{}'), proposal(toolName, 'waiting', '{"count":2}')] });
    });
    await assert.rejects(model.ask('计算样例', { localToolRegistrations: registrations, signal: controller.signal }), /abort/iu);
    assert.deepEqual(invocations, []);
    assert.equal(model.count(), 1);
  });

  test(`${protocol} rejects duplicate and mixed staged batches before any handler runs`, async t => {
    const effects = [];
    const stage = register(toolName, args => { effects.push(args); return toolSuccess(toolName, { pending: true }); },
      { effect: 'staged_write' });
    const read = register(emptyName, () => { effects.push('read'); return toolSuccess(emptyName, {}); }, { properties: {} });
    const write = proposal(toolName, 'write', '{"count":2}');
    const batches = [[write, write], [write, { ...write, id: 'another-write' }], [write, proposal(emptyName, 'read', '{}')]];
    const model = fixture(t, protocol, (_, index) => packet(protocol, { calls: batches[index] }));
    for (const [index] of batches.entries()) {
      assert.equal(await model.ask('计算样例', { localToolRegistrations: [stage, read] }), unavailable);
      assert.equal(model.count(), index + 1);
    }
    assert.deepEqual(effects, []);
    assert.equal(model.count(), batches.length);
  });

  test(`${protocol} cannot reuse a prior valid result to authorize a downgrade or replay a pinned call`, async t => {
    const invocations = [];
    const registration = register(toolName, ({ count }) => { invocations.push(count); return toolSuccess(toolName, { total: count * 7 }); });
    const call = proposal(toolName, 'reused-provider-id', '{"count":2}');
    const rejected = () => Response.json({ error: { message: 'unsupported tools' } }, { status: 400 });
    const model = fixture(t, protocol, (body, round, path) => {
      assert.equal(path, round === 3 ? paths.chat : paths[protocol]);
      if (round === 0 || round === 4) return packet(protocol, { calls: [call] });
      if (round === 1 || round === 5) {
        const results = feedback(protocol, body);
        assert.deepEqual(results, [[call.id, toolSuccess(toolName, { total: 14 })]]);
        return round === 5 ? rejected() : packet(protocol, { text: `样例合计 ${results[0][1].data.total}` });
      }
      if (round === 2) {
        assert.ok(declarations(protocol, body).some(tool => tool.name === toolName));
        return protocol === 'responses' ? Response.json({}, { status: 404 }) : rejected();
      }
      assert.equal(round, 3);
      assert.equal(body.tools, undefined);
      assert.deepEqual(feedback('chat', body), []);
      return packet('chat', { calls: [call], text: '样例合计 14' });
    });
    const options = { localToolRegistrations: [registration] };
    assert.equal(await model.ask('计算样例', options), '样例合计 14');
    assert.equal(await model.ask('再次计算', options), unavailable);
    assert.deepEqual(invocations, [2]);
    assert.equal(await model.ask('检查固定路由', options), unavailable);
    assert.deepEqual(invocations, [2, 2]);
    assert.equal(model.count(), 6);
  });
}

test('Chat refuses malformed, unidentified, colliding or truncated modern staged calls', async t => {
  const invocations = [];
  const stage = register(toolName, args => { invocations.push(args); return toolSuccess(toolName, {}); }, { effect: 'staged_write' });
  const request = { id: 'provider-write', type: 'function', function: { name: toolName, arguments: '{"count":2}' } };
  const delta = { ...request, index: 0 };
  const json = (tool_calls, finish_reason = 'tool_calls') => Response.json({
    choices: [{ finish_reason, message: { tool_calls, content: '模型声称已写入。' } }],
  });
  const frame = (tool_calls, finish_reason) => ({ choices: [{ delta: { tool_calls }, finish_reason }] });
  const fixtures = [
    () => json([request, null]), () => json([{ ...request, id: undefined }]),
    () => json([request, { ...request }]), () => json([request], 'length'),
    () => chatSse([frame([delta, null], 'tool_calls')]), () => chatSse([frame([delta]), frame([{}], 'tool_calls')]),
    () => chatSse([frame([{ ...delta, id: undefined }], 'tool_calls')]),
    () => chatSse([frame([delta], 'length')]),
    () => chatSse([frame([delta]), frame([{ index: 0, id: 'changed-id' }], 'tool_calls')]),
    () => chatSse([frame([delta]), frame([{ index: 1, id: delta.id }], 'tool_calls')]),
    () => chatSse([frame([delta, { index: 0, id: delta.id }], 'tool_calls')]),
  ];
  const model = fixture(t, 'chat', (_, index) => fixtures[index]());
  for (const [index] of fixtures.entries()) {
    const turn = index >= 4 ? { delta() {} } : undefined;
    assert.equal(await model.ask('执行样例', { localToolRegistrations: [stage], turn }), unavailable);
    assert.equal(model.count(), index + 1);
  }
  assert.deepEqual(invocations, []);
});

test('Chat still executes a valid legacy function call and returns length-limited text', async t => {
  const runs = [];
  const registration = register(toolName, args => { runs.push(args.count); return toolSuccess(toolName, { total: 14 }); });
  const model = fixture(t, 'chat', (body, round) => {
    if (round === 0) return Response.json({ choices: [{ finish_reason: 'function_call', message: {
      function_call: { name: toolName, arguments: '{"count":2}' },
    } }] });
    assert.deepEqual(feedback('chat', body), [['call_0', toolSuccess(toolName, { total: 14 })]]);
    return Response.json({ choices: [{ finish_reason: 'length', message: { content: '样例合计 14。' } }] });
  });
  assert.equal(await model.ask('计算样例', { localToolRegistrations: [registration] }), '样例合计 14。');
  assert.deepEqual(runs, [2]);
  assert.equal(model.count(), 2);
});

const malformedBatches = ['missing-arguments', 'blank-id', 'malformed-sibling', 'unfinished', 'conflicting-decision'];
for (const [protocol, scenario] of ['chat', 'responses'].flatMap(protocol => malformedBatches.map(scenario => [protocol, scenario]))) {
  test(`${protocol} rejects ${scenario} without running a valid sibling`, async t => {
    const call = proposal(toolName, 'valid', '{"count":2}');
    const registration = register(toolName, t.mock.fn(args => toolSuccess(toolName, args)));
    const model = fixture(t, protocol, async (_, round) => {
      assert.equal(round, 0);
      const second = { ...call, id: scenario === 'blank-id' ? ' ' : 'second', args: scenario === 'missing-arguments' ? undefined : call.args };
      const data = await packet(protocol, { calls: [call, second] }).json();
      if (protocol === 'chat') {
        const [choice] = data.choices;
        if (scenario === 'malformed-sibling') choice.message.tool_calls[1] = null;
        if (scenario === 'unfinished') choice.finish_reason = 'length';
        if (scenario === 'conflicting-decision') data.choices.push({ index: 1, message: { content: '其他决定' } });
      } else {
        if (scenario === 'malformed-sibling') data.output[1] = null;
        if (scenario === 'unfinished') data.output[1].status = 'in_progress';
        if (scenario === 'conflicting-decision') {
          const frames = [
            { type: 'response.output_item.added', output_index: 1, item: { ...data.output[1], call_id: 'different' } },
            { type: 'response.completed', response: data },
          ];
          return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''), {
            headers: { 'Content-Type': 'text/event-stream' },
          });
        }
      }
      return Response.json(data);
    });
    const turn = protocol === 'responses' && scenario === 'conflicting-decision' ? { delta: assert.fail } : undefined;
    assert.equal(await model.ask('计算样例', { localToolRegistrations: [registration], turn }), unavailable);
    assert.equal(model.count(), 1);
    assert.equal(registration.run.mock.callCount(), 0);
  });
}

for (const protocol of ['chat', 'responses']) {
  test(`${protocol} refuses to reuse a provider call ID after a successful earlier round`, async t => {
    const writes = [];
    const stage = register(toolName, args => { writes.push(args); return toolSuccess(toolName, {}); }, { effect: 'staged_write' });
    const model = fixture(t, protocol, (body, round) => {
      if (round === 0) return packet(protocol, { calls: [proposal('calculate', 'reused', '{"expression":"1+2"}')] });
      assert.equal(round, 1);
      assert.deepEqual(feedback(protocol, body), [['reused', toolSuccess('calculate', { expression: '1+2', result: 3, rounded: false })]]);
      return packet(protocol, { calls: [proposal(toolName, 'reused', '{"count":2}')] });
    });
    assert.equal(await model.ask('执行样例', { localToolRegistrations: [stage] }), unavailable);
    assert.deepEqual(writes, []);
    assert.equal(model.count(), 2);
  });

  test(`${protocol} sends only safe envelopes and refuses to replay uncertain staged writes`, async t => {
    const trace = await traceTools(t);
    const privateText = 'synthetic internal detail';
    const badResult = toolFailure(toolName, 'INVALID_TOOL_RESULT', '工具返回格式无效。');
    const thrown = toolFailure(toolName, 'TOOL_EXECUTION_FAILED', '工具执行失败。');
    const cyclic = {};
    cyclic.self = cyclic;
    const cases = [
      [() => ({ ok: false }), badResult, false],
      [() => toolSuccess('wrong_tool', privateText), badResult, false],
      [() => ({ ...toolSuccess(toolName, {}), extra: privateText }), badResult, false],
      [() => ({ tool: toolName, ok: false, data: null, error: { code: 'REFUSED', message: '拒绝执行', extra: privateText } }), badResult, false],
      [() => toolSuccess(toolName, { value: 1n }), badResult, false],
      [() => toolSuccess(toolName, cyclic), badResult, true],
      [() => { throw Error(privateText); }, thrown, true],
    ];
    let current;
    let runs = 0;
    const stage = register(toolName, () => { runs++; return current[0](); }, { effect: 'staged_write' });
    const call = proposal(toolName, 'provider-write', '{"count":2}');
    const model = fixture(t, protocol, (body, index) => {
      if (index % 2 === 0) return packet(protocol, { calls: [call] });
      assert.deepEqual(feedback(protocol, body), [[call.id, current[1]]]);
      return packet(protocol, current[2] ? { calls: [{ ...call, id: 'retry-write' }] } : { text: '模型声称已写入。' });
    });
    for (const [index, scenario] of cases.entries()) {
      current = scenario;
      const answer = await trace.run(() => model.ask('执行样例', { localToolRegistrations: [stage] }));
      assert.equal(answer, scenario[1].error.message);
      assert.equal(runs, index + 1);
      assert.equal(model.count(), 2 * (index + 1));
    }
    assert.equal(trace.results().filter(({ detail }) => detail.admission === 'dispatched').length, cases.length);
  });
}

test('tool cancellation, deadline and model budget errors propagate without model feedback', async t => {
  let interruption;
  const registration = register(toolName, () => { throw interruption; });
  const call = proposal(toolName, 'provider-call', '{"count":2}');
  const model = fixture(t, 'responses', (body, round) => {
    assert.deepEqual(feedback('responses', body), []);
    assert.ok(round < 3);
    return packet('responses', { calls: [call] });
  });
  for (const error of [new ModelBudgetExceeded(), new DOMException('Cancelled', 'AbortError'), new DOMException('Expired', 'TimeoutError')]) {
    interruption = error;
    await assert.rejects(model.ask('执行样例', { localToolRegistrations: [registration] }), actual => actual === error);
  }
  assert.equal(model.count(), 3);
});

test('streamed Chat text cannot report success after an invalid handler result', async t => {
  const deltas = [];
  const registration = register(toolName, () => ({ ok: false }));
  const model = fixture(t, 'chat', (body, round) => {
    if (round === 0) return chatStream({ calls: [proposal(toolName, 'provider-call', '{"count":2}')] });
    assert.deepEqual(feedback('chat', body), [['provider-call', toolFailure(toolName, 'INVALID_TOOL_RESULT', '工具返回格式无效。')]]);
    return chatStream({ text: '模型声称已执行。' });
  });
  const answer = await model.ask('执行样例', { localToolRegistrations: [registration], turn: { delta: text => deltas.push(text) } });
  assert.equal(answer, unavailable);
  assert.deepEqual(deltas, []);
  assert.equal(model.count(), 2);
});

for (const protocol of ['responses', 'chat']) {
  test(`${protocol} pauses invalid calls while retaining a distinct read and paired tool-free synthesis`, async t => {
    const trace = await traceTools(t);
    const runs = [];
    const read = register(toolName, ({ count }) => {
      runs.push(count);
      return toolSuccess(toolName, { count });
    });
    const other = register(emptyName, () => toolSuccess(emptyName, { available: true }), { properties: {} });
    const model = fixture(t, protocol, (body, round) => {
      if (!round) return packet(protocol, { calls: [
        proposal(toolName, 'bad-one', '{}'), proposal(toolName, 'bad-two', '{"count":0}'),
        proposal(toolName, 'paused', '{"count":2}'), proposal(emptyName, 'other', '{}'),
      ] });
      const expected = [
        ['bad-one', 'INVALID_ARGUMENTS'], ['bad-two', 'INVALID_ARGUMENTS'], ['paused', 'TOOL_PAUSED'], ['other', { available: true }],
      ];
      if (round > 1) expected.push(['reused', { available: true }]);
      assert.deepEqual(feedback(protocol, body).map(([id, result]) => [id, result.error?.code ?? result.data]), expected);
      if (round === 1) {
        assert.ok(!declarations(protocol, body).some(tool => tool.name === toolName));
        return packet(protocol, { calls: [proposal(emptyName, 'reused', '{}')] });
      }
      assert.equal(round, 2);
      assert.equal(body.tools, undefined);
      return packet(protocol, { text: '可独立核实另一项。' });
    }, { generationRequests: 3 });
    const answer = await trace.run(() => model.ask('查询两项', { localToolRegistrations: [read, other] }));
    assert.match(answer, /可独立核实另一项/u);
    assert.deepEqual(runs, []);
    assert.deepEqual(trace.results().map(({ detail }) => [detail.admission, detail.code ?? null, detail.ms !== null]), [
      ['invalid', 'INVALID_ARGUMENTS', false], ['invalid', 'INVALID_ARGUMENTS', false], ['denied', 'TOOL_PAUSED', false],
      ['dispatched', null, true], ['reused', null, false],
    ]);
    assert.ok(trace.results().every(({ detail }) => detail.requestAttempt === 2));
    assert.equal(trace.events.filter(({ stage, status }) => stage === 'tool.guard' && status === 'dispatched').length, 1);
  });
}

test('canonical argument reuse contains two-tool cycles without redispatch', async t => {
  const runs = [];
  const fields = { ...countField, second: { type: 'integer' } };
  const registrations = [toolName, emptyName].map(name => register(name, args => {
    runs.push([name, args.count, args.second]);
    return toolSuccess(name, args);
  }, { properties: fields }));
  const model = fixture(t, 'chat', (body, round) => {
    if (!body.tools) {
      assert.equal(round, 4);
      assert.equal(feedback('chat', body).length, 4);
      return packet('chat', { text: '已核实两项。' });
    }
    return packet('chat', { calls: [proposal(round % 2 ? emptyName : toolName, 'call-' + round,
      round < 2 ? '{"count":2,"second":3}' : '{"second":3,"count":2}')] });
  });
  assert.match(await model.ask('查询两项', { localToolRegistrations: registrations }), /已核实两项/u);
  assert.deepEqual(runs, [[toolName, 2, 3], [emptyName, 2, 3]]);
});

test('cancel while authorizing a local tool leaves the handler and dispatch limit untouched', async t => {
  const trace = await traceTools(t);
  const controller = new AbortController();
  const loop = toolLoop({ toolDispatches: 1 });
  const registration = register(toolName, assert.fail);
  const model = fixture(t, 'chat', () => packet('chat', { calls: [proposal(toolName, 'read', '{"count":2}')] }));
  let checks = 0;
  await assert.rejects(trace.run(() => model.ask('查询计数', {
    signal: controller.signal, toolLoop: loop, localToolRegistrations: [registration],
    async assertAccess() { if (++checks === 3) controller.abort(); },
  })), { name: 'AbortError' });
  assert.equal(checks, 3);
  assert.equal(model.count(), 1);
  assert.equal(loop.exhausted(), false);
  assert.deepEqual(trace.results().map(({ status, detail }) => [status, detail.admission, detail.ms]), [['cancelled', 'denied', null]]);
});

test('query work deadline preserves time for synthesis and rejects a tool proposal during synthesis', async t => {
  const trace = await traceTools(t);
  let summaryRequests = 0;
  const fast = register(toolName, () => toolSuccess(toolName, { count: 7 }));
  const slow = register(emptyName, async (_, { signal }) => {
    await wait(5000, undefined, { signal });
    assert.fail('query work did not time out');
  }, { properties: {} });
  const model = fixture(t, 'chat', (body, round) => {
    if (!round) return packet('chat', { calls: [proposal(toolName, 'fast', '{"count":2}'), proposal(emptyName, 'slow', '{}')] });
    assert.equal(body.tools, undefined);
    assert.equal(feedback('chat', body).length, 2);
    summaryRequests++;
    return packet('chat', { calls: [proposal(toolName, 'blocked-summary', '{"count":2}')] });
  }, { timeoutMs: 1500 });
  const answer = await trace.run(() => model.ask('查询两项', { localToolRegistrations: [fast, slow] }));
  assert.match(answer, /查询时间已用完/u);
  assert.equal(summaryRequests, 1);
  assert.deepEqual(trace.results().map(({ status, detail }) => [status, detail.admission, Number.isInteger(detail.ms)]),
    [['ok', 'dispatched', true], ['timeout', 'dispatched', true]]);
  const attemptEvents = trace.events.filter(({ stage }) => stage.startsWith('model.'))
    .map(event => ({ ...event, detail: { attempt: event.detail.attempt, ...executionMetadata(event.detail, event.stage) } }));
  assert.deepEqual(traceExecution(attemptEvents, 1).attempts.map(({ purpose, stage }) => [purpose, stage]),
    [['answer', 'generation'], ['tool_summary', 'generation']]);
});

test('generation limit counts failed candidates and keeps its reserved request on the pinned protocol', async t => {
  const registration = register(toolName, () => toolSuccess(toolName, { count: 7 }));
  const answer = responder({ reply: { mode: 'model', agentPolicy: { generationRequests: 3 } } }, {
    pool: [
      { id: 'first', protocol: 'responses', base: 'https://first.test', model: 'first' },
      { id: 'second', protocol: 'chat', base: 'https://second.test', model: 'second' },
    ],
  });
  const dispatches = [];
  t.mock.method(globalThis, 'fetch', async (url, { body: raw }) => {
    dispatches.push(url);
    if (dispatches.length === 1) return Response.json({}, { status: 503 });
    const body = JSON.parse(raw);
    if (dispatches.length === 2) return packet('chat', { calls: [proposal(toolName, 'read', '{"count":2}')] });
    assert.equal(body.tools, undefined);
    assert.equal(feedback('chat', body)[0][1].data.count, 7);
    return packet('chat', { text: '已核实 7。' });
  });
  assert.equal(await answer('查询计数', [], undefined, { webSearch: true, localToolRegistrations: [registration] }), '已核实 7。');
  assert.deepEqual(dispatches, ['https://first.test/responses', 'https://second.test/chat/completions', 'https://second.test/chat/completions']);
});

test('one turn-wide dispatch counter covers multiple tools and starts fresh on the next question', async t => {
  const trace = await traceTools(t);
  const runs = [];
  const registrations = [toolName, emptyName].map(name => register(name, ({ count }) => {
    runs.push([name, count]);
    return toolSuccess(name, { count });
  }));
  const model = fixture(t, 'chat', (body, round) => {
    if (round % 2 === 0) return packet('chat', { calls: [
      proposal(toolName, 'first', '{"count":1}'), proposal(emptyName, 'second', '{"count":2}'),
      proposal(toolName, 'over-budget', '{"count":3}'),
    ] });
    assert.equal(body.tools, undefined);
    assert.deepEqual(feedback('chat', body).map(([id, result]) => [id, result.error?.code ?? result.data.count]),
      [['first', 1], ['second', 2], ['over-budget', 'TOOL_TURN_LIMIT']]);
    return packet('chat', { text: '可确认前两项。' });
  }, { toolDispatches: 2 });
  for (const question of ['查询三项', '再查询三项']) {
    assert.match(await trace.run(() => model.ask(question, { localToolRegistrations: registrations })), /可确认前两项/u);
  }
  assert.deepEqual(runs, [[toolName, 1], [emptyName, 2], [toolName, 1], [emptyName, 2]]);
  const denied = trace.results().filter(({ detail }) => detail.admission === 'denied');
  assert.deepEqual(denied.map(({ status, detail }) => [status, detail.code, detail.ms]), Array(2).fill(['rejected', 'TOOL_TURN_LIMIT', null]));
  assert.equal(trace.results().filter(({ detail }) => detail.admission === 'dispatched').length, runs.length);
});

test('disabling read reuse rejects duplicate effects and disabling finalization leaves the fallback', async t => {
  let runs = 0;
  const registration = register(toolName, () => { runs++; return toolSuccess(toolName, { count: 7 }); });
  const model = fixture(t, 'chat', (body, round) => {
    assert.ok(body.tools);
    assert.ok(round < 2);
    return packet('chat', { calls: [proposal(toolName, 'call-' + round, '{"count":2}')] });
  }, { toolBatches: 2, reuseReads: false, finalizeWithEvidence: false });
  assert.equal(await model.ask('查询计数', { localToolRegistrations: [registration] }), unavailable);
  assert.equal(runs, 1);
  assert.equal(model.count(), 2);
});

for (const reuseReads of [true, false]) {
  test(`only authorized URL fetches use dispatches with reuseReads=${reuseReads}`, async t => {
    const urls = ['first', 'second', 'third', 'fourth'].map(path => 'https://example.org/' + path);
    const reads = [];
    const proposals = ['https://example.org/unlisted', urls[0], 'HTTPS://EXAMPLE.ORG:443/first#section', ...urls.slice(1)]
      .map((url, index) => proposal('read_url', 'page-' + index, JSON.stringify({ url })));
    proposals.push(proposal('calculate', 'calculate', '{"expression":"2+3"}'));
    const model = fixture(t, 'chat', (body, round) => {
      if (!round) return packet('chat', { calls: proposals });
      const results = feedback('chat', body).map(([, result]) => result.error?.code ?? result.data.url ?? result.data.result);
      assert.deepEqual(results, ['URL_NOT_PROVIDED', urls[0], reuseReads ? urls[0] : 'TOOL_DUPLICATE',
        urls[1], urls[2], 'READ_LIMIT_REACHED', 5]);
      assert.equal(body.tools, undefined);
      return packet('chat', { text: '三个网页和计算结果已取得。' });
    }, { toolDispatches: 4, reuseReads });
    const answer = await model.ask('请读取 ' + urls.join(' ') + ' 并计算 2+3。', {
      readUrl: async ({ url }) => { reads.push(url); return toolSuccess('read_url', { url, text: '示例原文' }); },
    });
    assert.match(answer, /三个网页和计算结果已取得/u);
    assert.deepEqual(reads, urls.slice(0, 3));
  });
}
