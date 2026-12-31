import { deliveryPacket, verdictText } from './review-packets.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { installTracing, openTraceStore, traced } from '../agent-trace.mjs';
import { mcpRuntime } from '../mcp-runtime.mjs';
import { McpError } from '../mcp-transport.mjs';
import { adminFixture, provision } from './mcp-admin-fixture.mjs';
import { modelPacket, rpcFixture, rpcReply } from './mcp-fixture.mjs';
import { httpsMcpFixture, replyMcp } from './mcp-https-fixture.mjs';
import { assertDurableWebAccess } from '../web-intent-context.mjs';
import { webThreads } from '../web-threads.mjs';
import { finishedTrace, holdTraceWrite } from './web-lifecycle-fixture.mjs';

const endpoint = 'https://mcp.example.org/fixture';
const descriptor = (name, parameters) => ({
  name, description: 'Synthetic read', annotations: { readOnlyHint: true, idempotentHint: true },
  inputSchema: { type: 'object', properties: Object.fromEntries(parameters.map(field => [field, { type: 'string' }])),
    required: parameters, additionalProperties: false },
});
const catalog = [descriptor('geo', ['city']), descriptor('forecast', ['coordinates']), descriptor('interpret', ['code'])];
const weatherCatalog = [descriptor('geocode_location', ['city']), descriptor('get_weather_forecast', ['coordinates']), catalog[2]];
const hangzhou = '30.29,120.16';
const expected = '杭州天气代码 3 表示阴天。';

test('MCP rechecks the durable attempt before warm transport and reuse without billing a denied send', async t => {
  const calls = [];
  const transport = rpcFixture((_, options, { method }) => {
    if (method === 'tools/list') return rpcReply(options, { tools: catalog });
    if (method !== 'tools/call') return rpcReply(options);
    calls.push(method);
    return rpcReply(options, { structuredContent: { value: 'ok' } });
  });
  const f = await adminFixture(t, transport);
  await provision(f.call, { name: 'Fixture', endpoint }, ['geo']);
  const input = { requestId: randomUUID(), question: '查杭州的位置。' };
  const { request } = await webThreads(f.pool).requests.admit(f.userId, input);
  const scope = { accountId: f.userId, credentialVersion: 0, threadId: request.threadId, requestId: request.id, attempt: request.attempt };
  const guard = db => assertDurableWebAccess(f.pool, scope, db, 'running');
  const turn = await f.store.mcp.turn(f.actor, request.id, AbortSignal.timeout(6000), undefined, guard);
  t.after(turn.close);
  const [offer] = turn.offers;
  assert.equal((await offer.execute({ city: 'Hangzhou' })).ok, true);
  assert.equal((await offer.execute({ city: 'Hangzhou' })).ok, true);
  const send = transport.send;
  transport.send = async (url, options) => {
    if (options.method === 'tools/call') {
      await f.pool.query('UPDATE web_requests SET attempt=attempt+1 WHERE id=$1 AND account_id=$2', [request.id, f.userId]);
    }
    return send(url, options);
  };
  assert.equal((await offer.execute({ city: 'Shanghai' })).error.code, 'MCP_REVOKED');
  assert.equal((await offer.execute({ city: 'Hangzhou' })).error.code, 'MCP_REVOKED');
  assert.deepEqual(calls, ['tools/call']);
  const { rows } = await f.pool.query("SELECT dispatched,outcome FROM mcp_calls WHERE kind='tool' ORDER BY id");
  assert.deepEqual(rows, [{ dispatched: true, outcome: 'ok' }, { dispatched: false, outcome: 'revoked' }]);
});

function toolOutputs(body) {
  const history = body.input ?? body.messages;
  return history.filter(item => item.type === 'function_call_output' || item.role === 'tool')
    .map(item => JSON.parse(item.output ?? item.content));
}

async function modelFixture(t, protocol, generate) {
  const errors = [];
  const model = createServer(async (req, res) => {
    try {
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
      const packet = await generate(body, req.url);
      if (packet instanceof Response) return res.writeHead(packet.status).end(await packet.text());
      res.setHeader('Content-Type', body.stream ? 'text/event-stream' : 'application/json');
      res.end(body.stream ? modelEvents(protocol, packet) : JSON.stringify(packet));
    } catch (error) {
      errors.push(error);
      res.writeHead(500).end('{}');
    }
  }).listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => { model.closeAllConnections(); model.close(); });
  return { errors, settings: {
    id: 'weather-fixture', base: 'http://127.0.0.1:' + model.address().port, model: 'synthetic', protocol,
  } };
}

