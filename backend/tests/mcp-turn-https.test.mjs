import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { callMcp, createMcpTurn, McpError } from '../mcp-transport.mjs';
import { requestMcp } from '../mcp-http.mjs';
import { executionMetadata, traceExecution } from '../trace-execution.mjs';
import { rpcFixture, rpcReply } from './mcp-fixture.mjs';
import { httpsMcpFixture, replyMcp } from './mcp-https-fixture.mjs';

function turnFor(t, fixture) {
  const turn = createMcpTurn(AbortSignal.timeout(5000));
  t.after(turn.close);
  return { ...turn, read: (name, options = {}, settings = {}) =>
    turn.call({ ...fixture.target, ...settings }, name, {}, { ...fixture.network, ...options }) };
}

const metricsFor = () => ({ requests: 0, initializations: 0 });
const methods = ({ posts }) => posts.map(post => post.method);

async function sendWithSplitTail(url, options, finishTail) {
  const response = await requestMcp(url, options);
  // Release the ending only after the client receives the first TLS body chunk or the 202 headers.
  if (options.method !== 'notifications/initialized' && !response.readableLength) {
    await once(response, 'readable', { signal: options.signal });
  }
  assert.equal(response.complete, false);
  finishTail();
  return response;
}

for (const sessionId of ['fixture-session', null]) {
  test(`three competing HTTPS reads reuse one socket and handshake (stateful=${Boolean(sessionId)})`, async t => {
    const f = await httpsMcpFixture(t, (_, res, packet) => {
      replyMcp(res, packet, { value: packet.params?.name }, { sessionId, sse: packet.params?.name === 'forecast' });
    });
    const turn = turnFor(t, f);
    const metrics = Array.from({ length: 3 }, metricsFor);
    const results = await Promise.all(['place', 'forecast', 'interpret'].map((name, i) => turn.read(name, { metrics: metrics[i] })));
    assert.deepEqual(results.map(result => result.value), ['place', 'forecast', 'interpret']);
    assert.deepEqual(methods(f), ['initialize', 'notifications/initialized', 'tools/call', 'tools/call', 'tools/call']);
    assert.deepEqual(f.posts.filter(post => post.id !== undefined).map(post => post.id), [1, 2, 3, 4]);
    assert.equal(f.opened(), 1);
    assert.equal(new Set(f.posts.map(post => post.socket)).size, 1);
    assert.deepEqual(f.posts.slice(1).map(post => post.headers['mcp-session-id']), Array(4).fill(sessionId ?? undefined));
    assert.ok(f.posts.slice(1).every(post => post.headers['mcp-protocol-version'] === '2025-06-18'));
    assert.deepEqual(metrics.map(item => [item.requests, item.initializations, item.connections, item.socketReuses,
      item.sessionReused, item.stateful]), [[3, 1, 1, 2, false, Boolean(sessionId)], [1, 0, 0, 1, true, Boolean(sessionId)],
      [1, 0, 0, 1, true, Boolean(sessionId)]]);
    assert.ok(metrics[0].tlsMs >= 0 && metrics[0].tcpMs >= 0);
    assert.ok(metrics.every(item => item.dnsMs >= 0 && item.bodyMs >= 0 && item.callWaitMs >= 0));
    assert.equal(metrics[1].initializeMs, undefined);
    const events = metrics.map(mcp => ({
      stage: 'mcp.attempt', status: 'completed', detail: executionMetadata({ mcp }, 'mcp.attempt'),
    }));
    const { attempts, totals } = traceExecution(events, true).mcp;
    assert.deepEqual(attempts[1].skipped, ['initializeMs', 'initializedMs', 'tcpMs', 'tlsMs']);
    assert.deepEqual(totals.sessionReuses, { total: 2, measured: 3 });
    assert.deepEqual(totals.requests, { total: 5, measured: 3 });
    const closed = once([...f.connections][0], 'close');
    turn.close();
    await closed;
    assert.equal(f.connections.size, 0);
    await assert.rejects(turn.read('closed'), { code: 'cancelled' });
    assert.deepEqual(await turnFor(t, f).read('fresh'), { value: 'fresh' });
    assert.equal(f.opened(), 2);
    assert.equal(f.posts.at(-3).method, 'initialize');
    assert.equal(f.posts.at(-3).headers['mcp-session-id'], undefined);
  });
}

