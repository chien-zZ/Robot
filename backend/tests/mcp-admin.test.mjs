import { deliveryPacket } from './review-packets.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { installTracing, openTraceStore } from '../agent-trace.mjs';
import { mcpRuntime } from '../mcp-runtime.mjs';
import { adminFixture, provision, selectionFor } from './mcp-admin-fixture.mjs';
import { rpcFixture, rpcReply, weatherModel } from './mcp-fixture.mjs';

const weatherEndpoint = 'https://weather.chukai.io/mcp';
const exaEndpoint = 'https://mcp.exa.ai/mcp';
const syntheticEndpoint = 'https://mcp.example.org/tools';
const weatherNames = ['geocode_location', 'get_weather_forecast', 'get_air_quality'];
const weatherProperties = { name: { type: 'string' }, count: { type: 'integer' }, latitude: { type: 'number' },
  longitude: { type: 'number' }, forecast_days: { type: 'integer' }, current_weather: { type: 'boolean' } };
const descriptor = (name, readOnlyHint = true, properties = {}) => ({
  name, description: 'Synthetic catalog entry', inputSchema: { type: 'object', properties, additionalProperties: false },
  annotations: { readOnlyHint, idempotentHint: true },
});
const syntheticRead = descriptor('lookup');
const syntheticWrite = descriptor('mutate', false);

test('an ordinary follow-up cannot send a value after its public source loses approval', async t => {
  const calls = [];
  const detail = descriptor('detail', true, { id: { type: 'string' } });
  const f = await adminFixture(t, rpcFixture((_, options, { method, params }) => {
    if (method === 'tools/list') return rpcReply(options, { tools: [syntheticRead, detail] });
    if (method !== 'tools/call') return rpcReply(options);
    calls.push(params.name);
    return rpcReply(options, { structuredContent: { id: 'item-7' } });
  }));
  const server = await provision(f.call, { name: 'Synthetic', endpoint: syntheticEndpoint }, ['lookup', 'detail']);
  const turn = await f.store.mcp.turn(f.actor, randomUUID(), AbortSignal.timeout(6000));
  t.after(turn.close);
  const offer = name => turn.offers.find(row => row.definition.description.startsWith(name + ':'));
  const source = offer('lookup');
  const first = await source.execute({});
  source.bindPublicRead();
  await turn.assertModelEvidence();
  const path = '/' + server.id + '/tools';
  const { revision, tools } = await f.call(path);
  await f.call(path + '/save', { revision, selections: tools.filter(tool => tool.name === 'detail').map(selectionFor) });
  const next = await offer('detail').execute({ id: first.data.value.id });
  assert.equal(next.ok, false);
  assert.deepEqual(calls, ['lookup']);
  await assert.rejects(turn.assertDelivery(), { status: 409 });
});

test('MCP admin authorization, credential rotation and catalog revisions preserve independent edits', async t => {
  let catalog = [syntheticRead, syntheticWrite], credential, failed = false;
  const f = await adminFixture(t, rpcFixture((url, options, { method }) => {
    credential = options.headers['x-service-key'];
    assert.equal(url.hostname, 'mcp.example.org');
    if (method === 'tools/list') return rpcReply(options, { tools: catalog }, { statusCode: failed ? 503 : 200 });
    return rpcReply(options);
  }));
  await f.call('', undefined, { cookie: f.user, status: 403 });
  await f.call('/save', {}, { cookie: f.user, status: 403 });
  await f.call('/save', {}, { cookie: '', status: 401 });
  await f.call('/save', {}, { site: 'https://cross-origin.example.org', status: 403 });
  const input = { name: 'Synthetic', endpoint: syntheticEndpoint, auth: { mode: 'header', name: 'X-Service-Key', secret: 'fixture-secret' } };
  const server = await provision(f.call, input, ['lookup']);
  assert.equal(credential, 'fixture-secret');
  assert.doesNotMatch(JSON.stringify(await f.call()), /fixture-secret/u);
  assert.notEqual((await f.pool.query('SELECT secret FROM mcp_servers')).rows[0].secret, 'fixture-secret');
  const path = '/' + server.id;
  const before = await f.call(path + '/tools');
  const write = before.tools.find(tool => tool.name === 'mutate');
  assert.equal(write.selectable, false);
  await f.call(path + '/tools/save', { revision: before.revision, selections: [selectionFor(write)] }, { status: 422 });
  await f.call('/save', { ...input, id: server.id, revision: 1 }, { status: 409 });
  await f.call('/test', { ...input, id: server.id, revision: server.revision,
    endpoint: 'https://another.example.org/mcp', auth: { mode: 'header', name: 'X-Service-Key' } }, { status: 422 });
  failed = true;
  await f.call(path + '/refresh', { revision: before.revision }, { status: 422 });
  assert.deepEqual(await f.call(path + '/tools'), before);
  failed = false;
  catalog = [{ ...syntheticRead, description: 'Changed' }, descriptor('new_read')];
  const next = await f.call(path + '/refresh', { revision: before.revision });
  assert.deepEqual(next.tools.map(tool => [tool.name, tool.state]), [['lookup', 'held'], ['mutate', 'missing'], ['new_read', 'off']]);
  assert.equal(next.tools[0].id, before.tools[0].id);
  const rotated = await f.call('/save', { ...input, id: server.id, revision: next.revision,
    auth: { ...input.auth, secret: 'fixture-replacement' } });
  assert.equal(rotated.server.enabled, false);
  await f.call(path + '/refresh', { revision: rotated.server.revision });
  assert.equal(credential, 'fixture-replacement');
});

