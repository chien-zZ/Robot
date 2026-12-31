import { deliveryPacket, verdictText } from './review-packets.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { calculateToolName } from '../calculator.mjs';
import { createCooldownStore } from '../model-pool.mjs';
import { responder } from '../reply.mjs';
import { taskPlanName } from '../task-plan.mjs';
import { pilotObservers, score } from '../eval/f3-pilot.mjs';
import { guardedFetch, providerConfig } from '../eval/f3-guard.mjs';
import { durableReview, packet, reply } from './knowledge-handoff-fixture.mjs';

const question = '请调用计算工具计算 37*24，并告诉我结果。';
const privateText = 'private-provider-text';
const target = { base: 'https://api.nbility.ai/v1', model: 'gpt-6.1-sol', protocol: 'chat' };

function scripted(t, protocol, post, { recoveryTurn, reasoningEffort } = {}) {
  const config = providerConfig(`LLM_BASE_URL=${target.base}\nLLM_MODEL=${target.model}\nLLM_API_KEY=synthetic-key`, protocol);
  const row = { posts: [], wireBlocks: [], planning: true };
  t.mock.method(globalThis, 'fetch', guardedFetch({
    config, recoveryTurn, current: () => row,
    campaign: { remaining: () => 3 - row.posts.length, reserve: () => row.posts.length + 1 },
    localFetch: () => assert.fail('Unexpected loopback request'),
    post(url, options) {
      assert.equal(url, config.base + (protocol === 'chat' ? '/chat/completions' : '/responses'));
      return post(JSON.parse(options.body), row.posts.length, options.signal);
    },
  }));
  const run = responder({ reply }, { pool: [{ ...config, reasoningEffort }] });
  return { row, answer: (text, history, rules, options) => run(text, history, rules, {
    ...options, ...pilotObservers(row),
  }) };
}

for (const protocol of ['chat', 'responses']) {
  test(protocol + ' tool stream measures the first delta before releasing validated text in order', async t => {
    const advance = clock(t);
    const deltas = [];
    const started = Promise.withResolvers();
    const { row, answer } = scripted(t, protocol, () => {
      const chat = protocol === 'chat';
      const message = { type: 'message', content: [{ type: 'output_text', text: '甲乙' }] };
      const stream = new ReadableStream({ start(controller) {
        const send = item => controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(item) + '\n\n'));
        if (!chat) send({ type: 'response.output_item.added', output_index: 0, item: { type: 'message' } });
        for (const delta of ['甲', '乙']) send(chat ? { choices: [{ delta: { content: delta } }] }
          : { type: 'response.output_text.delta', output_index: 0, delta });
        started.resolve();
        setTimeout(() => {
          send(chat ? { choices: [{ delta: {}, finish_reason: 'stop' }] }
            : { type: 'response.completed', response: { status: 'completed', output: [message] } });
          controller.close();
        }, 100);
      } });
      return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
    });
    const result = answer(question, [], undefined, { webReply: true, turn: { delta: part => deltas.push(part) } });
    await started.promise;
    await advance();
    assert.deepEqual(deltas, []);
    await advance(100);
    assert.equal(await result, '甲乙');
    assert.deepEqual(deltas, ['甲', '乙']);
    assert.deepEqual(row.posts.map(post => [post.firstOutputMs, post.ms, post.unsupportedOperation]), [[0, 100, false]]);
  });

  test(protocol + ' pilot records unsupported operations even when the stream fails', async t => {
    const { row, answer } = scripted(t, protocol, () => {
      const hidden = protocol === 'chat' ? { choices: [{ delta: { content: [{ type: 'vendor:lookup', text: privateText }] } }] }
        : { type: 'response.vendor.lookup.completed', delta: privateText };
      const frames = [hidden, { type: 'provider_error', error: { message: 'failure' } }];
      return new Response(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join(''),
        { headers: { 'Content-Type': 'text/event-stream' } });
    });
    await assert.rejects(answer(question, [], undefined, { webReply: true, turn: {} }), /failure/u);
    assert.deepEqual(row.posts.map(post => [post.status, post.unsupportedOperation]), [['provider_error', true]]);
    assert.doesNotMatch(JSON.stringify(row), /private-provider-text|synthetic-key|vendor.lookup/u);
  });

  test(protocol + ' pilot distinguishes ordinary, hidden and unoffered operations without retaining bodies', async t => {
    const { row, answer } = scripted(t, protocol, async (_, index) => {
      if (index === 1) return packet(protocol, '普通答复。');
      const call = { name: index === 2 ? calculateToolName : 'unoffered', id: 'op', args: '{"expression":"37*24"}' };
      const terminal = packet(protocol, '', [call]);
      if (index === 3) return terminal;
      const part = { type: 'vendor:lookup', text: privateText };
      const hidden = protocol === 'chat' ? { choices: [{ delta: { content: [part] } }] } : { type: 'response.content_part.added', part };
      return new Response('data: ' + JSON.stringify(hidden) + '\n\n' + await terminal.text(), { headers: terminal.headers });
    });
    const ask = () => answer(question, [], undefined, { webReply: true, turn: {} });
    assert.equal(await ask(), '普通答复。');
    assert.equal(await ask(), '本轮工具调用未完成，请重试。');
    assert.equal(await ask(), '本轮工具调用未完成，请重试。');
    assert.deepEqual(row.posts.map(post => post.unsupportedOperation), [false, true, true]);
    assert.doesNotMatch(JSON.stringify(row), /private-provider-text|synthetic-key|普通答复|37\*24/u);
  });
}