test('split chunked endings on initialize, 202 and all three tool replies preserve one TLS socket', async t => {
  let finishTail;
  const f = await httpsMcpFixture(t, (_, res, packet) => {
    finishTail = () => res.end();
    if (packet.method === 'notifications/initialized') {
      res.writeHead(202, { 'transfer-encoding': 'chunked' }).flushHeaders();
    } else {
      res.setHeader('transfer-encoding', 'chunked');
      replyMcp(res, packet, { value: packet.params?.name }, { sse: true, open: true });
    }
  });
  const turn = turnFor(t, f);
  const send = (url, options) => sendWithSplitTail(url, options, () => finishTail());
  const metrics = Array.from({ length: 3 }, metricsFor);
  const names = ['place', 'forecast', 'interpret'];
  const results = await Promise.all(names.map((name, index) => turn.read(name, { metrics: metrics[index], send })));
  assert.deepEqual(results.map(result => result.value), names);
  assert.deepEqual(methods(f), ['initialize', 'notifications/initialized', 'tools/call', 'tools/call', 'tools/call']);
  assert.equal(f.opened(), 1);
  assert.equal(new Set(f.posts.map(post => post.socket)).size, 1);
  assert.deepEqual(metrics.map(item => [item.connections, item.socketReuses, item.sessionReused]),
    [[1, 2, false], [0, 1, true], [0, 1, true]]);
});

test('open 202 and SSE tails release their results but their sockets are retired', async t => {
  const f = await httpsMcpFixture(t, (_, res, packet) => {
    if (packet.method === 'notifications/initialized') return res.writeHead(202, { 'transfer-encoding': 'chunked' }).flushHeaders();
    const name = packet.params?.name;
    if (name !== 'open') return replyMcp(res, packet, { value: name });
    replyMcp(res, packet, { value: name }, { sse: true, open: true });
    const heartbeat = setInterval(() => res.write(': ping\r\n\r\n'), 4).unref();
    res.once('close', () => clearInterval(heartbeat));
  });
  const turn = turnFor(t, f);
  const first = metricsFor(), second = metricsFor();
  assert.deepEqual(await turn.read('open', { metrics: first }, { execution_ms: 1000 }), { value: 'open' });
  assert.deepEqual(await turn.read('after-open', { metrics: second }), { value: 'after-open' });
  assert.deepEqual(methods(f), ['initialize', 'notifications/initialized', 'tools/call', 'tools/call']);
  assert.equal(f.opened(), 3);
  assert.equal(f.posts[0].socket, f.posts[1].socket);
  assert.notEqual(f.posts[1].socket, f.posts[2].socket);
  assert.notEqual(f.posts[2].socket, f.posts[3].socket);
  assert.deepEqual([first.connections, first.socketReuses, first.sessionReused], [2, 1, false]);
  assert.deepEqual([second.connections, second.socketReuses, second.sessionReused], [1, 0, true]);
});

test('split chunked tool tail still enforces its byte limit', async t => {
  let finishTail;
  const f = await httpsMcpFixture(t, (_, res, packet) => {
    if (packet.method !== 'tools/call') return replyMcp(res, packet);
    finishTail = () => res.end('x'.repeat(2048));
    replyMcp(res, packet, { value: 'too much' }, { sse: true, open: true });
  });
  const send = (url, options) => options.method === 'tools/call'
    ? sendWithSplitTail(url, options, () => finishTail())
    : requestMcp(url, options);
  await assert.rejects(turnFor(t, f).read('oversized-tail', { send }), { code: 'oversized' });
  assert.equal(methods(f).filter(method => method === 'tools/call').length, 1);
});