function modelEvents(protocol, packet) {
  const sse = frame => 'data: ' + JSON.stringify(frame) + '\n\n';
  if (protocol === 'chat') {
    const [{ message, finish_reason }] = packet.choices;
    const delta = { ...message, tool_calls: message.tool_calls?.map((call, index) => ({ ...call, index })) };
    return sse({ choices: [{ delta }] }) + sse({ choices: [{ delta: {}, finish_reason }] }) + 'data: [DONE]\n\n';
  }
  const [item] = packet.output;
  const text = item.type === 'message' ? sse({ type: 'response.output_item.added', output_index: 0, item }) +
    sse({ type: 'response.output_text.delta', output_index: 0, delta: item.content[0].text }) : '';
  return text + sse({ type: 'response.completed', response: packet });
}

const mcpGates = ['continuation', 'summary', 'audit', 'publication', 'withdrawal', 'cancelled'];
const mcpControls = ['chat', 'responses'].flatMap(protocol => mcpGates.map(stage => [protocol, stage]));

async function assertUndeliveredMcp(f, path, requestId, { protocol, stage, posts, toolCalls }) {
  const cancelled = stage === 'cancelled';
  const { request } = await (await f.request(path + '/resume', { cookie: f.user })).json();
  assert.deepEqual([request.status, request.answer], [cancelled ? 'cancelled' : 'failed', null]);
  assert.equal((await f.pool.query('SELECT 1 FROM conversation_turns WHERE web_request_id=$1', [requestId])).rowCount, 0);
  const { execution } = await finishedTrace(f.pool, requestId);
  const { rows } = await f.pool.query("SELECT attempt,dispatched,outcome FROM mcp_calls WHERE kind='tool'");
  assert.deepEqual(rows, [{ attempt: 1, dispatched: true, outcome: cancelled ? 'cancelled' : 'ok' }]);
  assert.deepEqual(toolCalls.map(({ name, arguments: args }) => [name, args]), [['geo', { city: 'Hangzhou' }]]);
  assert.deepEqual(execution.attempts.map(item => [item.purpose, item.protocol]), posts.map(purpose => [purpose, protocol]));
  assert.deepEqual(execution.mcp.totals.charged, { total: toolCalls.length, measured: 1 });
  if (stage === 'audit fallback') assert.equal(execution.attempts.at(-1).http, 404);
}

for (const [protocol, stage] of [...mcpControls, ['responses', 'audit fallback']]) {
  test(`${protocol} withholds MCP evidence at ${stage}`, { timeout: 20000 }, async t => {
    const withdrawal = stage === 'withdrawal';
    let observed = false, revoked = false;
    const toolEntered = Promise.withResolvers(), posts = [], toolCalls = [];
    const { settings, errors } = await modelFixture(t, protocol, async (body, path) => {
      assert.equal(path, protocol === 'chat' ? '/chat/completions' : '/responses');
      const audit = JSON.stringify(body).includes('独立审核');
      const received = posts.push(audit ? 'audit' : 'answer');
      if (received === 1) {
        const tool = (body.tools ?? []).map(item => item.function ?? item).find(item => item.description.startsWith('geo:'));
        return modelPacket(protocol, { call: { id: 'location', name: tool.name, args: { city: 'Hangzhou' } } });
      }
      if (audit && stage === 'audit fallback') {
        await revoke();
        return Response.json({}, { status: 404 });
      }
      if (audit && withdrawal) return modelPacket(protocol, { text: verdictText('ALLOW', ['S1']) });
      if (audit && stage === 'publication') {
        return modelPacket(protocol, { text: deliveryPacket(JSON.parse((body.input ?? body.messages).at(-1).content)) });
      }
      return modelPacket(protocol, { text: expected });
    });
    const f = await adminFixture(t, rpcFixture(async (_, options, { method, params }) => {
      if (method === 'tools/list') return rpcReply(options, { tools: catalog });
      if (method === 'tools/call') {
        toolCalls.push(params);
        toolEntered.resolve();
        if (stage === 'cancelled') await delay(15000, undefined, { signal: options.signal });
      }
      const data = withdrawal ? { url: 'https://example.org/forecast', text: expected } : { code: '3' };
      return rpcReply(options, method === 'tools/call' ? { structuredContent: data } : undefined);
    }), settings);
    const server = await provision(f.call, { name: 'Fixture', endpoint }, ['geo']);
    const held = withdrawal || stage === 'publication'
      ? await holdTraceWrite(t, f.pool, (stage, status) => stage === 'audit' && status === 'ALLOW') : undefined;
    if (!held) t.after(await installTracing(() => openTraceStore(f.pool)));
    if (stage === 'summary') {
      const { revision, mode, text } = await f.store.model();
      await f.store.configure({ revision, mode, text, agentPolicy: { toolBatches: 1 } }, true);
    }
    const revoke = async () => {
      if (withdrawal) await f.call('/' + server.id + '/tools/save', { revision: server.revision, selections: [] });
      else await f.pool.query("UPDATE mcp_tools SET state='held',execution_revision=execution_revision+1 WHERE server_id=$1", [server.id]);
      revoked = true;
    };
    const answer = f.store.answer.bind(f.store);
    f.store.answer = (settings, question, history, rules, options) => answer(settings, question, history, rules, { ...options,
      onMcpResult(item) { observed ||= item.result.ok; options.onMcpResult?.(item); },
      async assertAccess() {
        await options.assertAccess();
        const duringAudit = options.purpose === 'audit';
        if (!held && stage !== 'audit fallback' && observed && !revoked && duringAudit === (stage === 'audit')) await revoke();
      },
    });
    const requestId = randomUUID();
    const path = '/api/chat/requests/' + requestId;
    const response = await f.request('/api/chat', { method: 'POST', cookie: f.user, headers: { Accept: 'application/x-ndjson' },
      body: { lifecycle: 'durable', requestId, mode: 'model', question: '查杭州的位置。' } });
    assert.equal(response.status, 200);
    if (stage === 'cancelled') {
      await toolEntered.promise;
      const stop = await f.request(path + '/stop', { method: 'POST', cookie: f.user });
      assert.equal(stop.status, 200);
      assert.equal((await stop.json()).request.status, 'cancelled');
    }
    if (held) {
      try {
        await held.entered;
        const { request } = await (await f.request(path, { cookie: f.user })).json();
        assert.deepEqual([request.status, request.answer], ['running', null]);
        await revoke();
      } finally { held.release(); }
    }
    const frames = (await response.text()).trim().split('\n').map(line => JSON.parse(line));
    assert.equal(frames.at(-1).type, 'error');
    assert.ok(!frames.some(({ type }) => ['delta', 'done'].includes(type)));
    assert.equal(revoked, stage !== 'cancelled');
    assert.deepEqual(posts, ['answer', ...(held || stage.startsWith('audit') ? ['answer'] : []),
      ...(held || stage === 'audit fallback' ? ['audit'] : [])]);
    assert.deepEqual(errors, []);
    await assertUndeliveredMcp(f, path, requestId, { protocol, stage, posts, toolCalls });
  });
}