test('pilot records a rejected stream operation without retaining its arguments or response body', async t => {
  const { row, answer } = scripted(t, 'responses', () => {
    const frames = [
      { type: 'response.mcp_call_arguments.delta', output_index: 1, delta: privateText },
      { type: 'response.completed', response: { status: 'completed', output: [
        { type: 'message', content: [{ type: 'output_text', text: privateText }] },
      ] } },
    ];
    return new Response(frames.map(item => 'data: ' + JSON.stringify(item) + '\n\n').join(''), {
      headers: { 'Content-Type': 'text/event-stream' },
    });
  });
  assert.equal(await answer(question, [], undefined, { webReply: true, turn: {} }), '本轮工具调用未完成，请重试。');
  assert.deepEqual(row.posts.map(post => post.unsupportedOperation), [true]);
  assert.doesNotMatch(JSON.stringify(row), /private-provider-text|synthetic-key/u);
  const successful = { ...row, status: 'completed', savedOnce: true, audit: ['ALLOW'], firstProgressMs: 1, approvedBodyMs: 2,
    failures: [], executions: [], requests: [], planStages: [], finalAnswer: '欢迎' };
  const rate = posts => score({ ...successful, posts }, { id: 'welcome' });
  assert.equal(rate(row.posts), 'unsupported_operation');
  assert.equal(rate([{ status: 'received' }]), 'evidence_incomplete');
  assert.equal(rate([]), 'evidence_incomplete');
  assert.equal(rate([{ status: 'received', unsupportedOperation: false }]), 'goal_met');
});

test('Chat retries a recognized tool rejection once and records only allowed rejection metadata', async t => {
  const { row, answer } = scripted(t, 'chat', (body, index) => {
    if (index === 1) {
      assert.ok(body.tools.some(tool => tool.function.name === taskPlanName));
      return Response.json({ error: { code: 'unsupported_parameter', param: 'tools', message: privateText } }, { status: 400 });
    }
    assert.equal(body.tools, undefined);
    assert.equal(body.messages.some(message => message.role === 'tool'), false);
    return packet('chat', '当前无法核对算式。');
  });
  const result = await answer(question, [], undefined, { webReply: true, turn: {}, onTaskPlan: assert.fail });
  assert.equal(result, '当前无法核对算式。');
  assert.deepEqual(row.posts[0].chatFields, ['model', 'messages', 'tools', 'stream']);
  assert.deepEqual(row.posts[0].chatRejection, { code: 'unsupported_parameter', param: 'tools' });
  assert.deepEqual(row.posts.map(post => post.http), [400, 200]);
  assert.deepEqual(row.posts[1].offers, []);
  assert.equal(row.posts[1].unsupportedOperation, false);
  assert.deepEqual(row.wireBlocks, []);
  assert.doesNotMatch(JSON.stringify(row), /private-provider-text|synthetic-key|37\*24/u);
});