test('MCP confirms only the latest attested draft without another upstream request', async t => {
  let requests = 0, description = 'First catalog';
  const f = await adminFixture(t, rpcFixture((_, options, { method }) => {
    requests++;
    assert.equal(options.headers['x-product'], 'public');
    if (method !== 'tools/list') return rpcReply(options);
    return rpcReply(options, { tools: [{ ...syntheticRead, description, annotations: { idempotentHint: true } },
      { ...syntheticWrite, annotations: { readOnlyHint: true, destructiveHint: true } }] });
  }));
  const config = { name: 'Draft', endpoint: syntheticEndpoint, extraHeaders: { 'X-Product': 'public' },
    limits: { healthIntervalSeconds: 900, healthDailyLimit: 96 } };
  for (const name of ['Host', 'x-api-key', 'X-Forwarded-Host', 'X-HTTP-Method-Override']) {
    await f.call('/test', { ...config, extraHeaders: { [name]: 'bad' } }, { status: 422 });
  }
  const earlier = await f.call('/test', config);
  description = 'New catalog';
  const latest = await f.call('/test', config);
  const knownRequests = requests;
  const read = latest.tools.find(tool => tool.name === 'lookup');
  const write = latest.tools.find(tool => tool.name === 'mutate');
  assert.equal(read.readOnly, 'attestation_required');
  assert.equal(write.readOnly, 'blocked');
  const save = { ...config, limits: { ...config.limits, healthIntervalSeconds: 1800 }, draftId: latest.draftId, selections: [selectionFor(read)] };
  await f.call('/save', { ...save, draftId: earlier.draftId }, { status: 409 });
  await f.call('/save', { ...save, extraHeaders: { 'x-product': 'changed' } }, { status: 409 });
  await f.call('/save', { ...save, selections: [{ ...selectionFor(read), fingerprint: earlier.tools[0].fingerprint }] }, { status: 409 });
  await f.call('/save', { ...save, selections: [{ ...selectionFor(read), attestedReadOnly: false }] }, { status: 422 });
  await f.call('/save', { ...save, selections: [{ ...selectionFor(write), attestedReadOnly: true }] }, { status: 422 });
  const { server } = await f.call('/save', save);
  assert.equal(server.enabled, false);
  assert.deepEqual(server.extraHeaders, { 'x-product': 'public' });
  assert.equal(server.limits.healthIntervalSeconds, 1800);
  assert.equal(server.limits.healthDailyLimit, 96);
  const approved = (await f.call('/' + server.id + '/tools')).tools.find(tool => tool.name === 'lookup');
  assert.equal(approved.state, 'approved');
  assert.equal(approved.readOnlyAttested, true);
  await f.call('/save', save, { status: 409 });
  assert.equal(requests, knownRequests);
  description = 'Changed after approval';
  const refreshed = await f.call('/' + server.id + '/refresh', { revision: server.revision });
  assert.equal(refreshed.tools[0].state, 'held');
  assert.equal(refreshed.tools[0].readOnlyAttested, false);
  await f.call('/' + server.id + '/tools/save', { revision: refreshed.revision, selections: [selectionFor(read)] }, { status: 409 });
});