function weatherAnswer(protocol, body, counts, cutoff) {
  const output = toolOutputs(body);
  if (JSON.stringify(body).includes('独立审核')) {
    assert.equal(body.tools, undefined);
    const material = JSON.parse((body.messages ?? body.input).at(-1).content);
    assert.equal(material.draft, expected);
    assert.deepEqual(material.receipts.map(({ result }) => result.value ?? result), [
      'MCP_TIMEOUT', 'MCP_NO_DATA', { code: '3' }, { meaning: '阴天' },
    ]);
    counts.audited++;
    return modelPacket(protocol, { text: deliveryPacket(material) });
  }
  if (output.length === 4) {
    assert.equal(Boolean(body.tools), !cutoff);
    assert.deepEqual(output.map(result => result.error?.code ?? result.data.value), [
      'MCP_TIMEOUT', 'MCP_NO_DATA', { code: '3' }, { meaning: '阴天' },
    ]);
    const messages = body.input ?? body.messages;
    const callIds = messages.flatMap(item => item.type === 'function_call' ? [item.call_id] : (item.tool_calls ?? []).map(call => call.id));
    const resultIds = messages.flatMap(item => item.type === 'function_call_output' ? [item.call_id] :
      item.role === 'tool' ? [item.tool_call_id] : []);
    assert.deepEqual(resultIds, callIds);
    assert.match(JSON.stringify(body), /仍无法核实的所问事项说明一次/u);
    counts.answered++;
    return modelPacket(protocol, { text: expected });
  }
  const steps = [
    ['geocode_location', { city: 'Hangzhou' }], ['geocode_location', { city: 'Shanghai' }],
    ['get_weather_forecast', { coordinates: hangzhou }], ['interpret', { code: output[2]?.data?.value.code }],
  ];
  const [remote, args] = steps[output.length];
  const tool = body.tools.map(item => item.function ?? item).find(item => item.description.startsWith(remote + ':'));
  return modelPacket(protocol, { call: { id: 'weather-' + output.length, name: tool.name, args } });
}