for (const param of ['reasoning_effort', privateText]) {
  test(`Chat records ${param === privateText ? 'an opaque rejection' : 'an explicit reasoning rejection'} without retrying`, async t => {
    const { row, answer } = scripted(t, 'chat', body => {
      assert.equal(body.reasoning_effort, 'low');
      return Response.json({ error: { code: privateText, param, message: privateText } }, { status: 400 });
    }, { reasoningEffort: 'low' });
    await assert.rejects(answer(question, [], undefined, { webReply: true, turn: {}, onTaskPlan: assert.fail }), /HTTP 400/u);
    assert.equal(row.posts.length, 1);
    assert.deepEqual(row.posts[0].chatRejection, { code: null, param: param === privateText ? null : param });
    assert.equal(row.posts[0].reasoningStatus, param === privateText ? 'unconfirmed' : 'unsupported');
    assert.deepEqual(row.wireBlocks, []);
    assert.doesNotMatch(JSON.stringify(row), /private-provider-text/u);
  });
}

test('Chat keeps a non-JSON 400 opaque and does not retry it', async t => {
  const { row, answer } = scripted(t, 'chat', () => new Response(privateText, { status: 400 }));
  await assert.rejects(answer(question, [], undefined, { webReply: true, turn: {} }), /HTTP 400/u);
  assert.deepEqual(row.posts.map(post => post.http), [400]);
  assert.equal(row.posts[0].chatRejection, undefined);
  assert.doesNotMatch(JSON.stringify(row), /private-provider-text/u);
});

test('Chat omission changes only the diagnosed field and applies to the exact target', async t => {
  const posts = [];
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    const data = JSON.parse(body);
    posts.push({ url, data });
    if (url === target.base + '/chat/completions' && data.model === target.model && data.reasoning_effort === 'none') {
      return Response.json({ error: { type: 'invalid_request_error' } }, { status: 400 });
    }
    return packet('chat', '已核对。');
  });
  async function run(overrides) {
    const candidate = { ...target, ...overrides };
    const answer = responder({ reply }, { pool: [candidate] });
    assert.equal(await answer('请核对。', [], '只核对合成输入。', { turn: {} }), '已核对。');
    const post = posts.at(-1);
    assert.equal(post.url, candidate.base + '/chat/completions');
    return post.data;
  }
  const compatible = await run({ reasoningEffort: 'none' });
  assert.equal(Object.hasOwn(compatible, 'reasoning_effort'), false);
  assert.deepEqual(await run({ base: target.base.replace('/v1', '/v2') }), { ...compatible, reasoning_effort: 'none' });
  assert.deepEqual(await run({ base: 'https://another.model.test/v1' }), { ...compatible, reasoning_effort: 'none' });
  assert.deepEqual(await run({ model: 'another-model' }), { ...compatible, model: 'another-model', reasoning_effort: 'none' });
  assert.deepEqual(await run({ reasoningEffort: 'high' }), { ...compatible, reasoning_effort: 'high' });
  assert.deepEqual(await run({ reasoningEffort: 'provider_default' }), compatible);
  assert.equal(posts.length, 6);
});