test('MCP refresh, resave and retest preserve personal approvals and both write risk values', async t => {
  const catalog = [syntheticRead, syntheticWrite, descriptor('update', false)];
  const f = await adminFixture(t, rpcFixture((_, options, { method }) =>
    rpcReply(options, method === 'tools/list' ? { tools: catalog } : undefined)));
  const config = { name: 'Synthetic', endpoint: syntheticEndpoint, auth: { mode: 'none' } };
  const draft = await f.call('/test', config);
  const selections = draft.tools.map(tool => ({
    ...selectionFor(tool), personal: true,
    ...(tool.canWrite ? { access: 'write', risk: tool.name === 'mutate' ? 'R1' : 'R2' } : { access: 'read' }),
  }));
  const { server } = await f.call('/save', { ...config, draftId: draft.draftId, selections });
  const path = '/' + server.id;
  const before = await f.call(path + '/tools');
  assert.deepEqual(before.tools.map(({ name, state, access, personal, risk }) => [name, state, access, personal, risk]), [
    ['lookup', 'approved', 'read', true, null],
    ['mutate', 'approved', 'write', true, 'R1'],
    ['update', 'approved', 'write', true, 'R2'],
  ]);
  const refreshed = await f.call(path + '/refresh', { revision: before.revision });
  assert.deepEqual(refreshed.tools, before.tools);
  const shared = selections.map(item => item.access === 'write' ? { ...item, personal: false } : item);
  await f.call(path + '/tools/save', { revision: refreshed.revision, selections: shared }, { status: 422 });
  const saved = await f.call(path + '/tools/save', { revision: refreshed.revision, selections });
  assert.deepEqual(saved.tools, before.tools);
  const edit = { ...config, id: server.id, revision: saved.revision };
  const retest = await f.call('/test', edit);
  await f.call('/save', { ...edit, draftId: retest.draftId, selections });
  assert.deepEqual((await f.call(path + '/tools')).tools, before.tools);
});

test('MCP health leases, passive success, business quotas and hard revocation survive competing workers', async t => {
  let dispatched = 0, healthy = 0, callsAreHeld, callStarted;
  const transport = rpcFixture(async (_, options, { method }) => {
    if (method === 'initialize') healthy++;
    if (method === 'tools/list') return rpcReply(options, { tools: [syntheticRead] });
    if (method !== 'tools/call') return rpcReply(options);
    dispatched++;
    callStarted?.resolve();
    await callsAreHeld?.promise;
    return rpcReply(options, { structuredContent: { city: 'Hangzhou' } });
  });
  const f = await adminFixture(t, transport);
  const server = await provision(f.call, { name: 'Synthetic', endpoint: syntheticEndpoint,
    limits: { dailyLimit: 1, healthIntervalSeconds: 3600, healthDailyLimit: 24 } }, ['lookup']);
  const second = mcpRuntime(f.pool, f.store.key, transport);
  t.after(() => second.health.stop());
  const checksBefore = healthy;
  await Promise.all([f.store.mcp.health.tick(), second.health.tick()]);
  assert.equal(healthy - checksBefore, 1);
  const openTurn = mcp => mcp.turn(f.actor, randomUUID(), AbortSignal.timeout(4000));
  const [a, b] = await Promise.all([openTurn(f.store.mcp), openTurn(second)]);
  const outcomes = await Promise.all([a.offers[0].execute({}), b.offers[0].execute({})]);
  assert.equal(dispatched, 1);
  assert.equal(outcomes.filter(result => result.ok).length, 1);
  assert.equal(outcomes.find(result => !result.ok).error.code, 'MCP_QUOTA');
  const state = await f.call('/' + server.id);
  assert.equal(state.server.health.status, 'ok');
  assert.ok(new Date(state.server.health.nextCheckAt) > new Date());
  await f.call('/save', { ...server, limits: { ...server.limits, dailyLimit: null } });
  callsAreHeld = Promise.withResolvers();
  callStarted = Promise.withResolvers();
  const turn = await openTurn(second);
  const waiting = turn.offers[0].execute({});
  try {
    await Promise.race([callStarted.promise, waiting.then(() => assert.fail('tool did not dispatch'))]);
    const latest = (await f.call('/' + server.id)).server;
    await f.call('/' + server.id + '/delete', { revision: latest.revision });
  } finally {
    callsAreHeld.resolve();
  }
  assert.equal((await waiting).error.code, 'MCP_REVOKED');
  const winner = outcomes[0].ok ? a : b;
  await assert.rejects(winner.assertDelivery(), { status: 409 });
});