for (const [protocol, cutoff] of [['chat', false], ['responses', false], ['chat', true], ['responses', true]]) {
  test(`Web recovers from timeout and empty lookup via ${protocol} with budget cutoff=${cutoff}`, async t => {
    const counts = { audited: 0, answered: 0 }, sent = [];
    const { errors, settings } = await modelFixture(t, protocol, body => weatherAnswer(protocol, body, counts, cutoff));
    const transport = rpcFixture((_, options, { method, params }) => {
      if (method === 'tools/list') return rpcReply(options, { tools: weatherCatalog });
      if (method !== 'tools/call') return rpcReply(options);
      sent.push(params);
      if (params.name === 'geocode_location' && params.arguments.city === 'Hangzhou') throw new McpError('timeout');
      const data = params.name === 'geocode_location' ? { results: [] }
        : params.name === 'get_weather_forecast' ? { code: '3' } : { meaning: '阴天' };
      return rpcReply(options, { structuredContent: data });
    });
    const f = await adminFixture(t, transport, settings);
    t.after(await installTracing(() => openTraceStore(f.pool)));
    const { revision, mode, text } = await f.store.model();
    await f.store.configure({ revision, mode, text, agentPolicy: { toolBatches: cutoff ? 4 : 8 } }, true);
    await provision(f.call, { name: 'Fixture', endpoint }, weatherCatalog.map(tool => tool.name));
    const requestId = randomUUID();
    const response = await f.request('/api/chat', { method: 'POST', cookie: f.user,
      headers: { Accept: 'application/x-ndjson; progress=1' },
      body: { lifecycle: 'durable', requestId, mode: 'model', question: '查询杭州天气，并解释天气代码。' } });
    assert.equal(response.status, 200, await response.clone().text());
    const frames = (await response.text()).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(errors, []);
    assert.deepEqual(frames.at(-1), { type: 'done', answer: expected });
    assert.deepEqual(frames.filter(frame => frame.type === 'delta'), []);
    assert.deepEqual(counts, { audited: 1, answered: 1 });
    assert.deepEqual(sent.map(({ name, arguments: args }) => [name, args]), [
      ['geocode_location', { city: 'Hangzhou' }], ['geocode_location', { city: 'Shanghai' }],
      ['get_weather_forecast', { coordinates: hangzhou }], ['interpret', { code: '3' }],
    ]);
    const { rows } = await f.pool.query("SELECT attempt,dispatched,outcome FROM mcp_calls WHERE kind='tool' ORDER BY id");
    assert.deepEqual(rows, ['timeout', 'no_data', 'ok', 'ok'].map(outcome => ({ attempt: 1, dispatched: true, outcome })));
    const { execution: { mcp } } = await finishedTrace(f.pool, requestId);
    assert.deepEqual(mcp.attempts.map(({ status, attempt, businessRequests, charged, settlement }) =>
      [status, attempt, businessRequests, charged, settlement]),
    ['timeout', 'no_data', 'completed', 'completed'].map(status => [status, 1, 1, 1, 'settled']));
    for (const metric of ['charged', 'businessRequests']) assert.deepEqual(mcp.totals[metric], { total: sent.length, measured: sent.length });
    assert.equal(mcp.unknownCharges, 0);
    await assertWeatherProgress(f, requestId, frames);
  });
}

async function assertWeatherProgress(f, requestId, frames) {
  const read = async path => {
    const response = await f.request(path, { cookie: f.user });
    assert.equal(response.status, 200);
    return response.json();
  };
  const { request } = await read('/api/chat/requests/' + requestId);
  const { requests: [saved] } = await read('/api/chat/history?lifecycle=durable&threadId=' + frames[0].threadId);
  assert.equal(request.answer, expected);
  assert.equal(saved.answer, expected);
  assert.deepEqual(request.progress, saved.progress);
  const failed = frames.filter(frame => frame.step?.status === 'failed').map(frame => frame.step);
  assert.deepEqual(failed.map(step => [step.displayHint, step.failureReason, step.failureLabel]), [
    ['location', 'timeout', '查询超时'], ['location', 'no_data', '未找到可用数据'],
  ]);
  assert.deepEqual(failed, saved.progress.steps.filter(step => step.status === 'failed'));
  assert.doesNotMatch(JSON.stringify(saved.progress), /weather-[0-9]|MCP_|Hangzhou|Shanghai|coordinates|93\.184/u);
}

