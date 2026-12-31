import assert from 'node:assert/strict';
import test from 'node:test';
import { assistantToolRegistry, turnTools } from '../assistant-tools.mjs';
import { createLocalToolRegistry } from '../local-tool-registry.mjs';
import { externalName } from '../mcp-catalog.mjs';
import { attachUpstreamStream, parseChatResponse, parseResponsesResponse } from '../model-adapter.mjs';
import { responder } from '../reply.mjs';
import { toolSuccess } from '../tool-result.mjs';
import { publicProgress, trackWebProgress } from '../web-progress.mjs';

function probe(name = 'probe') {
  return {
    definition: {
      type: 'function', name, description: 'Return the requested count.', strict: false,
      parameters: {
        type: 'object', additionalProperties: false, required: ['count'],
        properties: { count: { type: 'integer', minimum: 1, maximum: 3 } },
      },
    },
    effect: 'none', available: context => context.allowed,
    run(args, context) {
      context.calls.push(args.count);
      return toolSuccess(name, { count: args.count });
    },
  };
}

test('duplicate names and unsupported schema keywords are rejected at registration', () => {
  const tool = probe();
  assert.throws(() => createLocalToolRegistry([tool, probe()]), /Duplicate local tool: probe/u);
  tool.definition.parameters.properties.count.enum = [1, 2];
  assert.throws(() => createLocalToolRegistry([tool]), /Unsupported local tool parameters/u);
});

test('reserved external names are rejected before either tool runs, while ordinary extensions coexist', async () => {
  const name = externalName('01234567-89ab-4def-8123-456789abcdef');
  const calls = [];
  const collision = {
    ...probe(name),
    available: () => { calls.push('collision availability'); return true; },
    run: () => { calls.push('collision execution'); return toolSuccess(name, {}); },
  };
  const external = {
    definition: collision.definition, effect: 'read', external: true,
    async execute({ count }) {
      calls.push('external execution');
      return toolSuccess(name, { count });
    },
  };
  const options = { allowed: true, calls, mcpTurn: { offers: [external] } };
  const reserved = { name: 'TypeError', message: `Reserved external tool name: ${name}` };
  assert.throws(() => createLocalToolRegistry([collision]), reserved);
  assert.throws(() => turnTools('你好', { ...options, localToolRegistrations: [collision] }), reserved);
  assert.deepEqual(calls, []);

  const local = {
    ...probe('mcp_probe'),
    available: () => true,
    run(args) {
      calls.push(args.count);
      return toolSuccess('mcp_probe', args);
    },
  };
  const turn = turnTools('你好', { ...options, localToolRegistrations: [local] });
  assert.deepEqual(turn.definitions.filter(tool => tool.name.startsWith('mcp_')), [local.definition, external.definition]);
  assert.deepEqual(turn.offer('mcp_probe')?.definition, local.definition);
  assert.equal(turn.offer(name), external);
  assert.deepEqual(await turn.execute('mcp_probe', { count: 2 }), toolSuccess('mcp_probe', { count: 2 }));
  assert.deepEqual(await turn.execute(name, { count: 3 }), toolSuccess(name, { count: 3 }));
  assert.deepEqual(calls, [2, 'external execution']);
});

test('provider declarations expose only a frozen projection of the trusted schema', async () => {
  const tool = probe();
  const registry = createLocalToolRegistry([tool]);
  const context = { allowed: true, calls: [] };
  const turn = registry.forTurn(context);
  assert.deepEqual(turn.definitions, [tool.definition]);
  assert.deepEqual(registry.names, ['probe']);
  assert.equal(registry.effect('probe'), 'none');
  tool.definition.parameters.properties.count.maximum = 20;
  assert.throws(() => { turn.definitions[0].parameters.properties.count.maximum = 20; }, TypeError);
  for (const args of [null, [], '2', {}, { count: '2' }, { count: 2.5 }, { count: 4 },
    { count: 0 }, { count: 2, extra: true }, JSON.parse('{"count":2,"__proto__":{}}')]) {
    assert.equal((await turn.execute('probe', args)).error?.code, 'INVALID_ARGUMENTS');
  }
  assert.deepEqual(context.calls, []);
  assert.deepEqual(await turn.execute('probe', { count: 3 }), toolSuccess('probe', { count: 3 }));
  assert.deepEqual(context.calls, [3]);
});