async function testOrdinaryStop(t, level) {
  let initialized = 0;
  const callStarted = Promise.withResolvers(), finishCall = Promise.withResolvers();
  const f = await adminFixture(t, rpcFixture(async (_, options, { method }) => {
    if (method === 'initialize') initialized++;
    if (method === 'tools/list') return rpcReply(options, { tools: [syntheticRead] });
    if (method !== 'tools/call') return rpcReply(options);
    callStarted.resolve();
    await finishCall.promise;
    return rpcReply(options, { structuredContent: { city: 'Hangzhou' } });
  }));
  const server = await provision(f.call, { name: 'Synthetic', endpoint: syntheticEndpoint }, ['lookup']);
  const path = '/' + server.id, checksBefore = initialized;
  await f.store.mcp.health.tick();
  assert.equal(initialized, checksBefore);
  const turn = () => f.store.mcp.turn(f.actor, randomUUID(), AbortSignal.timeout(4000));
  const [queued, queuedAcrossToggle, running] = await Promise.all([turn(), turn(), turn()]);
  const read = running.offers[0].execute({});
  try {
    await Promise.race([callStarted.promise, read.then(() => assert.fail('tool did not dispatch'))]);
    const { tools } = await f.call(path + '/tools');
    const change = level === 'server'
      ? async (revision, enabled) => (await f.call(path + '/status', { revision, enabled })).server.revision
      : async (revision, enabled) => (await f.call(path + '/tools/save', { revision, selections: enabled ? tools.map(selectionFor) : [] })).revision;
    const disabled = await change(server.revision, false);
    assert.equal((await queued.offers[0].execute({})).error.code, 'MCP_UNAVAILABLE');
    assert.equal(await turn(), undefined);
    const manual = await f.call(path + '/health', { revision: disabled });
    assert.equal(manual.status, 'ok');
    finishCall.resolve();
    assert.equal((await read).ok, true);
    await running.assertDelivery();
    await change(disabled, true);
    assert.equal((await queuedAcrossToggle.offers[0].execute({})).error.code, 'MCP_UNAVAILABLE');
  } finally {
    finishCall.resolve();
  }
  assert.ok(await turn());
}

for (const level of ['server', 'tool']) {
  test(`MCP ordinary ${level} stop rejects queued reads across a re-enable and lets sent reads finish`, t => testOrdinaryStop(t, level));
}

async function testHardChange(t, source) {
  let description = syntheticRead.description, held, started;
  const f = await adminFixture(t, rpcFixture(async (_, options, { method }) => {
    if (method === 'tools/list') return rpcReply(options, { tools: [{ ...syntheticRead, description }] });
    if (method !== 'tools/call') return rpcReply(options);
    if (held) {
      started.resolve();
      await held.promise;
      if (source === 'credential' && options.headers.authorization === 'Bearer fixture-old') {
        return rpcReply(options, undefined, { statusCode: 401 });
      }
    }
    return rpcReply(options, { structuredContent: { city: 'Hangzhou' } });
  }));
  const input = { name: 'Synthetic', endpoint: syntheticEndpoint, auth: { mode: 'bearer', secret: 'fixture-old' } };
  const server = await provision(f.call, input, ['lookup']);
  const path = '/' + server.id, turn = () => f.store.mcp.turn(f.actor, randomUUID(), AbortSignal.timeout(4000));
  const delivered = await turn(), running = await turn();
  assert.equal((await delivered.offers[0].execute({})).ok, true);
  held = Promise.withResolvers();
  started = Promise.withResolvers();
  const read = running.offers[0].execute({});
  try {
    await Promise.race([started.promise, read.then(() => assert.fail('tool did not dispatch'))]);
    let revision = server.revision;
    if (source === 'catalog') description = 'Changed catalog entry';
    else {
      const saved = await f.call('/save', { ...input, id: server.id, revision, auth: { mode: 'bearer', secret: 'fixture-new' } });
      revision = saved.server.revision;
    }
    const changed = await f.call(path + '/refresh', { revision });
    const selected = await f.call(path + '/tools/save', { revision: changed.revision, selections: changed.tools.map(selectionFor) });
    await f.call(path + '/status', { revision: selected.revision, enabled: true });
  } finally {
    held.resolve();
  }
  assert.equal((await read).error.code, 'MCP_REVOKED');
  await assert.rejects(delivered.assertDelivery(), { status: 409 });
  assert.equal((await f.call(path)).server.health.authBlocked, false);
  const fresh = await turn();
  assert.equal((await fresh.offers[0].execute({})).ok, true);
}