for (const [protocol, remote] of [['responses', 'folio'], ['chat', 'prism']]) {
  test(protocol + ' Web cites only the approved external record selected by an independent review', async t => {
    const source = 'https://public.example.org/notice';
    const fact = '展厅周一闭馆。';
    const invoked = [];
    const { errors, settings } = await modelFixture(t, protocol, body => {
      const messages = body.input ?? body.messages;
      if (!body.tools) {
        const material = JSON.parse(messages.at(-1).content);
        assert.equal(material.evidence[0].text, fact);
        assert.equal(material.receipts[0].status, 'success');
        return modelPacket(protocol, { text: verdictText('ALLOW', ['S1']) });
      }
      assert.ok(body.tools.every(tool => tool.type === 'function'));
      assert.doesNotMatch(body.instructions ?? messages[0].content, /无法访问网络/u);
      const [result] = toolOutputs(body);
      if (!result) {
        const tools = body.tools.map(item => item.function ?? item);
        assert.ok(!tools.some(tool => tool.description?.startsWith('unapproved:')));
        const tool = tools.find(item => item.description?.includes('查阅公开公告'));
        return modelPacket(protocol, { call: { id: 'one', name: tool.name, args: { topic: '展厅' } } });
      }
      assert.equal(result.data.source, 'untrusted_external_data');
      return modelPacket(protocol, { text: fact });
    });
    const service = { ...descriptor(remote, ['topic']), description: '查阅公开公告' };
    const f = await adminFixture(t, rpcFixture((_, options, { method, params }) => {
      if (method === 'tools/list') return rpcReply(options, { tools: [service, descriptor('unapproved', [])] });
      if (method !== 'tools/call') return rpcReply(options);
      invoked.push([params.name, params.arguments]);
      return rpcReply(options, protocol === 'chat' ? { content: [{ type: 'text', text: 'URL: ' + source + '\nText: ' + fact }] }
        : { structuredContent: { results: [{ url: source, snippet: fact }, { url: 'https://unused.example.org/', text: '其他通知' }] } });
    }), settings);
    await provision(f.call, { name: 'Fixture', endpoint }, [remote]);
    const response = await f.post('/api/chat', { question: '请查公开公告，展厅周一开放吗？', mode: 'model' }, f.user);
    assert.deepEqual(errors, []);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal((await response.json()).answer, fact + '\n\n搜索来源\n[1] ' + source);
    assert.deepEqual(invoked, [[remote, { topic: '展厅' }]]);
  });
}

test('Web reviews a partial answer after a failed external tool is paused', async t => {
  const partial = '天气代码 3 表示阴天。地点无法核实。';
  let reviewed = false;
  const { errors, settings } = await modelFixture(t, 'chat', body => {
    const output = toolOutputs(body);
    const tools = body.tools?.map(tool => tool.function);
    const find = remote => tools.find(tool => tool.description.startsWith(remote + ':'))?.name;
    if (!tools && !output.length) {
      const material = JSON.parse(body.messages.at(-1).content);
      assert.deepEqual(material.receipts.map(({ result }) => result.value ?? result),
        ['MCP_TOOL_ERROR', { meaning: '阴天' }]);
      reviewed = true;
      return modelPacket('chat', { text: deliveryPacket(material) });
    }
    if (!output.length) return modelPacket('chat', { call: { id: 'failed', name: find('geo'), args: { city: 'Hangzhou' } } });
    if (output.length === 1) {
      assert.equal(find('geo'), undefined);
      return modelPacket('chat', { call: { id: 'independent', name: find('interpret'), args: { code: '3' } } });
    }
    assert.equal(tools, undefined);
    return modelPacket('chat', { text: partial });
  });
  const f = await adminFixture(t, rpcFixture((_, options, { method, params }) => {
    if (method === 'tools/list') return rpcReply(options, { tools: catalog });
    if (method !== 'tools/call') return rpcReply(options);
    return rpcReply(options, params.name === 'geo' ? { isError: true } : { structuredContent: { meaning: '阴天' } });
  }), settings);
  const { revision, mode, text } = await f.store.model();
  await f.store.configure({ revision, mode, text, agentPolicy: { toolBatches: 2 } }, true);
  await provision(f.call, { name: 'Fixture', endpoint, limits: { consecutiveFailures: 1 } }, ['geo', 'interpret']);
  const response = await f.post('/api/chat', { question: '查杭州的位置，并说明天气代码 3。', mode: 'model' }, f.user);
  assert.deepEqual(errors, []);
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal((await response.json()).answer, partial);
  assert.ok(reviewed);
});

test('workers share per-tool reservations and cannot bill cached, concurrent duplicate, or revoked work', async t => {
  const calls = [];
  const transport = rpcFixture((_, options, { method, params }) => {
    if (method === 'tools/list') return rpcReply(options, { tools: catalog });
    if (method !== 'tools/call') return rpcReply(options);
    calls.push(params.name);
    return rpcReply(options, { structuredContent: { value: 'ok' } });
  });
  const f = await adminFixture(t, transport);
  const server = await provision(f.call, { name: 'Fixture', endpoint, limits: { callsPerTurn: 1 } }, ['geo', 'interpret']);
  const second = mcpRuntime(f.pool, f.store.key, transport);
  t.after(() => second.health.stop());
  const request = randomUUID();
  const open = runtime => runtime.turn(f.actor, request, AbortSignal.timeout(5000));
  const [left, right] = await Promise.all([open(f.store.mcp), open(second)]);
  const find = (turn, name) => turn.offers.find(item => item.definition.description.startsWith(name + ':'));
  const a = find(left, 'geo'), b = find(right, 'geo');
  const results = await Promise.all([a.execute({ city: 'Hangzhou' }), b.execute({ city: 'Hangzhou' })]);
  assert.equal(results.filter(result => result.ok).length, 1);
  assert.equal(results.find(result => !result.ok).error.code, 'MCP_DUPLICATE');
  const winner = results[0].ok ? a : b, loser = results[0].ok ? b : a;
  assert.equal((await winner.execute({ city: 'Hangzhou' })).ok, true);
  assert.equal((await loser.execute({ city: 'Shanghai' })).error.code, 'MCP_TOOL_PAUSED');
  assert.equal((await find(right, 'interpret').execute({ code: '3' })).ok, true);
  await f.call('/' + server.id + '/status', { revision: server.revision, enabled: false });
  assert.equal((await winner.execute({ city: 'Hangzhou' })).error.code, 'MCP_UNAVAILABLE');
  assert.deepEqual(calls, ['geo', 'interpret']);
  const usage = await f.pool.query("SELECT count(*)::int AS used FROM mcp_calls WHERE kind='tool' AND dispatched");
  assert.equal(usage.rows[0].used, 2);
});