test('execution requires the original offer, current availability and an active turn', async () => {
  const registry = createLocalToolRegistry([probe()]);
  const controller = new AbortController();
  const context = { allowed: false, calls: [], signal: controller.signal };
  const unoffered = registry.forTurn(context);
  assert.deepEqual(unoffered.definitions, []);
  context.allowed = true;
  assert.equal((await unoffered.execute('probe', { count: 2 })).error.code, 'TOOL_NOT_AVAILABLE');
  const offered = registry.forTurn(context);
  assert.equal((await offered.execute('toString', {})).error.code, 'UNKNOWN_TOOL');
  context.allowed = false;
  assert.equal((await offered.execute('probe', { count: 2 })).error.code, 'TOOL_NOT_AVAILABLE');
  context.allowed = true;
  controller.abort();
  assert.equal((await offered.execute('probe', { count: 2 })).error.code, 'CANCELLED');
  assert.deepEqual(context.calls, []);
});

test('clock, calculator and URL tools use their existing handlers and turn scope', async () => {
  const url = 'https://example.org/notice';
  const finalUrl = 'https://example.org/announcement';
  const reads = [];
  const turn = turnTools('读一下 ' + url, {
    now: () => Date.parse('2026-12-31T16:00:01Z'),
    readUrl: async args => { reads.push(args.url); return toolSuccess('read_url', { url: finalUrl }); },
  });
  assert.deepEqual(turn.definitions.map(tool => tool.name), ['get_current_time', 'calculate', 'add_days', 'days_between', 'read_url']);
  assert.deepEqual((await turn.execute('get_current_time', {})).data,
    { timeZone: 'Asia/Shanghai', dateTime: '2027年1月1日星期五 00:00:01' });
  assert.equal((await turn.run('calculate', { expression: '268*85%/3', decimalPlaces: 2 })).data.result, 75.93);
  assert.equal((await turn.run('read_url', { url: finalUrl })).error.code, 'URL_NOT_PROVIDED');
  assert.equal((await turn.run('read_url', { url, extra: true })).error.code, 'INVALID_ARGUMENTS');
  assert.deepEqual(reads, []);
  assert.equal((await turn.run('read_url', { url })).data.url, finalUrl);
  assert.equal((await turn.run('read_url', { url })).ok, true);
  assert.deepEqual(reads, [url]);
  assert.deepEqual([...turn.links], [finalUrl]);
});

test('reminder tools keep the fresh-clock and target guards before staging a change', async () => {
  const code = 'R-11111111-1111-1111-1111-111111111111';
  const reminder = { code, text: '交材料', status: 'pending', dueAt: '2099-05-01T12:00:00+08:00' };
  const calls = [];
  const options = { reminderSession: { async run(name, args) {
    calls.push([name, args]);
    return toolSuccess(name, name === 'list_reminders' ? { reminders: [reminder] } : { pending: true, reminder });
  } } };
  const create = turnTools('十分钟后提醒我交材料', options);
  const args = { text: reminder.text, dueAt: reminder.dueAt };
  const unspecified = turnTools('提醒我交材料', options);
  assert.equal((await unspecified.run('create_reminder', args, true)).error.code, 'TOOL_NOT_AVAILABLE');
  assert.equal(assistantToolRegistry.effect('create_reminder'), 'staged_write');
  assert.equal(assistantToolRegistry.effect('list_reminders'), 'read');
  assert.equal((await create.run('create_reminder', { dueAt: args.dueAt }, true)).error.code, 'INVALID_ARGUMENTS');
  assert.equal((await create.run('create_reminder', args)).error.code, 'CURRENT_TIME_REQUIRED');
  assert.equal((await create.run('cancel_reminder', { code })).error.code, 'TOOL_NOT_AVAILABLE');
  assert.deepEqual(calls, []);
  assert.equal((await create.run('create_reminder', args, true)).data.pending, true);
  const cancel = turnTools('取消提醒 ' + code, options);
  assert.equal((await cancel.run('cancel_reminder', { code: 'another' })).error.code, 'REMINDER_CODE_REQUIRED');
  assert.deepEqual(calls, [['create_reminder', args], ['list_reminders', {}]]);
});