for (const source of ['catalog', 'credential']) {
  test(`MCP ${source} change revokes sent and pending delivery across re-approval`, t => testHardChange(t, source));
}

test('MCP authentication lock blocks automatic use, preserves manual caps and clears on recovery', async t => {
  let failMethod, checks = 0, holdNext = false;
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  const f = await adminFixture(t, rpcFixture(async (_, options, { method }) => {
    if (method === 'initialize') checks++;
    if (method === 'tools/call' && holdNext) {
      holdNext = false;
      started.resolve();
      await resume.promise;
      return rpcReply(options, { structuredContent: { city: 'Hangzhou' } });
    }
    if (method === failMethod) return rpcReply(options, undefined, { statusCode: 401 });
    if (method === 'tools/list') return rpcReply(options, { tools: [syntheticRead] });
    return rpcReply(options, method === 'tools/call' ? { structuredContent: { city: 'Hangzhou' } } : undefined);
  }));
  const input = { name: 'Synthetic', endpoint: syntheticEndpoint, auth: { mode: 'bearer', secret: 'fixture-old' },
    limits: { healthIntervalSeconds: 900, healthDailyLimit: 1 } };
  const server = await provision(f.call, input, ['lookup']);
  const path = '/' + server.id, turn = () => f.store.mcp.turn(f.actor, randomUUID(), AbortSignal.timeout(4000));
  const queued = await turn();
  holdNext = true;
  const inFlight = (await turn()).offers[0].execute({});
  try {
    await Promise.race([started.promise, inFlight.then(() => assert.fail('tool did not dispatch'))]);
    failMethod = 'tools/call';
    assert.equal((await (await turn()).offers[0].execute({})).error.code, 'MCP_AUTH');
  } finally {
    resume.resolve();
  }
  assert.equal((await inFlight).ok, true);
  assert.equal((await queued.offers[0].execute({})).error.code, 'MCP_AUTH');
  assert.equal(await turn(), undefined);
  assert.equal((await f.call(path)).server.health.authBlocked, true);
  const checksBefore = checks;
  const makeDue = () => f.pool.query("UPDATE mcp_health SET next_check_at=now()-interval '1 second' WHERE server_id=$1", [server.id]);
  await makeDue();
  await f.store.mcp.health.tick();
  assert.equal(checks, checksBefore);
  failMethod = undefined;
  assert.equal((await f.call(path + '/health', { revision: server.revision })).authBlocked, false);
  assert.ok(await turn());
  await f.call(path + '/health', { revision: server.revision }, { status: 429 });
  await makeDue();
  await f.store.mcp.health.tick();
  assert.equal(checks, checksBefore + 1);
  await f.pool.query("UPDATE mcp_calls SET started_at=now()-interval '1 day' WHERE server_id=$1 AND kind='manual'", [server.id]);
  await makeDue();
  failMethod = 'initialize';
  await f.store.mcp.health.tick();
  assert.equal(await turn(), undefined);
  assert.equal(checks, checksBefore + 2);
  await f.call(path + '/health', { revision: server.revision }, { status: 429 });
  const disabled = (await f.call(path + '/status', { revision: server.revision, enabled: false })).server;
  const enabled = (await f.call(path + '/status', { revision: disabled.revision, enabled: true })).server;
  assert.equal(enabled.health.authBlocked, true);
  const rotated = await f.call('/save', { ...input, id: server.id, revision: enabled.revision, auth: { mode: 'bearer', secret: 'fixture-new' } });
  assert.equal(rotated.server.health.authBlocked, false);
});