test('empty results reset operational failures and a paused tool leaves its sibling available', async t => {
  const calls = [];
  const transport = rpcFixture((_, options, { method, params }) => {
    if (method === 'tools/list') return rpcReply(options, { tools: catalog });
    if (method !== 'tools/call') return rpcReply(options);
    calls.push(params.arguments.city ?? params.arguments.code);
    if (params.name === 'interpret') return rpcReply(options, { structuredContent: { conclusion: '阴天' } });
    if (params.arguments.city === 'empty') return rpcReply(options, { structuredContent: { results: [] } });
    return rpcReply(options, undefined, { statusCode: 503 });
  });
  const f = await adminFixture(t, transport);
  const server = await provision(f.call, { name: 'Fixture', endpoint, limits: { consecutiveFailures: 2 } }, ['geo', 'interpret']);
  const request = randomUUID();
  const open = () => f.store.mcp.turn(f.actor, request, AbortSignal.timeout(5000));
  const turn = await open();
  const find = (turn, name) => turn.offers.find(item => item.definition.description.startsWith(name + ':'));
  const geo = find(turn, 'geo');
  for (const [city, outcome] of [
    ['failure-1', 'MCP_UPSTREAM'], ['empty', 'MCP_NO_DATA'], ['failure-2', 'MCP_UPSTREAM'],
    ['failure-3', 'MCP_UPSTREAM'], ['paused', 'TOOL_PAUSED'],
  ]) assert.equal((await geo.execute({ city })).error.code, outcome);
  const freshWorker = await open();
  assert.equal((await f.call('/' + server.id)).server.health.cooldownUntil, null);
  assert.equal((await find(freshWorker, 'geo').execute({ city: 'also-paused' })).error.code, 'MCP_TOOL_PAUSED');
  assert.equal((await find(freshWorker, 'interpret').execute({ code: '3' })).data.value.conclusion, '阴天');
  assert.deepEqual(calls, ['failure-1', 'empty', 'failure-2', 'failure-3', '3']);
});

test('Admin round-trips bounds and rejects stale policy and MCP override edits', async t => {
  const f = await adminFixture(t, rpcFixture((_, options, { method }) =>
    rpcReply(options, method === 'tools/list' ? { tools: catalog } : undefined)));
  const modelApi = () => f.request('/api/model', { cookie: f.admin }).then(response => response.json());
  const { revision, text, mode, agentPolicy, agentPolicyBounds } = await modelApi();
  assert.equal(agentPolicy.generationRequests, 10);
  assert.deepEqual(agentPolicyBounds.toolBatches, [1, 16]);
  const save = agentPolicy => f.post('/api/model/save', { revision, text, mode, agentPolicy }, f.admin);
  const invalid = await save({ generationRequests: 1 });
  assert.equal(invalid.status, 422);
  assert.equal((await invalid.json()).field, 'agentPolicy.generationRequests');
  const edits = await Promise.all([save({ toolBatches: 4 }), save({ toolBatches: 6 })]);
  assert.deepEqual(edits.map(result => result.status).sort(), [200, 409]);
  const saved = await edits.find(result => result.status === 200).json();
  assert.deepEqual((await modelApi()).agentPolicy, saved.agentPolicy);

  const server = await provision(f.call, { name: 'Fixture', endpoint }, ['geo']);
  const { defaults, limitBounds } = await f.call();
  assert.equal(defaults.callsPerTurn, null);
  assert.deepEqual(limitBounds.consecutiveFailures, [1, 12]);
  await f.call('/save', { ...server, limits: { consecutiveFailures: 13 } }, { status: 422 });
  const { server: edited } = await f.call('/save', { ...server, limits: { callsPerTurn: 7, consecutiveFailures: 2 } });
  await f.call('/save', { ...server, limits: { callsPerTurn: null } }, { status: 409 });
  const { server: reopened } = await f.call('/' + server.id);
  assert.deepEqual(reopened.limits, edited.limits);
});