test('a buffered 202 response is still subject to the notification body limit', async t => {
  const fixture = {
    target: { id: 'fixture', endpoint: 'https://mcp.example.org/mcp', connect_ms: 500, execution_ms: 1000 },
    network: rpcFixture((_, options, { method }) => {
      if (method === 'initialize') return rpcReply(options);
      assert.equal(method, 'notifications/initialized');
      return rpcReply(options, { padding: 'x'.repeat(300 * 1024) }, { headers: { 'transfer-encoding': 'chunked' } });
    }),
  };
  await assert.rejects(turnFor(t, fixture).read('blocked'), { code: 'oversized' });
});

for (const method of ['tools/call', 'notifications/initialized']) {
  test(`rejects an oversized declared length on ${method} before accepting a fragmented body`, async t => {
    const f = await httpsMcpFixture(t, async (_, res, packet) => {
      if (packet.method !== method) return replyMcp(res, packet, { value: 'ok' });
      if (method === 'notifications/initialized') return res.writeHead(202, { 'content-length': 300000 }).flushHeaders();
      res.setHeader('content-length', '2000');
      res.setHeader('content-type', 'text/event-stream');
      res.write('data: ');
      await delay(6);
      res.write(`${JSON.stringify({ jsonrpc: '2.0', id: packet.id, result: { value: 'early' } })}\r\n\r\n`);
    });
    await assert.rejects(turnFor(t, f).read('oversized'), { code: 'oversized' });
    assert.equal(f.posts.filter(item => item.method === 'tools/call').length, Number(method === 'tools/call'));
  });
}

test('cancelling while a valid chunked result is waiting for its ending retires the socket', async t => {
  const written = Promise.withResolvers();
  const f = await httpsMcpFixture(t, (_, res, packet) => {
    const name = packet.params?.name;
    if (name !== 'cancel') return replyMcp(res, packet, { value: name });
    replyMcp(res, packet, { value: name }, { sse: true, open: true });
    written.resolve();
  });
  const turn = turnFor(t, f);
  await turn.read('warm');
  const cancel = new AbortController();
  const cancelled = metricsFor();
  const aborted = assert.rejects(turn.read('cancel', { signal: cancel.signal, metrics: cancelled }), { code: 'cancelled' });
  await written.promise;
  await delay(6);
  cancel.abort();
  await aborted;
  assert.deepEqual([cancelled.requests, cancelled.businessRequests, cancelled.initializations, cancelled.queueStatus], [1, 1, 0, 'acquired']);
  const metrics = metricsFor();
  assert.deepEqual(await turn.read('next', { metrics }), { value: 'next' });
  assert.deepEqual([metrics.connections, metrics.socketReuses, metrics.sessionReused], [1, 0, true]);
  assert.equal(f.opened(), 2);
});

test('HTTPS pin and configuration changes retire warm transport and independent calls start clean', async t => {
  const f = await httpsMcpFixture(t, (_, res, packet) => replyMcp(res, packet, { value: 'ok' }));
  const turn = turnFor(t, f);
  await turn.read('initial');
  f.dns(['127.0.0.1', '93.184.215.14']);
  await assert.rejects(turn.read('private'), { code: 'endpoint' });
  assert.equal(f.posts.length, 3);
  f.dns(['93.184.215.15']);
  await turn.read('new-pin');
  await turn.read('credential-rotation', {}, { auth_mode: 'bearer', credential: 'fixture-only', revision: 2 });
  await turn.read('other-server', {}, { id: 'other', endpoint: f.target.endpoint.replace('mcp.example.org', 'other.example.org') });
  await callMcp(f.target, 'independent', {}, f.network);
  const initializations = f.posts.filter(post => post.method === 'initialize');
  assert.equal(initializations.length, 5);
  assert.ok(initializations.every(post => post.headers['mcp-session-id'] === undefined));
  assert.equal(initializations[2].headers.authorization, 'Bearer fixture-only');
  assert.equal(initializations[3].headers.authorization, undefined);
  assert.deepEqual(f.pins.slice(0, 3), [['93.184.215.14'], ['93.184.215.15'], ['93.184.215.15']]);
  assert.equal(new Set(initializations.map(post => post.socket)).size, 5);
});