test('MCP retries before business dispatch only and applies shared 60-second cooldown', async t => {
  let sent = 0, handshakeFailures = 0;
  const f = await adminFixture(t, rpcFixture((_, options, { method }) => {
    if (method === 'initialize' && handshakeFailures) {
      handshakeFailures--;
      return rpcReply(options, undefined, { statusCode: 503 });
    }
    if (method === 'tools/list') return rpcReply(options, { tools: [syntheticRead] });
    if (method === 'tools/call') {
      sent++;
      return rpcReply(options, undefined, { statusCode: 503 });
    }
    return rpcReply(options);
  }));
  const server = await provision(f.call, { name: 'Synthetic', endpoint: syntheticEndpoint }, ['lookup']);
  handshakeFailures = 1;
  const turn = () => f.store.mcp.turn(f.actor, randomUUID(), AbortSignal.timeout(4000));
  const first = await turn();
  assert.equal((await first.offers[0].execute({})).error.code, 'MCP_UPSTREAM');
  assert.equal(sent, 1);
  const second = await turn();
  assert.equal((await second.offers[0].execute({})).error.code, 'MCP_UPSTREAM');
  assert.equal(sent, 2);
  const path = '/' + server.id;
  assert.equal((await f.call(path)).server.health.cooldownUntil, null);
  handshakeFailures = 3;
  assert.equal((await (await turn()).offers[0].execute({})).error.code, 'MCP_UPSTREAM');
  assert.equal((await f.call(path)).server.health.cooldownUntil, null);
  assert.equal((await (await turn()).offers[0].execute({})).error.code, 'MCP_UPSTREAM');
  assert.equal(handshakeFailures, 0);
  const info = (await f.call(path)).server;
  assert.ok(new Date(info.health.cooldownUntil) - Date.now() >= 55000);
  await f.call('/' + server.id + '/health', { revision: server.revision }, { status: 429 });
  const third = await turn();
  assert.equal((await third.offers[0].execute({})).error.code, 'MCP_COOLDOWN');
  assert.equal(sent, 2);
});

async function checkWirePause(t, statusCode) {
  const pauses = new Map(), release = [];
  let sent = 0;
  const f = await adminFixture(t, rpcFixture(async (_, options, { method }) => {
    const paused = pauses.get(method);
    if (method === 'tools/call') sent++;
    if (paused) {
      pauses.delete(method);
      paused.started.resolve();
      await paused.resume.promise;
    }
    if (method === 'tools/list') return rpcReply(options, { tools: [syntheticRead] });
    if (method !== 'tools/call') return rpcReply(options);
    if (paused) return rpcReply(options, { structuredContent: { available: true } });
    return rpcReply(options, {}, { statusCode, headers: { 'retry-after': '90' } });
  }));
  const { id } = await provision(f.call, { name: 'Synthetic', endpoint: syntheticEndpoint,
    limits: { healthIntervalSeconds: 900 } }, ['lookup']);
  const run = async () => (await f.store.mcp.turn(f.actor, randomUUID(), AbortSignal.timeout(5000))).offers[0].execute({});
  const pause = async (method, runOperation) => {
    const started = Promise.withResolvers(), resume = Promise.withResolvers();
    pauses.set(method, { started, resume });
    release.push(resume.resolve);
    const pending = runOperation();
    await Promise.race([started.promise, pending.then(() => assert.fail('operation did not reach ' + method))]);
    return { pending, resume: resume.resolve };
  };
  try {
    const older = await pause('tools/call', run);
    const queued = await pause('notifications/initialized', run);
    const scheduled = await pause('initialize', () => f.store.mcp.health.tick());
    const rate = statusCode === 429;
    assert.equal((await run()).error.code, rate ? 'MCP_RATE_LIMITED' : 'MCP_AUTH');
    const blocked = (await f.call('/' + id)).server.health;
    queued.resume();
    scheduled.resume();
    assert.equal((await queued.pending).error.code, rate ? 'MCP_COOLDOWN' : 'MCP_AUTH');
    await scheduled.pending;
    older.resume();
    assert.equal((await older.pending).ok, true);
    assert.equal(sent, 2);
    const health = (await f.call('/' + id)).server.health;
    if (rate) {
      assert.ok(new Date(blocked.cooldownUntil) - Date.now() > 80000);
      assert.equal(health.cooldownUntil, blocked.cooldownUntil);
    } else assert.equal(health.authBlocked, true);
    const { records } = await f.call('/' + id + '/metrics');
    assert.equal(records.find(record => record.kind === 'scheduled').outcome, rate ? 'cooldown' : 'auth_blocked');
  } finally {
    release.forEach(resume => resume());
  }
}

for (const statusCode of [429, 401]) {
  test(`MCP wire dispatch honors concurrent HTTP ${statusCode} and an older success preserves the pause`, t => checkWirePause(t, statusCode));
}