test('a configured Responses candidate applies each wire rule to its actual POST including Chat fallback', async t => {
  const posts = [], execution = [];
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    posts.push({ url, data: JSON.parse(body) });
    if (url === target.base + '/responses') return new Response(null, { status: 404 });
    return packet('chat', '已核对。');
  });
  const answer = responder({ reply }, { pool: [{ ...target, protocol: 'responses' }] });
  assert.equal(await answer('请核对。', [], undefined, { webReply: true, turn: {}, onModelExecution: e => execution.push(e) }), '已核对。');
  assert.deepEqual(posts.map(({ url }) => url), [target.base + '/responses', target.base + '/chat/completions']);
  assert.deepEqual(posts[0].data.reasoning, { effort: 'none' });
  assert.equal(Object.hasOwn(posts[0].data, 'reasoning_effort'), false);
  assert.equal(Object.hasOwn(posts[1].data, 'reasoning'), false);
  assert.equal(Object.hasOwn(posts[1].data, 'reasoning_effort'), false);
  assert.deepEqual(execution.map(({ requestedEffort, sentEffort, http }) => [requestedEffort, sentEffort, http]),
    [['none', 'none', 404], ['none', null, 200]]);
});

function clock(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  t.mock.method(performance, 'now', () => Date.now());
  t.mock.method(AbortSignal, 'timeout', ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('Budget expired', 'TimeoutError')), ms);
    return controller.signal;
  });
  return async (ms = 0) => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
}

function delayResponse(signal, ms, response) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve(response);
    }, ms);
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener('abort', abort, { once: true });
  });
}

for (const { overrides, at } of [
  { overrides: {}, at: 60_000 },
  { overrides: { ttftTimeoutMs: 12_000 }, at: 12_000 },
  { overrides: { base: 'https://another.model.test/v1' }, at: 15_000 },
  { overrides: { model: 'another-model' }, at: 15_000 },
]) test(`initial stream without output fails over at ${at}ms ${JSON.stringify(overrides)}`, async t => {
  const advance = clock(t);
  const primary = { ...target, ...overrides };
  const backup = { ...primary, base: 'https://backup.model.test/v1' };
  const posts = [], execution = [];
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    posts.push(url);
    if (url === primary.base + '/chat/completions') return delayResponse(signal, at + 1, packet('chat', '超时。'));
    return packet('chat', '备用结果。');
  });
  const answer = responder({ reply }, { pool: [primary, backup] });
  const run = answer('请核对。', [], undefined, { turn: {}, cooldown: createCooldownStore(), onModelExecution: e => execution.push(e) });
  await advance();
  assert.deepEqual(posts, [primary.base + '/chat/completions']);
  await advance(at - 1);
  assert.deepEqual(posts, [primary.base + '/chat/completions']);
  assert.deepEqual(execution, []);
  await advance(1);
  assert.equal(await run, '备用结果。');
  assert.deepEqual(posts, [primary.base + '/chat/completions', backup.base + '/chat/completions']);
  assert.deepEqual(execution.map(({ status, http }) => [status, http]), [['timeout', null], ['received', 200]]);
});

for (const { label, at, stream, total, cancelled } of [
  { label: 'non-stream audit', at: 45_000, stream: false },
  { label: 'remaining turn time', at: 24_000, stream: true, total: 24_000 },
  { label: 'caller cancellation', at: 21_000, stream: true, cancelled: true },
]) test(`${label} ends the target request independently of its 60s stream default`, async t => {
  const advance = clock(t);
  const caller = new AbortController();
  const requests = [], execution = [];
  t.mock.method(globalThis, 'fetch', async (url, { body, signal }) => {
    requests.push(url);
    assert.equal(JSON.parse(body).stream, stream ? true : undefined);
    return delayResponse(signal, at + 1, packet('chat', 'ALLOW', [], { stream }));
  });
  const pool = stream ? [target, { ...target, base: 'https://backup.model.test/v1' }] : [target];
  const answer = responder({ reply }, { pool }, total);
  const run = answer('请核对。', [], undefined, { turn: stream ? {} : undefined, purpose: stream ? 'answer' : 'audit',
    signal: caller.signal, cooldown: createCooldownStore(), onModelExecution: e => execution.push(e) });
  const failure = assert.rejects(run, { name: cancelled ? 'AbortError' : 'TimeoutError' });
  await advance();
  assert.deepEqual(requests, [target.base + '/chat/completions']);
  await advance(at - 1);
  assert.deepEqual(execution, []);
  if (cancelled) caller.abort();
  await advance(1);
  await failure;
  assert.deepEqual(requests, [target.base + '/chat/completions']);
  assert.deepEqual(execution.map(({ status, http }) => [status, http]), [[cancelled ? 'cancelled' : 'timeout', null]]);
});