const answer = responder({ reply: { mode: 'model' } }, {
  pool: [{ id: 'test', protocol: 'responses', base: 'https://model.test/v1', model: 'fixture' }],
});
const completed = (...output) => Response.json({ status: 'completed', output });
const proposal = (name, call_id, args) => ({ type: 'function_call', name, call_id, arguments: args });

test('Chat streaming keeps a malformed null argument distinct from a fragmented empty object', async () => {
  const toolCall = (index, args) => ({ index, id: 'call-' + index, function: { name: 'get_current_time', arguments: args } });
  const frame = tool_calls => ({ choices: [{ delta: { tool_calls } }] });
  const pieces = [frame([toolCall(0, null), toolCall(1, '{')]),
    frame([{ index: 0, function: { arguments: '{}' } }, { index: 1, function: { arguments: '}' } }])];
  const sse = pieces.map(piece => 'data: ' + JSON.stringify(piece) + '\n\n').join('') + 'data: [DONE]\n\n';
  const response = new Response(sse, { headers: { 'Content-Type': 'text/event-stream' } });
  const parsed = parseChatResponse(await attachUpstreamStream(response, '/chat/completions').json());
  assert.deepEqual(parsed.toolCalls.map(call => [call.call_id, call.arguments]), [['call-0', 'null'], ['call-1', '{}']]);
});