test('expired sessions, open SSE and connection close recover on later calls without replay', async t => {
  const f = await httpsMcpFixture(t, (_, res, packet) => {
    const { name } = packet.params ?? {};
    if (name === 'expired') return res.writeHead(404).end();
    if (name === 'reset') return res.destroy();
    if (name === 'close') res.setHeader('connection', 'close');
    return replyMcp(res, packet, { value: name }, { sse: name === 'open', open: name === 'open' });
  });
  const turn = turnFor(t, f);
  f.dns(['93.184.215.14', '93.184.215.15']);
  await turn.read('close');
  const reopened = metricsFor();
  await turn.read('after-close', { metrics: reopened });
  assert.deepEqual([reopened.sessionReused, reopened.connections, reopened.socketReuses], [true, 1, 0]);
  assert.deepEqual(f.pins[1], ['93.184.215.14']);
  await assert.rejects(turn.read('expired'), { code: 'session_expired' });
  assert.deepEqual(await turn.read('open'), { value: 'open' });
  await assert.rejects(turn.read('reset'), { code: 'network' });
  assert.deepEqual(await turn.read('after-reset'), { value: 'after-reset' });
  assert.deepEqual(f.posts.filter(item => item.method === 'tools/call').map(item => item.params.name),
    ['close', 'after-close', 'expired', 'open', 'reset', 'after-reset']);
  assert.equal(methods(f).filter(method => method === 'initialize').length, 2);
});

test('queued cancellation and failed send authorization leave another call able to use the handshake', async t => {
  const f = await httpsMcpFixture(t, (_, res, packet) => replyMcp(res, packet, { value: packet.params?.name }));
  const turn = turnFor(t, f);
  const waiting = Promise.withResolvers(), release = Promise.withResolvers();
  const first = turn.read('first', { async beforeSend(method, send) {
    if (method === 'initialize') {
      waiting.resolve();
      await release.promise;
    }
    send();
  } });
  await waiting.promise;
  const canceled = new AbortController();
  const second = turn.read('cancelled', { signal: canceled.signal });
  const third = turn.read('revoked', { beforeSend() { throw new McpError('revoked'); } });
  const fourth = turn.read('fourth');
  canceled.abort();
  try { await assert.rejects(second, { code: 'cancelled' }); }
  finally { release.resolve(); }
  await assert.rejects(third, { code: 'revoked' });
  assert.deepEqual(await first, { value: 'first' });
  assert.deepEqual(await fourth, { value: 'fourth' });
  assert.deepEqual(f.posts.filter(item => item.method === 'tools/call').map(item => item.params.name), ['first', 'fourth']);
  assert.equal(methods(f).filter(method => method === 'initialize').length, 1);
});

test('HTTPS TLS rejection performs no MCP sends', async t => {
  const f = await httpsMcpFixture(t, () => assert.fail('untrusted server got a request'), { trust: false });
  await assert.rejects(turnFor(t, f).read('untrusted'), { code: 'endpoint' });
  assert.deepEqual(f.posts, []);
});

test('TCP connection without a TLS handshake times out before any request can be sent', async t => {
  const f = await httpsMcpFixture(t, () => assert.fail('stalled TLS got a request'), { stallTls: true });
  const metrics = metricsFor();
  await assert.rejects(turnFor(t, f).read('stall-tls', { metrics }, { connect_ms: 100 }), { code: 'timeout' });
  assert.equal(metrics.requests, 0);
  assert.equal(metrics.connections, 1);
  assert.ok(metrics.tcpMs >= 0);
  assert.equal(metrics.tlsMs, undefined);
  assert.deepEqual(f.posts, []);
});

test('stale reused sockets cannot submit after the permission gate resumes', async t => {
  const f = await httpsMcpFixture(t, (_, res, packet) => replyMcp(res, packet, { value: packet.params?.name }));
  const turn = turnFor(t, f);
  await turn.read('warm');
  const started = Promise.withResolvers(), release = Promise.withResolvers(), finished = Promise.withResolvers();
  const failed = assert.rejects(turn.read('stale', { async beforeSend(_, send, assertReady) {
    started.resolve();
    await release.promise;
    try {
      assertReady();
      send();
    } finally {
      finished.resolve();
    }
  } }), { code: 'network' });
  await started.promise;
  [...f.connections][0].destroy();
  try { await failed; }
  finally { release.resolve(); }
  await finished.promise;
  assert.deepEqual(await turn.read('recovered'), { value: 'recovered' });
  assert.equal(methods(f).filter(method => method === 'initialize').length, 2);
  assert.deepEqual(f.posts.filter(post => post.method === 'tools/call').map(post => post.params.name), ['warm', 'recovered']);
});

