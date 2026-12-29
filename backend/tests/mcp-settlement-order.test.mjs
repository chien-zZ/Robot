import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { installTracing, openTraceStore, traced } from '../agent-trace.mjs';
import { getHealth } from '../mcp-health.mjs';
import { mcpRuntime } from '../mcp-runtime.mjs';
import { McpError } from '../mcp-transport.mjs';
import { toolLoop } from '../tool-loop.mjs';
import { toolSuccess } from '../tool-result.mjs';
import { traceDetail } from '../trace-query.mjs';
import { progressFailure, trackWebProgress, withProgress } from '../web-progress.mjs';
import { adminFixture, provision } from './mcp-admin-fixture.mjs';
import { rpcFixture, rpcReply } from './mcp-fixture.mjs';
import { httpsMcpFixture, replyMcp } from './mcp-https-fixture.mjs';

const tools = ['first', 'second'].map(name => ({ name, description: `Fixture ${name}`,
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, idempotentHint: true },
}));
const offer = (turn, name) => turn.offers.find(item => item.definition.description.startsWith(`${name}:`));

test('tool admission checks the quota before submit and leaves it available after a synchronous throw', async () => {
  const loop = toolLoop({ toolDispatches: 1 });
  const read = { definition: { name: 'fixture' }, effect: 'read' };
  const run = (id, submit) => loop.run(read, { id }, take => take(submit) ?? toolSuccess('fixture', { id }));
  const failure = new Error('not submitted');
  await assert.rejects(run(1, () => { throw failure; }), failure);
  assert.equal(loop.exhausted(), false);
  assert.equal((await run(2, () => {})).ok, true);
  assert.equal((await run(3, assert.fail)).error.code, 'TOOL_TURN_LIMIT');
});

for (const submitted of [false, true]) {
  test(`MCP charges only a submitted call when transport fails ${submitted ? 'after' : 'before'} submission`, async t => {
    const posts = [], retries = [];
    const fixture = rpcFixture((_, options, { method }) => rpcReply(options, method === 'tools/list' ? { tools } : undefined));
    const networkFailure = () => new McpError('network', { transient: true });
    const transport = { ...fixture, async send(url, options) {
      if (options.method !== 'tools/call') return fixture.send(url, options);
      const { params: { name } } = JSON.parse(options.data);
      await options.beforeSend(options.method, () => {
        if (name === 'first' && !submitted) throw networkFailure();
        posts.push(name);
      }, () => options.signal.throwIfAborted());
      if (name === 'first') throw networkFailure();
      return rpcReply(options, { structuredContent: { value: 'ok' } });
    } };
    const f = await adminFixture(t, transport);
    const limit = submitted ? 2 : 1;
    await provision(f.call, { name: 'Submission boundary', endpoint: 'https://mcp.example.org/submit', limits: { dailyLimit: limit } },
      tools.map(tool => tool.name));
    const loop = toolLoop({ toolDispatches: limit });
    const turn = await f.store.mcp.turn(f.actor, randomUUID(), AbortSignal.timeout(6000), loop);
    t.after(turn.close);
    t.after(await installTracing(() => openTraceStore(f.pool)));
    await traced('web', 'fixture', null, async () => {
      const failure = await offer(turn, 'first').execute({}, { onRetry: result => retries.push(result.error.code) });
      assert.equal(failure.error.code, 'MCP_NETWORK');
      assert.equal(loop.exhausted(), false);
      const sibling = await offer(turn, 'second').execute({});
      assert.equal(sibling.data.value.value, 'ok');
    });
    assert.deepEqual(posts, submitted ? ['first', 'second'] : ['second']);
    assert.deepEqual(retries, submitted ? [] : ['MCP_NETWORK']);
    assert.equal(loop.exhausted(), true);
    const { rows: ledger } = await f.pool.query("SELECT outcome,dispatched FROM mcp_calls WHERE kind='tool' ORDER BY id");
    const failures = submitted ? [true] : [false, false];
    assert.deepEqual(ledger, [...failures.map(dispatched => ({ outcome: 'network', dispatched })), { outcome: 'ok', dispatched: true }]);
    const { rows: events } = await f.pool.query(`SELECT stage,status,detail::jsonb AS detail FROM event
      WHERE stage IN ('tool.guard','mcp.attempt') ORDER BY seq`);
    const attempts = events.filter(({ stage }) => stage === 'mcp.attempt');
    assert.deepEqual(attempts.map(({ status, detail: { attempt, mcp } }) => [status, attempt, mcp.businessRequests, mcp.charged]),
      [...failures.map((dispatched, index) => ['network', index + 1, Number(dispatched), Number(dispatched)]), ['completed', 1, 1, 1]]);
    const charged = events.filter(({ stage, status }) => stage === 'tool.guard' && status === 'dispatched');
    assert.deepEqual(charged.map(({ detail }) => [detail.tool, detail.dispatches, detail.toolDispatches]),
      posts.map((name, index) => [offer(turn, name).definition.name, index + 1, 1]));
  });
}