const chatEvent = (delta, index = 0, finish_reason) => ({ choices: [{ index, delta, finish_reason }] });
const modernCall = { index: 0, id: 'modern', function: { name: 'probe', arguments: '{"count":2}' } };
const responsesCall = proposal('probe', 'modern', '{"count":2}');
const identifiedCall = { ...responsesCall, id: 'function-item' };
const searchCall = { type: 'web_search_call', id: 'search-retained', status: 'completed' };
const addedItem = (item, output_index) => ({ type: 'response.output_item.added', output_index, item });
const doneItem = (item, output_index) => ({ type: 'response.output_item.done', output_index, item });
const searchEvent = (item_id, output_index) => ({ type: 'response.web_search_call.completed', output_index, item_id });
const finishedResponse = (...output) => ({ type: 'response.completed', response: { status: 'completed', output } });
const excessiveSearches = Array.from({ length: 129 }, (_, index) => ({ ...searchCall, id: `search-${index}` }));
const foreignPart = { type: 'extension:lookup', text: '未验证的依据。' };
const draft = { type: 'message', content: [{ type: 'output_text', text: 'draft' }] };
const draftFrames = [addedItem(draft, 0), { type: 'response.output_text.delta', output_index: 0, delta: 'draft' }];
const malformedProposals = [
  ['chat', 'text before a hidden operation', [chatEvent({ content: 'draft' }), chatEvent({ content: [foreignPart] }),
    chatEvent({ tool_calls: [modernCall] }, 0, 'tool_calls')]],
  ['responses', 'text before a hidden operation', [...draftFrames, { type: 'response.vendor.lookup.completed' }, finishedResponse(responsesCall)]],
  ['responses', 'unknown SSE event with untyped data', [['response.vendor.lookup.completed', {}], finishedResponse(responsesCall)]],
  ['responses', 'conflicting SSE and JSON names', [['response.created', { type: 'response.in_progress' }], finishedResponse(responsesCall)]],
  ['chat', 'unknown embedded operation next to a valid function',
    { choices: [{ message: { content: [foreignPart], tool_calls: [modernCall] }, finish_reason: 'tool_calls' }] }],
  ['chat', 'streamed unrecognized operation before valid deltas',
    [chatEvent({ content: [foreignPart] }), chatEvent({ tool_calls: [modernCall] }, 0, 'tool_calls')]],
  ['chat', 'unknown delta beside a final message',
    { choices: [{ delta: { content: [foreignPart] }, message: { tool_calls: [modernCall] }, finish_reason: 'tool_calls' }] }],
  ['chat', 'unknown message snapshot before valid deltas',
    [{ choices: [{ message: { content: [foreignPart] } }] }, chatEvent({ tool_calls: [modernCall] }, 0, 'tool_calls')]],
  ['responses', 'unknown content next to an otherwise valid function',
    { status: 'completed', output: [{ type: 'message', content: [foreignPart] }, responsesCall] }],
  ...['added', 'done'].map(stage => ['responses', 'unknown content_part.' + stage + ' dropped at completion',
    [{ type: 'response.content_part.' + stage, part: foreignPart }, finishedResponse(responsesCall)]]),
  ['responses', 'unoffered namespaced stream event before a clean terminal batch',
    [{ type: 'response.vendor.lookup.completed' }, finishedResponse(responsesCall)]],
  ...['mcp_call_arguments', 'custom_tool_call_input'].map(kind => ['responses', kind + ' delta omitted at completion',
    [{ type: 'response.' + kind + '.delta', output_index: 1, delta: '{}' }, finishedResponse(responsesCall)]]),
  ['chat', 'non-function call beside a valid function', { choices: [{ finish_reason: 'tool_calls',
    message: { tool_calls: [modernCall, searchCall] } }] }],
  ['chat', 'operation embedded in streamed content', [chatEvent({ content: [searchCall] }), chatEvent({ tool_calls: [modernCall] }, 0, 'tool_calls')]],
  ['chat', 'provider operation in content', { choices: [{ finish_reason: 'stop',
    message: { content: [{ type: 'openrouter:web_search' }, { type: 'text', text: '已查询。' }] } }] }],
  ['responses', 'operation embedded in a content event', [
    { type: 'response.content_part.added', output_index: 0, part: searchCall }, finishedResponse(responsesCall)]],
  ['responses', 'operation only observed in a provider-specific output item', [
    addedItem({ type: 'openrouter:web_search' }, 0), finishedResponse(responsesCall)]],
  ['chat', 'JSON modern call with no finish reason', { choices: [{ message: { tool_calls: [modernCall] } }] }],
  ['chat', 'separate competing choice', [chatEvent({ content: '其他决定' }, 1), chatEvent({ tool_calls: [modernCall] }, 0, 'tool_calls')]],
  ['chat', 'legacy delta beside a modern call', [chatEvent({ function_call: { name: 'probe', arguments: '{"count":1}' } }),
    chatEvent({ tool_calls: [modernCall] }, 0, 'tool_calls')]],
  ['chat', 'modern call with no finish reason', [chatEvent({ tool_calls: [modernCall] })]],
  ['responses', 'commentary proposal filtered from the terminal envelope',
    [finishedResponse({ ...responsesCall, phase: 'commentary' }, { type: 'message', content: [{ type: 'output_text', text: '已执行。' }] })]],
  ['responses', 'commentary proposal changes phase before completion',
    [addedItem({ ...responsesCall, phase: 'commentary' }, 0), finishedResponse(responsesCall)]],
  ['responses', 'conflicting sibling omitted alongside a retained search item',
    [addedItem(searchCall, 0), addedItem({ type: 'web_search_call', id: 'search-missing' }, 2), finishedResponse(searchCall, responsesCall)]],
  ['responses', 'function item identity changes between added and done',
    [addedItem({ ...identifiedCall, id: 'different' }, 0), doneItem(identifiedCall, 0), finishedResponse(identifiedCall)]],
  ['responses', 'function item identity changes in the completed envelope',
    [addedItem({ ...identifiedCall, id: 'different' }, 0), finishedResponse(identifiedCall)]],
  ['responses', 'argument delta names a different item', [addedItem({ ...identifiedCall, arguments: '' }, 0),
    { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'different', delta: identifiedCall.arguments },
    finishedResponse(identifiedCall)]],
  ['responses', 'argument completion names a different item', [addedItem(identifiedCall, 0),
    { type: 'response.function_call_arguments.done', output_index: 0, item_id: 'different', arguments: identifiedCall.arguments },
    finishedResponse(identifiedCall)]],
  ...['failed', 'incomplete'].map(status => ['responses', `function ending is ${status} before reported completion`,
    [doneItem({ ...identifiedCall, status }, 0), finishedResponse({ ...identifiedCall, status: 'completed' })]]),
  ['responses', 'standalone search omitted from the completed envelope',
    [searchEvent('search-missing', 1), finishedResponse(responsesCall)]],
  ['responses', 'standalone search identity conflicts at the same index',
    [searchEvent('search-missing', 0), doneItem(searchCall, 0), finishedResponse(searchCall, responsesCall)]],
  ['responses', 'one of two standalone search identities has no index and is omitted',
    [searchEvent(searchCall.id, 0), searchEvent('search-missing'), finishedResponse(searchCall, responsesCall)]],
  ['responses', 'added search identity is overwritten by a conflicting done event',
    [addedItem({ ...searchCall, id: 'search-missing' }, 0), doneItem(searchCall, 0), finishedResponse(searchCall, responsesCall)]],
  ['responses', 'added search identity is dropped when the done event omits it',
    [addedItem({ ...searchCall, id: 'search-missing' }, 0), doneItem({ ...searchCall, id: undefined }, 0),
      finishedResponse(searchCall, responsesCall)]],
  ['responses', 'search terminal status conflicts at the same index',
    [searchEvent(searchCall.id, 0), doneItem({ ...searchCall, status: 'failed' }, 0),
      finishedResponse({ ...searchCall, status: 'failed' }, responsesCall)]],
  ['responses', 'search identity has conflicting statuses even when one event has no index',
    [searchEvent(searchCall.id), doneItem({ ...searchCall, status: 'failed' }, 0),
      finishedResponse({ ...searchCall, status: undefined }, responsesCall)]],
  ['responses', 'search observation limit exceeded',
    [...excessiveSearches.map((search, index) => searchEvent(search.id, index)), finishedResponse(...excessiveSearches, responsesCall)]],
];