test('visible output keeps the 20s idle bound and prevents candidate replay', async t => {
  const advance = clock(t);
  const posts = [], deltas = [], execution = [];
  t.mock.method(globalThis, 'fetch', async url => {
    posts.push(url);
    const body = new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"可见内容"}}]}\n\n'));
    } });
    return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const backup = { ...target, base: 'https://backup.model.test/v1' };
  const answer = responder({ reply }, { pool: [target, backup] });
  const run = answer('请核对。', [], undefined, { turn: { delta: part => deltas.push(part) },
    cooldown: createCooldownStore(), onModelExecution: e => execution.push(e) });
  const failure = assert.rejects(run, { name: 'TimeoutError', message: 'Stream timeout' });
  await advance();
  assert.deepEqual(deltas, ['可见内容']);
  await advance(19_999);
  assert.deepEqual(execution, []);
  await advance(1);
  await failure;
  assert.deepEqual(posts, [target.base + '/chat/completions']);
  assert.deepEqual(execution.map(({ status, http }) => [status, http]), [['timeout', 200]]);
});

async function delayStream(response, ms) {
  const bytes = new Uint8Array(await response.arrayBuffer());
  let timer;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(': keepalive\n\n'));
      timer = setTimeout(() => {
        controller.enqueue(bytes);
        controller.close();
      }, ms);
    },
    cancel() { clearTimeout(timer); },
  });
  return new Response(body, { headers: response.headers });
}