test('MCP applies the enabled offer limit atomically across servers and selection', async t => {
  const catalog = Array.from({ length: 40 }, (_, index) => descriptor('lookup_' + index));
  const f = await adminFixture(t, rpcFixture((_, options, { method }) =>
    rpcReply(options, method === 'tools/list' ? { tools: catalog } : undefined)));
  const first = await provision(f.call, { name: 'First', endpoint: syntheticEndpoint }, catalog.map(tool => tool.name), false);
  const second = await provision(f.call, { name: 'Second', endpoint: 'https://second.example.org/tools' },
    catalog.map(tool => tool.name), false);
  const activate = server => f.post('/api/mcp/' + server.id + '/status', { revision: server.revision, enabled: true }, f.admin);
  const results = await Promise.all([activate(first), activate(second)]);
  assert.deepEqual(results.map(response => response.status).sort(), [200, 422]);
  const refused = results[0].status === 422 ? 0 : 1;
  assert.equal((await results[refused].json()).code, 'MCP_TOOL_LIMIT');
  const path = '/' + [first, second][refused].id;
  const { revision, tools } = await f.call(path + '/tools');
  const selected = await f.call(path + '/tools/save', { revision, selections: tools.slice(0, 24).map(selectionFor) });
  const { server } = await f.call(path + '/status', { revision: selected.revision, enabled: true });
  const rejected = await f.call(path + '/tools/save', { revision: server.revision, selections: tools.slice(0, 25).map(selectionFor) }, { status: 422 });
  assert.equal(rejected.code, 'MCP_TOOL_LIMIT');
  const turn = await f.store.mcp.turn(f.actor, randomUUID(), AbortSignal.timeout(3000));
  assert.equal(turn.offers.length, 64);
  assert.equal((await f.call(path + '/tools')).revision, server.revision);
});