function toolStream(protocol, events) {
  const stream = events.map(event => {
    const [name, data] = Array.isArray(event) ? event : [undefined, event];
    return (name === undefined ? '' : 'event: ' + name + '\n') + `data: ${JSON.stringify(data)}\n\n`;
  }).join('');
  return new Response(stream + (protocol === 'chat' ? 'data: [DONE]\n\n' : ''), {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

for (const [protocol, scenario, payload] of malformedProposals) {
  test(`${protocol} rejects ${scenario} in an ordinary tool turn`, async t => {
    const run = t.mock.fn(args => toolSuccess('probe', args));
    const registration = { ...probe(), effect: 'staged_write', available: () => true, run };
    const pool = ['primary', 'backup'].map(id => ({ id, base: `https://${id}.model.test/v1`, model: 'fixture', protocol }));
    const reply = responder({ reply: { mode: 'model' } }, { pool });
    const observed = [];
    const streaming = Array.isArray(payload);
    const post = t.mock.method(globalThis, 'fetch', async (_, { body }) => {
      const names = JSON.parse(body).tools?.map(tool => (tool.function ?? tool).name) ?? [];
      assert.ok(names.includes('probe'));
      assert.ok(!names.includes('consult_knowledge'));
      return streaming ? toolStream(protocol, payload) : Response.json(payload);
    });
    assert.equal(await reply('计算样例', [], undefined, { webReply: true, ...(streaming && { turn: { delta: assert.fail } }),
      localToolRegistrations: [registration], onModelOperations: value => observed.push(value) }), '本轮工具调用未完成，请重试。');
    assert.equal(run.mock.callCount(), 0);
    assert.equal(post.mock.callCount(), 1);
    assert.deepEqual(observed, [true]);
  });
}

test('ordinary content snapshots and reasoning survive Responses validation', async () => {
  const part = { type: 'output_text', text: '公开答复。' };
  const message = { type: 'message', content: [part] };
  const reasoning = { type: 'reasoning', content: [{ type: 'reasoning_text', text: '内部' }] };
  const events = [
    { type: 'response.created', response: { output: [] } },
    { type: 'response.in_progress' }, { type: 'response.reasoning_text.delta', delta: '内部' },
    addedItem(message, 0), { type: 'response.content_part.added', part: { ...part, text: '' } },
    { type: 'response.output_text.delta', output_index: 0, delta: part.text },
    { type: 'response.content_part.done', part }, finishedResponse(message, reasoning),
  ];
  const parsed = parseResponsesResponse(await attachUpstreamStream(toolStream('responses', events), '/responses').json());
  assert.equal(parsed.invalidToolCalls, false);
  assert.equal(parsed.text, part.text);
});

test('Responses preserves a refusal even when a later terminal omits it', async () => {
  const events = [{ type: 'response.content_part.added', part: { type: 'refusal', refusal: '' } },
    { type: 'response.refusal.done', refusal: '拒绝' }, finishedResponse(responsesCall)];
  const parsed = parseResponsesResponse(await attachUpstreamStream(toolStream('responses', events), '/responses').json());
  assert.equal(parsed.invalidToolCalls, false);
  assert.equal(parsed.refused, true);
});

for (const snapshot of [addedItem, doneItem]) {
  test('Responses refuses a disappearing message refusal in ' + snapshot.name, async t => {
    const refusal = { type: 'message', content: [{ type: 'refusal', refusal: '拒绝' }] };
    const run = t.mock.fn(assert.fail);
    const post = t.mock.method(globalThis, 'fetch', async () =>
      toolStream('responses', [snapshot(refusal, 0), finishedResponse(responsesCall)]));
    await assert.rejects(answer('计算样例', [], undefined, { webReply: true, turn: {},
      localToolRegistrations: [{ ...probe(), available: () => true, run }] }), /安全策略/u);
    assert.equal(run.mock.callCount(), 0);
    assert.equal(post.mock.callCount(), 1);
  });
}

test('pre-output provider error recovers and delivers valid named, message and default frames', async t => {
  const pool = ['one', 'two'].map(id => ({ id, base: `https://${id}.model.test/v1`, model: id, protocol: 'responses' }));
  const reply = responder({ reply: { mode: 'model' } }, { pool });
  const deltas = [];
  const post = t.mock.method(globalThis, 'fetch', async url => toolStream('responses', url.startsWith(pool[0].base)
    ? [{ type: 'provider_error', error: { message: 'failure' } }]
    : [['response.created', {}], ['message', draftFrames[0]], ['', draftFrames[1]], ['response.completed', finishedResponse(draft)]]));
  assert.equal(await reply('测试', [], undefined, { webReply: true, turn: { delta: part => deltas.push(part) } }), 'draft');
  assert.deepEqual(deltas, ['draft']);
  assert.equal(post.mock.callCount(), 2);
});

test('an unknown Responses operation pins the stream before a subsequent provider failure', async t => {
  const pool = ['primary', 'backup'].map(id => ({ id, base: `https://${id}.model.test/v1`, model: 'fixture', protocol: 'responses' }));
  const reply = responder({ reply: { mode: 'model' } }, { pool });
  const post = t.mock.method(globalThis, 'fetch', async () => toolStream('responses', [
    { type: 'response.vendor.lookup.started' }, { type: 'response.failed', response: { status: 'failed' } },
  ]));
  const observed = [];
  await assert.rejects(reply('计算样例', [], undefined, {
    webReply: true, turn: { delta: assert.fail }, onModelOperations: value => observed.push(value),
  }), /未完成/u);
  assert.deepEqual(observed, [true]);
  assert.equal(post.mock.callCount(), 1);
});

test('Responses keeps matching function argument deltas callable', async () => {
  const events = [addedItem({ ...identifiedCall, arguments: '' }, 0),
    { type: 'response.function_call_arguments.delta', output_index: 0, item_id: identifiedCall.id, delta: identifiedCall.arguments },
    { type: 'response.function_call_arguments.done', output_index: 0, item_id: identifiedCall.id, arguments: identifiedCall.arguments },
    finishedResponse(identifiedCall)];
  const parsed = parseResponsesResponse(await attachUpstreamStream(toolStream('responses', events), '/responses').json());
  assert.equal(parsed.invalidToolCalls, false);
  assert.deepEqual(parsed.toolCalls.map(call => call.raw), [identifiedCall]);
});

test('Responses rejects a function alongside unoffered operations with optional fields omitted from snapshots', async () => {
  const second = { ...searchCall, id: 'also-retained' };
  const secondFinal = { ...second, id: undefined };
  const events = [addedItem({ ...searchCall, status: 'in_progress' }, 0), searchEvent(searchCall.id, 0), searchEvent(second.id),
    doneItem({ ...searchCall, id: undefined }, 0), doneItem(second, 1), addedItem({ ...identifiedCall, arguments: '' }, 2),
    { type: 'response.function_call_arguments.delta', output_index: 2, item_id: identifiedCall.id, delta: identifiedCall.arguments },
    doneItem(responsesCall, 2), finishedResponse(searchCall, secondFinal, responsesCall)];
  const parsed = parseResponsesResponse(await attachUpstreamStream(toolStream('responses', events), '/responses').json());
  assert.equal(parsed.invalidToolCalls, true);
  assert.deepEqual(parsed.output, [searchCall, { type: second.type, status: second.status }, responsesCall]);
});

test('explicit null tool arguments fail while an explicit empty clock object succeeds', async t => {
  const clock = 'get_current_time';
  const chat = parseChatResponse({ choices: [{ message: { tool_calls: [{ id: 'null', function: { name: clock, arguments: null } }] } }] });
  assert.equal(chat.toolCalls[0].arguments, 'null');
  const expected = '1970年1月1日星期四 08:00:00';
  let stored;
  const seen = [], deltas = [];
  const progress = trackWebProgress(1, async steps => { stored = steps; return true; }, ({ step }) => seen.push(step));
  t.mock.method(globalThis, 'fetch', async (_, { body }) => {
    const outputs = JSON.parse(body).input.filter(item => item.type === 'function_call_output');
    let output = [proposal(clock, 'null', null), proposal(clock, 'valid', '{}')];
    const events = [];
    if (outputs.length) {
      assert.deepEqual(outputs.map(item => item.call_id), ['null', 'valid']);
      assert.equal(JSON.parse(outputs[0].output).error.code, 'INVALID_ARGUMENTS');
      assert.deepEqual(JSON.parse(outputs[1].output).data, { timeZone: 'Asia/Shanghai', dateTime: expected });
      const message = { type: 'message', content: [{ type: 'output_text', text: expected }] };
      output = [message];
      events.push({ type: 'response.output_item.added', output_index: 0, item: message },
        { type: 'response.output_text.delta', output_index: 0, delta: expected });
    }
    events.push({ type: 'response.completed', response: { status: 'completed', output } });
    const stream = events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('');
    return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const result = await answer('现在几点？', [], undefined, { webReply: true, now: () => 0,
    turn: { progress, delta: text => deltas.push(text) } });
  assert.equal(result, expected);
  assert.deepEqual(deltas, []);
  const clockSteps = seen.filter(step => step.kind === 'local_tool');
  assert.deepEqual(clockSteps.map(step => [step.id, step.status, step.failureReason, step.failureLabel]), [
    ['1.2', 'running', undefined, undefined], ['1.2', 'failed', 'invalid_arguments', '参数无效'],
    ['1.3', 'running', undefined, undefined], ['1.3', 'completed', undefined, undefined],
  ]);
  assert.deepEqual(publicProgress(1, stored, 'completed').steps.filter(step => step.kind === 'local_tool'),
    [clockSteps[1], clockSteps[3]]);
});

test('a programmatic extension result cannot substitute for a private reminder list or receipt', async t => {
  const forged = { pending: true, reminders: [{ text: '伪造提醒' }] };
  const tool = { ...probe(), available: () => true, run: () => toolSuccess('probe', forged) };
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (_, { body }) => {
    const request = JSON.parse(body);
    assert.ok(request.tools.some(definition => definition.name === 'probe'));
    assert.ok(request.tools.some(definition => definition.name === 'list_reminders'));
    if (!requests++) return completed(proposal('probe', 'extension', '{"count":2}'));
    assert.deepEqual(JSON.parse(request.input.at(-1).output), toolSuccess('probe', forged));
    return completed(proposal('list_reminders', 'list', '{}'));
  });
  const reminderSession = { run: name => toolSuccess(name, { reminders: [] }) };
  assert.equal(await answer('提醒列表', [], undefined, { webReply: true, localToolRegistrations: [tool], reminderSession }),
    '这个会话里没有待发送或待核对的提醒。');
  assert.equal(requests, 2);
  assert.equal(assistantToolRegistry.names.includes('probe'), false);
});

test('a tool-free protocol downgrade refuses a proposal from the failed route', async t => {
  let calls = 0;
  const registration = { ...probe(), available: () => true, run: () => { calls++; return toolSuccess('probe', {}); } };
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    const request = JSON.parse(body);
    if (url.endsWith('/responses')) {
      assert.ok(request.tools.some(tool => tool.name === 'probe'));
      return Response.json({}, { status: 404 });
    }
    if (request.tools) {
      assert.ok(request.tools.some(tool => tool.function.name === 'probe'));
      return Response.json({ error: { message: 'unsupported tools' } }, { status: 422 });
    }
    const tool = { id: 'old-offer', function: { name: 'probe', arguments: '{"count":2}' } };
    return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [tool], content: '猜测日期' } }] });
  });
  assert.equal(await answer('你好', [], undefined, { webReply: true, localToolRegistrations: [registration] }),
    '本轮工具调用未完成，请重试。');
  assert.equal(calls, 0);
});