for (const protocol of ['chat', 'responses']) {
  test(`durable ${protocol} Web reuses real HTTPS and closes it for approved and rejected replies`, async t => {
    const steps = [['geo', { city: 'Hangzhou' }], ['forecast', { coordinates: hangzhou }], ['interpret', { code: '3' }]];
    const values = [{ coordinates: hangzhou }, { code: '3' }, { meaning: '阴天' }];
    let reject = false, reviewed = 0;
    const { errors, settings } = await modelFixture(t, protocol, body => {
      if (JSON.stringify(body).includes('独立审核')) {
        const material = JSON.parse((body.messages ?? body.input).at(-1).content);
        assert.deepEqual(material.receipts.map(({ result }) => result), values);
        reviewed++;
        return modelPacket(protocol, { text: deliveryPacket(material, reject ? 'POLICY_VIOLATION' : 'ALLOW') });
      }
      const output = toolOutputs(body);
      if (output.length === 3) return modelPacket(protocol, { text: expected });
      const [remote, args] = steps[output.length];
      const { name } = body.tools.map(tool => tool.function ?? tool).find(tool => tool.description.startsWith(remote + ':'));
      return modelPacket(protocol, { call: { id: 'read-' + output.length, name, args } });
    });
    const wire = await httpsMcpFixture(t, (_, res, packet) => {
      if (packet.method === 'tools/list') return replyMcp(res, packet, { tools: catalog });
      const index = steps.findIndex(([name]) => name === packet.params?.name);
      const result = index === 1 ? { content: [{ type: 'text', text: JSON.stringify(values[index]) }] }
        : { structuredContent: values[index] };
      return replyMcp(res, packet, result, { sse: index === 1, sessionId: 'fixture-session-' + wire.posts.length });
    });
    const f = await adminFixture(t, wire.network, settings);
    const stopTracing = await installTracing(() => openTraceStore(f.pool));
    t.after(stopTracing);
    await provision(f.call, { name: 'Fixture', endpoint: wire.target.endpoint }, catalog.map(tool => tool.name));
    for (const [shouldReject, cookie] of [[false, f.user], [true, f.user], [false, f.admin]]) {
      reject = shouldReject;
      const offset = wire.posts.length;
      const requestId = randomUUID();
      const response = await f.request('/api/chat', { method: 'POST', cookie, headers: { Accept: 'application/x-ndjson' },
        body: { lifecycle: 'durable', requestId, mode: 'model', question: '查询杭州天气，并解释天气代码。' } });
      assert.equal(response.status, 200, await response.clone().text());
      const frames = (await response.text()).trim().split('\n').map(line => JSON.parse(line));
      if (shouldReject) assert.equal(frames.at(-1).type, 'error');
      else assert.deepEqual(frames.at(-1), { type: 'done', answer: expected });
      const batch = wire.posts.slice(offset);
      assert.deepEqual(batch.filter(post => post.method === 'tools/call').map(({ params }) => [params.name, params.arguments]), steps);
      assert.deepEqual(batch.map(post => post.method), ['initialize', 'notifications/initialized', ...steps.flatMap(() => ['tools/list', 'tools/call'])]);
      assert.deepEqual(batch.filter(post => post.id).map(post => post.id), [1, 2, 3, 4, 5, 6, 7]);
      assert.equal(batch[0].headers['mcp-session-id'], undefined);
      assert.ok(batch.slice(1).every(post => post.headers['mcp-session-id'] === 'fixture-session-' + (offset + 1)));
      assert.equal(new Set(batch.map(post => post.socket)).size, 1);
      assert.ok(!wire.posts.slice(0, offset).some(post => post.socket === batch[0].socket));
      for (const socket of wire.connections) if (socket.remotePort === batch[0].socket) await once(socket, 'close');
      const { id: traceId, execution, events } = await finishedTrace(f.pool, requestId);
      assert.deepEqual(execution.attempts.map(item => [item.purpose, item.protocol]),
        ['answer', 'answer', 'answer', 'answer', 'audit'].map(purpose => [purpose, protocol]));
      assert.deepEqual(execution.mcp.attempts.map(item => [item.requests, item.sessionReused]), [[4, false], [2, true], [2, true]]);
      assert.deepEqual(execution.mcp.totals.connections, { total: 1, measured: 3 });
      assert.deepEqual(execution.mcp.totals.socketReuses, { total: 7, measured: 3 });
      assert.deepEqual(execution.timing['mcp.attempt'], { ms: execution.mcp.totals.ms.total, measured: 3 });
      const { rows } = await f.pool.query(`SELECT detail::jsonb AS detail,body_status FROM event
        WHERE trace_id=$1 AND stage='mcp.attempt' ORDER BY seq`, [traceId]);
      assert.deepEqual(rows.map(({ detail: { mcp, requestAttempt }, body_status }) => [mcp.handshakeRequests, mcp.businessRequests,
        mcp.charged, mcp.queueStatus, mcp.settlement, requestAttempt, body_status]),
      [3, 1, 1].map(handshakes => [handshakes, 1, 1, 'acquired', 'settled', 1, 'not_captured']));
      assert.doesNotMatch(JSON.stringify(rows), /fixture-session|mcp\.example\.org|93\.184\.215\.14|Hangzhou|coordinates|阴天/u);
      assert.doesNotMatch(JSON.stringify(events), /fixture-session|mcp\.example\.org|93\.184\.215\.14/u);
    }
    assert.deepEqual(errors, []);
    assert.equal(reviewed, 3);
  });
}