const delayedCases = [['chat', false], ['responses', false], ['chat', true]];
for (const [protocol, expires] of delayedCases) test(`${protocol} pinned follow-up ${expires ? 'times out' : 'passes audit'}`, async t => {
  const advance = clock(t);
  const draft = '计算结果是 888。';
  const chat = protocol === 'chat';
  const { row, answer } = scripted(t, protocol, async (body, index, signal) => {
    assert.equal(body.stream, index < 3 ? true : undefined);
    assert.equal(Object.hasOwn(body, 'reasoning_effort'), false);
    assert.deepEqual(body.reasoning, chat ? undefined : { effort: 'none' });
    if (index === 1) {
      const names = body.tools.map(tool => (tool.function ?? tool).name);
      assert.ok(names.includes(calculateToolName));
      assert.ok(names.includes(taskPlanName));
      const calls = [{ id: 'synthetic-calc', name: calculateToolName, args: '{"expression":"37*24"}' }];
      return delayResponse(signal, 58_642, packet(protocol, '', calls));
    }
    if (index === 2) {
      const feedback = chat ? body.messages.filter(message => message.role === 'tool')
        : body.input.filter(item => item.type === 'function_call_output');
      assert.equal(feedback.length, 1);
      assert.equal(feedback[0].tool_call_id ?? feedback[0].call_id, 'synthetic-calc');
      assert.deepEqual(JSON.parse(feedback[0].output ?? feedback[0].content).data, { expression: '37*24', result: 888, rounded: false });
      return delayStream(packet(protocol, draft), expires ? 60_001 : 58_642);
    }
    const material = JSON.parse((body.messages ?? body.input).at(-1).content);
    assert.equal(material.draft, draft);
    assert.equal(material.receipts.length, 1);
    assert.deepEqual(material.receipts[0].result, { expression: '37*24', result: 888, rounded: false });
    const review = packet(protocol, deliveryPacket(material), [], { stream: false });
    // Even an upstream report of 'none' cannot confirm application of an omitted Chat setting.
    const response = chat ? Response.json({ ...await review.json(), reasoning_effort: 'none' }) : review;
    return delayResponse(signal, 17_208, response);
  });
  const job = durableReview(t, answer, { viewer: null });
  const run = job.ask(question);
  const outcome = expires ? assert.rejects(run, { name: 'TimeoutError' }) : run;
  await advance();
  assert.equal(row.posts.length, 1);
  await advance(58_642);
  assert.equal(row.posts.length, 2);
  if (expires) {
    await advance(60_000);
    await outcome;
    assert.deepEqual(row.posts.map(({ status }) => status), ['received', 'timeout']);
    assert.equal(job.events.some(([kind]) => kind === 'send'), false);
    assert.deepEqual(job.saved, []);
    assert.deepEqual(row.wireBlocks, []);
    return;
  }
  await advance(58_642);
  assert.equal(row.posts.length, 3);
  assert.equal(job.saved.length, 0);
  await advance(17_208);
  await outcome;
  assert.deepEqual(job.events.filter(([kind]) => kind === 'send'), [['send', draft]]);
  assert.equal(job.saved.length, 1);
  assert.ok(job.saved[0].includes(draft));
  assert.deepEqual(row.posts.map(({ status, http, requestedEffort, sentEffort }) => [status, http, requestedEffort, sentEffort]),
    Array.from({ length: 3 }, () => ['received', 200, 'none', chat ? null : 'none']));
  if (chat) {
    assert.deepEqual(row.posts.map(post => post.reasoningStatus), ['unconfirmed', 'unconfirmed', 'unconfirmed']);
    assert.equal(row.posts[2].reportedEffort, 'none');
  }
  assert.deepEqual(row.wireBlocks, []);
});

for (const scenario of ['before the deadline', 'turn timeout', 'unattributed timeout']) {
  test(`recovery audit replay ${scenario} records only observed timing and gates delivery`, async t => {
    const controller = new AbortController();
    const draft = '读数为 29，核对通过。';
    const { row, answer } = scripted(t, 'responses', (body, index, signal) => {
      if (index === 1) return packet('responses', draft);
      assert.equal(JSON.parse(body.input.at(-1).content).draft, draft);
      if (scenario === 'before the deadline') return packet('responses', verdictText(), [], { stream: false });
      const timeout = new DOMException('Synthetic timeout', 'TimeoutError');
      if (scenario === 'turn timeout') {
        controller.abort(timeout);
        assert.equal(signal.reason, timeout);
      }
      throw timeout;
    }, { recoveryTurn: () => job.modelTurn });
    const job = durableReview(t, answer, { signal: controller.signal, policy: { timeoutMs: 25_000 }, viewer: null });
    const run = job.ask('请继续核对合成读数。');
    if (scenario === 'turn timeout') await assert.rejects(run, { name: 'TimeoutError' });
    else if (scenario === 'unattributed timeout') await assert.rejects(run, /审核服务暂时不可用/u);
    else await run;
    assert.ok(row.posts[1].recoveryTiming.turnRemainingMs > 0 && row.posts[1].recoveryTiming.turnRemainingMs <= 25_000);
    const expected = { 'turn timeout': 'turn_signal', 'unattributed timeout': 'unattributed' };
    assert.equal(row.posts[1].recoveryTiming.timeoutSource, expected[scenario]);
    assert.equal(job.events.some(([kind, text]) => kind === 'send' && text === draft), scenario === 'before the deadline');
    assert.equal(job.saved.some(entry => entry.includes(draft)), scenario === 'before the deadline');
  });
}