test('legacy Web delivers approved ordinary and MCP replies only in done', async t => {
  const model = createServer(async (req, res) => {
    const { messages, stream, tools } = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
    if (!stream) {
      const material = JSON.parse(messages.at(-1).content);
      return res.end(JSON.stringify({ choices: [{ message: { content: deliveryPacket(material) } }] }));
    }
    const used = messages.some(message => message.role === 'tool');
    const call = !used && messages.some(message => message.role === 'user' && message.content.includes('天气'));
    const delta = call ? { tool_calls: [{ index: 0, id: 'lookup', type: 'function',
      function: { name: tools.find(tool => tool.function.name.startsWith('mcp_')).function.name, arguments: '{}' } }] }
      : { content: used ? '杭州气温 7 °C。' : '你好。' };
    res.setHeader('Content-Type', 'text/event-stream');
    const frames = [{ delta }, { delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }];
    res.end(frames.map(frame => 'data: ' + JSON.stringify({ choices: [frame] }) + '\n\n').join('') + 'data: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => { model.closeAllConnections(); model.close(); });
  const forecast = { ...syntheticRead, name: 'get_weather_forecast' };
  const f = await adminFixture(t, rpcFixture((_, options, { method }) => rpcReply(options, method === 'tools/list'
    ? { tools: [forecast] } : method === 'tools/call' ? { structuredContent: { temperature: 7 } } : undefined)),
  { id: 'synthetic', base: 'http://127.0.0.1:' + model.address().port, model: 'fixture', protocol: 'chat', apiKey: 'synthetic-model' });
  await provision(f.call, { name: 'Weather', endpoint: syntheticEndpoint }, [forecast.name]);
  for (const [question, answer] of [['打个招呼。', '你好。'], ['查杭州天气。', '杭州气温 7 °C。']]) {
    const response = await f.request('/api/chat', { method: 'POST', body: { question, mode: 'model' }, cookie: f.user,
      headers: { Accept: 'application/x-ndjson' } });
    assert.equal(response.status, 200);
    const frames = (await response.text()).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(frames.filter(frame => ['delta', 'correction'].includes(frame.type)), []);
    assert.equal(frames.at(-1).type, 'done');
    assert.equal(frames.at(-1).answer, answer);
  }
  const requestId = randomUUID();
  const response = await f.request('/api/chat', {
    method: 'POST', cookie: f.user, headers: { Accept: 'application/x-ndjson; progress=1' },
    body: { lifecycle: 'durable', requestId, question: '查杭州天气。', mode: 'model' },
  });
  assert.equal(response.status, 200);
  const frames = (await response.text()).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(frames.filter(frame => ['delta', 'correction'].includes(frame.type)), []);
  const calls = frames.filter(frame => frame.step?.kind === 'external_tool');
  assert.deepEqual(calls.map(frame => frame.step.status), ['running', 'completed']);
  assert.equal(calls[0].step.id, calls[1].step.id);
  assert.ok(calls.every(frame => frame.step.displayHint === 'weather' && frame.step.displayLabel === '查询天气'));
  assert.doesNotMatch(JSON.stringify(calls), /get_weather_forecast|temperature|mcp_|杭州/u);
  assert.equal(frames.at(-1).answer, '杭州气温 7 °C。');
  const snapshot = await f.request(`/api/chat/requests/${requestId}`, { cookie: f.user });
  assert.ok((await snapshot.json()).request.progress.steps.some(step => step.id === calls[1].step.id && step.status === 'completed'));
});

const live = process.env.ECHO_TEST_LIVE_MCP === '1';
for (const protocol of ['chat', 'responses']) {
  test(`MCP Web completes Hangzhou weather through the ${protocol} provider format`, async t => {
    const model = createServer(async (req, res) => {
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
      res.setHeader('Content-Type', 'application/json');
      try { res.end(JSON.stringify(weatherModel(protocol, body))); }
      catch { res.writeHead(500).end('{}'); }
    }).listen(0, '127.0.0.1');
    await once(model, 'listening');
    t.after(() => { model.closeAllConnections(); model.close(); });
    const transport = live ? undefined : rpcFixture((url, options, { method, params }) => {
      if (method === 'tools/list') return rpcReply(options, { tools: url.hostname === 'mcp.exa.ai'
        ? [descriptor('web_search_exa')] : [...weatherNames.map(name => descriptor(name, true, weatherProperties)), syntheticWrite] });
      if (method !== 'tools/call') return rpcReply(options);
      assert.equal(url.hostname, 'weather.chukai.io');
      const result = params.name === 'geocode_location' ? { results: [{ name: 'Hangzhou', latitude: 30.29, longitude: 120.16 }] }
        : { timezone: 'Asia/Shanghai', current_weather: { temperature: 5.3 } };
      return rpcReply(options, { structuredContent: result }, { sse: true });
    });
    const f = await adminFixture(t, transport, {
      id: 'synthetic', base: 'http://127.0.0.1:' + model.address().port, model: 'fixture', protocol, apiKey: 'synthetic-model',
    });
    const stopTracing = await installTracing(() => openTraceStore(f.pool));
    t.after(stopTracing);
    const weather = await provision(f.call, { name: 'Weather', endpoint: weatherEndpoint,
      limits: { healthIntervalSeconds: 3600, healthDailyLimit: 24 } }, weatherNames);
    assert.equal(weather.limits.healthIntervalSeconds, 3600);
    assert.equal(weather.limits.healthDailyLimit, 24);
    const exaDraft = { name: 'Exa', endpoint: exaEndpoint };
    const probe = await f.call('/test', exaDraft);
    assert.ok(probe.tools.some(tool => tool.name === 'web_search_exa'));
    const { server: exa } = await f.call('/save', { ...exaDraft, draftId: probe.draftId, selections: [] });
    assert.equal(exa.enabled, false);
    assert.equal(exa.limits.healthIntervalSeconds, null);
    const response = await f.post('/api/chat', { question: '请查杭州实时天气。', mode: 'model' }, f.user);
    assert.equal(response.status, 200, await response.clone().text());
    assert.match((await response.json()).answer, /^杭州当前气温 -?\d+(\.\d+)? °C。$/u);
    const { records } = await f.call('/' + weather.id + '/metrics');
    assert.deepEqual(records, [{ kind: 'tool', outcome: 'ok', daily: 2, monthly: 2 }]);
    const trace = await f.pool.query("SELECT body_status FROM event WHERE tool LIKE 'mcp_%' AND stage='tool.result'");
    assert.deepEqual(trace.rows.map(row => row.body_status), ['not_captured', 'not_captured']);
    const privateBodies = await f.pool.query("SELECT count(*)::int AS matches FROM body WHERE content LIKE '%synthetic-model%'");
    assert.equal(privateBodies.rows[0].matches, 0);
  });
}