test('warm HTTPS dispatch rechecks approvals and leaves the final quota slot for an authorized sibling', async t => {
  const wire = await httpsMcpFixture(t, (_, res, packet) => replyMcp(res, packet,
    packet.method === 'tools/list' ? { tools: catalog } : { structuredContent: { value: 'ok' } }));
  const lookup = { ...wire.network };
  const f = await adminFixture(t, lookup);
  const server = await provision(f.call, { name: 'Fixture', endpoint: wire.target.endpoint, limits: { dailyLimit: 2 } },
    catalog.map(tool => tool.name));
  const turn = await f.store.mcp.turn(f.actor, randomUUID(), AbortSignal.timeout(6000));
  t.after(turn.close);
  const offer = name => turn.offers.find(item => item.definition.description.startsWith(name + ':'));
  assert.equal((await offer('geo').execute({ city: 'Hangzhou' })).data.value.value, 'ok');
  const held = Promise.withResolvers(), resume = Promise.withResolvers();
  lookup.resolve = async (...args) => {
    held.resolve();
    await resume.promise;
    return wire.network.resolve(...args);
  };
  const pending = offer('interpret').execute({ code: '3' });
  try {
    await Promise.race([held.promise, pending.then(() => assert.fail('the reserved call did not reach the warm lane'))]);
    const path = '/' + server.id;
    const { revision, tools } = await f.call(path + '/tools');
    const selections = tools.filter(tool => tool.name !== 'interpret').map(({ name, fingerprint }) => ({ name, fingerprint }));
    await f.call(path + '/tools/save', { revision, selections });
  } finally {
    resume.resolve();
  }
  assert.equal((await pending).error.code, 'MCP_UNAVAILABLE');
  assert.equal((await offer('forecast').execute({ coordinates: hangzhou })).data.value.value, 'ok');
  t.after(await installTracing(() => openTraceStore(f.pool)));
  const exhausted = await traced('web', 'fixture', null, () => offer('geo').execute({ city: 'Shanghai' }));
  assert.equal(exhausted.error.code, 'MCP_QUOTA');
  const { rows: [denied] } = await f.pool.query("SELECT status,detail::jsonb AS detail FROM event WHERE stage='mcp.attempt'");
  const { requests, handshakeRequests, businessRequests, charged, queueStatus, settlement } = denied.detail.mcp;
  assert.deepEqual([denied.status, requests, handshakeRequests, businessRequests, charged, queueStatus, settlement],
    ['quota', 0, 0, 0, 0, 'not_entered', 'not_reserved']);
  turn.close();
  await turn.assertDelivery();
  assert.deepEqual(wire.posts.filter(post => post.method === 'tools/call').map(post => post.params.name), ['geo', 'forecast']);
  const { rows } = await f.pool.query("SELECT outcome,dispatched FROM mcp_calls WHERE kind='tool' ORDER BY id");
  assert.deepEqual(rows, [{ outcome: 'ok', dispatched: true }, { outcome: 'unavailable', dispatched: false },
    { outcome: 'ok', dispatched: true }]);
});

test('public read failures never issue evidence, but a business record can describe a failed job', async t => {
  let payload;
  const f = await adminFixture(t, rpcFixture((_, options, { method }) => {
    if (method === 'tools/list') return rpcReply(options, { tools: [descriptor('catalogue', [])] });
    return rpcReply(options, method === 'tools/call' ? { structuredContent: payload } : undefined);
  }));
  await provision(f.call, { name: 'Fixture', endpoint }, ['catalogue']);
  const read = async value => {
    payload = value;
    const turn = await f.store.mcp.turn(f.actor, randomUUID(), AbortSignal.timeout(5000));
    try { return await turn.offers[0].execute({}); }
    finally { turn.close(); }
  };
  for (const failure of [{ ok: false }, { success: false }, { status: 'failed' }]) {
    const result = await read({ ...failure, results: [{ url: 'https://example.org/', snippet: 'unsupported' }] });
    assert.equal(result.error.code, 'MCP_TOOL_ERROR');
    assert.equal(result.data, null);
  }
  const job = { job: 'alpha', status: 'failed', error: { code: 17 } };
  assert.deepEqual((await read(job)).data.value, job);
});