async function competingCalls(t, statusCode, { executionMs = 2500, sharedLane = false } = {}) {
  const entered = Promise.withResolvers(), respond = Promise.withResolvers();
  const posts = [];
  t.after(respond.resolve);
  const transport = rpcFixture(async (_, options, { method, params }) => {
    posts.push(params?.name ?? method);
    if (method === 'tools/list') return rpcReply(options, { tools });
    if (method !== 'tools/call') return rpcReply(options);
    if (params.name === 'first') {
      entered.resolve();
      await respond.promise;
      if (statusCode !== 200) return rpcReply(options, {}, { statusCode, headers: { 'retry-after': '90' } });
    }
    return rpcReply(options, { structuredContent: { value: 'ok' } });
  });
  const f = await adminFixture(t, transport);
  const server = await provision(f.call, { name: 'Ordering', endpoint: 'https://mcp.example.org/order', limits: { executionMs } },
    tools.map(tool => tool.name));
  posts.length = 0;
  const request = randomUUID();
  const open = runtime => runtime.turn(f.actor, request, AbortSignal.timeout(6000));
  const left = await open(f.store.mcp);
  const right = sharedLane ? left : await open(mcpRuntime(f.pool, f.store.key, transport));
  t.after(left.close);
  t.after(right.close);
  return { ...f, server, posts, entered, respond, first: offer(left, 'first'), second: offer(right, 'second') };
}

async function lockFirstSettlement(pool) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query("SELECT id FROM mcp_calls WHERE kind='tool' ORDER BY id LIMIT 1 FOR UPDATE");
  } catch (error) {
    db.release(error);
    throw error;
  }
  return async () => {
    try { await db.query('ROLLBACK'); }
    finally { db.release(); }
  };
}

async function waitForTwoReservations(pool) {
  for (let i = 0; i < 100; i++) {
    const { rowCount } = await pool.query("SELECT id FROM mcp_calls WHERE kind='tool' AND outcome IS NULL");
    if (rowCount === 2) return;
    await delay(10);
  }
  assert.fail('The competing caller did not reserve work');
}

for (const status of [401, 403, 429]) {
  test(`same-turn reserved work waits for HTTP ${status} to settle across dispatchers`, async t => {
    const f = await competingCalls(t, status, { sharedLane: status === 401 });
    const first = f.first.execute({});
    await Promise.race([f.entered.promise, first.then(() => assert.fail('the first tool did not dispatch'))]);
    const unlock = await lockFirstSettlement(f.pool);
    let second;
    try {
      second = f.second.execute({});
      await waitForTwoReservations(f.pool);
      f.respond.resolve();
      await delay(75);
      assert.deepEqual(f.posts, ['initialize', 'notifications/initialized', 'tools/list', 'first']);
    } finally {
      f.respond.resolve();
      await unlock();
    }
    assert.equal((await first).error.code, status === 429 ? 'MCP_RATE_LIMITED' : 'MCP_AUTH');
    assert.equal((await second).error.code, status === 429 ? 'MCP_COOLDOWN' : 'MCP_AUTH');
    assert.deepEqual(f.posts, ['initialize', 'notifications/initialized', 'tools/list', 'first']);
  });
}