for (const code of ['network', 'timeout']) {
  test(`pre-dispatch ${code} retires the warm pin and the next handshake prefers a validated alternate`, async t => {
    const f = await httpsMcpFixture(t, (_, res, packet) => {
      if (packet.params?.name === 'warm') res.setHeader('connection', 'close');
      return replyMcp(res, packet, { value: packet.params?.name });
    });
    const pins = ['93.184.215.14', '93.184.215.15'];
    f.dns(pins);
    const turn = turnFor(t, f);
    assert.deepEqual(await turn.read('warm'), { value: 'warm' });
    f.disablePin(pins[0], { stall: code === 'timeout' });
    const failed = metricsFor(), recovered = metricsFor();
    await assert.rejects(turn.read('fresh', { metrics: failed }, { connect_ms: 100 }), { code });
    assert.equal(failed.requests, 0);
    assert.deepEqual(await turn.read('fresh', { metrics: recovered }), { value: 'fresh' });
    assert.deepEqual(f.pins, [pins, [pins[0]], [...pins].reverse()]);
    assert.deepEqual(f.posts.filter(post => post.method === 'tools/call').map(post => post.params.name), ['warm', 'fresh']);
    assert.equal(f.posts.at(-3).headers['mcp-session-id'], undefined);
    assert.deepEqual([recovered.initializations, recovered.connections, recovered.socketReuses], [1, 1, 2]);
  });
}

test('finite SSE drains safely while an oversized or interrupted response discards its socket', async t => {
  const started = Promise.withResolvers();
  const f = await httpsMcpFixture(t, async (_, res, packet) => {
    const { name } = packet.params ?? {};
    if (name === 'stalled') {
      res.writeHead(200, { 'content-type': 'application/json' }).write('{');
      started.resolve();
      return;
    }
    if (name === 'finite') {
      const data = `data: ${JSON.stringify({ jsonrpc: '2.0', id: packet.id, result: { value: name } })}\n\n`;
      const end = ': finished\n\n';
      res.writeHead(200, { 'content-type': 'text/event-stream', 'content-length': Buffer.byteLength(data + end) }).write(data);
      await delay(10);
      return res.end(end);
    }
    if (name === 'invalid') return res.writeHead(200, { 'content-type': 'application/json' }).end('{');
    if (name === 'oversized') return res.writeHead(200, { 'content-type': 'application/json' }).write('x'.repeat(4096));
    return replyMcp(res, packet, { value: name });
  });
  const turn = turnFor(t, f);
  await turn.read('finite');
  assert.deepEqual(await turn.read('next'), { value: 'next' });
  assert.equal(f.opened(), 1);
  await assert.rejects(turn.read('invalid'), { code: 'malformed' });
  await assert.rejects(turn.read('oversized'), { code: 'oversized' });
  const cancel = new AbortController();
  const pending = turn.read('stalled', { signal: cancel.signal });
  await started.promise;
  const queued = metricsFor();
  await assert.rejects(turn.read('queue-timeout', { metrics: queued }, { execution_ms: 100 }),
    { code: 'timeout', transient: false, localQueue: true });
  assert.equal(queued.requests, 0);
  assert.equal(queued.queueTimeout, true);
  assert.ok(queued.queueMs > 0);
  const aborted = assert.rejects(pending, { code: 'cancelled' });
  cancel.abort();
  await aborted;
  assert.deepEqual(await turn.read('after-cancel'), { value: 'after-cancel' });
  assert.equal(f.opened(), 3);
  assert.equal(methods(f).filter(method => method === 'initialize').length, 1);
  assert.equal(f.posts.some(post => post.params?.name === 'queue-timeout'), false);
});