test('settling a local queue timeout records the timeout without retrying or changing endpoint health', async t => {
  const f = await competingCalls(t, 200, { executionMs: 1000, sharedLane: true });
  const stopTracing = await installTracing(() => openTraceStore(f.pool));
  t.after(stopTracing);
  await f.pool.query("UPDATE mcp_health SET transient_failures=2, status='upstream', checked_at=now() WHERE server_id=$1", [f.server.id]);
  const prior = await getHealth(f.pool, f.server.id);
  const first = f.first.execute({});
  await Promise.race([f.entered.promise, first.then(() => assert.fail('the first tool did not dispatch'))]);
  const unlock = await lockFirstSettlement(f.pool);
  try {
    f.respond.resolve();
    const progress = trackWebProgress(1, () => true, () => {});
    const result = await traced('web', 'fixture', null, () => withProgress(progress, 'external_tool', undefined,
      () => f.second.execute({}, { onRetry: () => assert.fail('local timeout retried') }),
      result => result.ok ? 'completed' : progressFailure(undefined, result)));
    assert.equal(result.error.code, 'MCP_TIMEOUT');
    assert.equal(progress.current[0].failureLabel, '查询超时');
    assert.deepEqual(await getHealth(f.pool, f.server.id), prior);
    const { rows: [call] } = await f.pool.query("SELECT outcome,dispatched FROM mcp_calls WHERE outcome='timeout'");
    assert.deepEqual(call, { outcome: 'timeout', dispatched: false });
    const { rows: [event] } = await f.pool.query(
      "SELECT trace_id,detail::jsonb AS detail FROM event WHERE stage='mcp.attempt' AND status='timeout'");
    const { handshakeRequests, businessRequests, charged, queueStatus, settlement } = event.detail.mcp;
    assert.deepEqual([handshakeRequests, businessRequests, charged, queueStatus, settlement], [0, 0, 0, 'timeout', 'settled']);
    const { execution } = await traceDetail(f.pool, event.trace_id);
    const [attempt] = execution.mcp.attempts;
    assert.equal(attempt.queueTimeout, true);
    assert.ok(attempt.queueMs > 0);
    assert.equal(attempt.requests, 0);
    assert.deepEqual(f.posts, ['initialize', 'notifications/initialized', 'tools/list', 'first']);
  } finally {
    await unlock();
  }
  assert.equal((await first).ok, true);
});

test('runtime retries a pre-dispatch pin failure once with a fresh negotiation and no business replay', async t => {
  const wire = await httpsMcpFixture(t, (_, res, packet) => {
    if (packet.method === 'tools/list') return replyMcp(res, packet, { tools });
    if (packet.params?.name === 'first') res.setHeader('connection', 'close');
    return replyMcp(res, packet, { structuredContent: { value: 'ok' } });
  });
  const pins = ['93.184.215.14', '93.184.215.15'];
  wire.dns(pins);
  const f = await adminFixture(t, wire.network);
  await provision(f.call, { name: 'Alternate', endpoint: wire.target.endpoint }, tools.map(tool => tool.name));
  const turn = await f.store.mcp.turn(f.actor, randomUUID(), AbortSignal.timeout(5000));
  t.after(turn.close);
  assert.equal((await offer(turn, 'first').execute({})).ok, true);
  const posted = wire.posts.length, dials = wire.pins.length;
  wire.disablePin(pins[0]);
  const retries = [];
  t.after(await installTracing(() => openTraceStore(f.pool)));
  const result = await traced('web', 'fixture', null, () => offer(turn, 'second').execute({}, { onRetry: result => retries.push(result.error.code) }));
  assert.equal(result.ok, true);
  assert.deepEqual(retries, ['MCP_NETWORK']);
  assert.deepEqual(wire.pins.slice(dials), [[pins[0]], [...pins].reverse()]);
  assert.deepEqual(wire.posts.slice(posted).map(post => post.method), ['initialize', 'notifications/initialized', 'tools/list', 'tools/call']);
  assert.equal(wire.posts[posted].headers['mcp-session-id'], undefined);
  const { rows } = await f.pool.query("SELECT status,detail::jsonb AS detail FROM event WHERE stage='mcp.attempt' ORDER BY seq");
  assert.deepEqual(rows.map(({ status, detail: { attempt, mcp } }) =>
    [status, attempt, mcp.handshakeRequests, mcp.businessRequests, mcp.charged]), [['network', 1, 0, 0, 0], ['completed', 2, 3, 1, 1]]);
});
