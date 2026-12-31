import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { installTracing, openTraceStore, record, traced } from '../agent-trace.mjs';
import { adminLogin, loginCookie } from './account-fixtures.mjs';
import { adminFixture } from './mcp-admin-fixture.mjs';
import { rpcFixture, rpcReply } from './mcp-fixture.mjs';

const path = '/api/me/mcp';
const tool = { name: 'lookup', inputSchema: { type: 'object', properties: { id: { type: 'integer' } } }, annotations: { readOnlyHint: true } };

async function fixture(t) {
  const provider = { refreshes: [], sent: [] };
  const listener = createServer(async (req, res) => {
    const form = new URLSearchParams(Buffer.concat(await Array.fromAsync(req)).toString());
    res.setHeader('Content-Type', 'application/json');
    const renew = form.get('grant_type') === 'refresh_token';
    if (renew) {
      provider.refreshes.push(form.get('refresh_token'));
      await provider.pause?.();
      if (provider.failure === 'timeout') return;
      if (provider.failure === 'network') return res.destroy();
      if (provider.failure === 'temporarily_unavailable') return res.writeHead(400).end(JSON.stringify({ error: provider.failure }));
      if (provider.failure) return res.writeHead(provider.failure).end('private-provider-error');
      if (provider.reject) return res.writeHead(400).end('private-provider-error');
    }
    await provider.issue?.(renew);
    res.end(JSON.stringify({ token_type: 'Bearer', expires_in: provider.seconds ?? 120,
      access_token: renew ? provider.access ?? 'private-new' : 'private-original',
      refresh_token: provider.noRefresh ? undefined : renew ? provider.rotated ?? 'private-rotated' : 'private-refresh' }));
  }).listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const base = 'http://127.0.0.1:' + listener.address().port;
  const previous = process.env.ROBOT_MCP_TRUSTED_ENDPOINTS;
  process.env.ROBOT_MCP_TRUSTED_ENDPOINTS = JSON.stringify([base + '/token', base + '/authorize']);
  t.after(() => {
    listener.closeAllConnections();
    listener.close();
    if (previous === undefined) delete process.env.ROBOT_MCP_TRUSTED_ENDPOINTS;
    else process.env.ROBOT_MCP_TRUSTED_ENDPOINTS = previous;
  });
  const f = await adminFixture(t, rpcFixture(async (url, options, { method }) => {
    if (method === provider.rejectMethod && options.headers.authorization === 'Bearer private-original') {
      await provider.beforeRejection?.();
      return rpcReply(options, {}, { statusCode: 401 });
    }
    if (method === 'initialize' && provider.session) {
      return rpcReply(options, undefined, { headers: { 'mcp-session-id': provider.session } });
    }
    if (method === 'tools/list') {
      const tools = await provider.catalog?.(options.headers.authorization);
      return rpcReply(options, { tools: tools ?? [tool] });
    }
    if (method !== 'tools/call') return rpcReply(options);
    provider.sent.push(options.headers.authorization);
    if (provider.business) return provider.business(options);
    return rpcReply(options, provider.result ?? { content: [{ type: 'text', text: 'ok' }] });
  }));
  const oauth = { authorizationEndpoint: base + '/authorize', tokenEndpoint: base + '/token', clientId: 'fixture',
    redirectUri: f.origin + path + '/oauth/callback' };
  const list = async (cookie = f.user) => {
    const response = await f.request(path, { cookie });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.doesNotMatch(JSON.stringify(body), /private-|refresh_secret|grant_id/u);
    return body.servers;
  };
  return { ...f, provider, oauth, list };
}

async function authorize(f, name, oauthHours) {
  const config = { name, endpoint: 'https://mcp.example.org/' + name, oauth: f.oauth, oauthHours };
  const draft = await f.call('/test', config);
  assert.equal(draft.oauthHours, oauthHours ?? 720);
  const selections = draft.tools.map(({ name, fingerprint }) => ({ name, fingerprint, personal: true }));
  const { server } = await f.call('/save', { ...config, selections, draftId: draft.draftId });
  assert.equal(server.oauthHours, oauthHours ?? 720);
  const { id } = server;
  const { revision } = (await f.call('/' + id + '/status', { revision: server.revision, enabled: true })).server;
  const change = (action, data) => f.post(path + '/' + id + '/' + action, { revision, accountId: f.userId, ...data }, f.user);
  await exchange(f, change, 'connected');
  const saved = async () => (await f.pool.query('SELECT * FROM mcp_grants WHERE server_id=$1', [id])).rows[0];
  const expire = () => f.pool.query("UPDATE mcp_grants SET access_expires_at=now()-interval '1 second' WHERE server_id=$1", [id]);
  return { config: { ...config, id, revision }, saved, expire, change };
}

async function exchange(f, change, expected) {
  const start = await (await change('oauth')).json();
  const state = new URL(start.authorizationUrl).searchParams.get('state');
  const result = await fetch(f.origin + path + '/oauth/finish?code=fixture&state=' + state, { redirect: 'manual', headers: { cookie: f.user } });
  assert.equal(result.headers.get('location'), '/?mcp=' + expected + '&mcpReturn=' + start.returnId);
}

test('independent OAuth deadlines survive policy edits, web sign-out and serialized access token rotation', async t => {
  const f = await fixture(t);
  const settings = await f.call();
  assert.equal(settings.defaultOAuthHours, 720);
  assert.deepEqual(settings.oauthHourOptions.map(option => option.hours), [24, 72, 168, 336, 720]);
  const crm = await authorize(f, 'crm', 24);
  const other = await authorize(f, 'other');
  const before = await crm.saved(), untouched = await other.saved();
  assert.ok(before.refresh_secret);
  assert.doesNotMatch(JSON.stringify(before), /private-/u);
  for (const [grant, days] of [[before, 1], [untouched, 30]]) {
    const elapsed = grant.expires_at - grant.access_expires_at - days * 86400000 + 120000;
    assert.ok(elapsed >= 0 && elapsed < 10000);
  }
  await f.call('/save', { ...crm.config, oauthHours: '72' }, { status: 422 });
  const { server } = await f.call('/save', { ...crm.config, oauthHours: 72 });
  assert.equal(server.enabled, true);
  assert.equal((await f.call('/' + server.id)).server.oauthHours, 72);
  await crm.expire();
  const [listed, turn] = await Promise.all([f.list(), f.store.mcp.turn(f.actor, randomUUID(), AbortSignal.timeout(8000))]);
  t.after(turn.close);
  assert.ok(listed.every(row => row.connected));
  assert.deepEqual(f.provider.refreshes, ['private-refresh']);
  assert.equal((await crm.saved()).grant_id, before.grant_id);
  assert.notEqual((await crm.saved()).secret, before.secret);
  await crm.expire();
  for (const offer of turn.offers) await offer.execute({});
  assert.deepEqual(f.provider.sent.sort(), ['Bearer private-new', 'Bearer private-original']);
  assert.deepEqual(f.provider.refreshes, ['private-refresh', 'private-rotated']);
  assert.equal((await f.post('/api/admin/users/' + f.userId + '/sign-out', { confirmed: true }, f.admin)).status, 200);
  const cookie = await loginCookie(f.origin, { ...adminLogin, email: 'mcp-user@example.test' });
  assert.ok((await f.list(cookie)).every(row => row.connected));
  assert.deepEqual((await crm.saved()).expires_at, before.expires_at);
  assert.deepEqual(await other.saved(), untouched);
  await f.pool.query('UPDATE mcp_grants SET expires_at=now() WHERE server_id=$1', [server.id]);
  await crm.expire();
  assert.equal((await f.list(cookie)).find(row => row.id === server.id).connected, false);
  assert.equal(f.provider.refreshes.length, 2);
});

test('rejected renewal and missing refresh require reconnect without retrying or changing manual tokens', async t => {
  const f = await fixture(t);
  const crm = await authorize(f, 'crm', 72);
  f.provider.noRefresh = true;
  const other = await authorize(f, 'other', 336);
  await crm.expire();
  await other.expire();
  f.provider.reject = true;
  assert.equal(await f.store.mcp.turn(f.actor, randomUUID(), t.signal), undefined);
  assert.ok((await f.list()).every(row => !row.connected));
  assert.deepEqual(f.provider.refreshes, ['private-refresh']);
  assert.equal((await crm.change('connect', { secret: 'private-manual' })).status, 200);
  const manual = await crm.saved();
  assert.deepEqual([manual.expires_at, manual.access_expires_at, manual.refresh_secret], [null, null, null]);
});

test('retryable OAuth outages preserve the grant and return a safe retry response until recovery', async t => {
  const f = await fixture(t);
  const crm = await authorize(f, 'crm', 24);
  await crm.expire();
  const saved = await crm.saved();
  const failures = [503, 429, 408, 'network', 'temporarily_unavailable'];
  for (const status of failures) {
    f.provider.failure = status;
    const response = await f.request(path, { cookie: f.user });
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.equal(body.code, 'MCP_OAUTH_RETRY');
    assert.equal(body.retryable, true);
    assert.doesNotMatch(JSON.stringify(body), /private-|refresh_secret|grant_id/u);
    assert.deepEqual(await crm.saved(), saved);
  }
  f.provider.failure = undefined;
  const [server] = await f.list();
  assert.equal(server.connected, true);
  assert.deepEqual(f.provider.refreshes, Array(failures.length + 1).fill('private-refresh'));
  assert.equal((await crm.saved()).grant_id, saved.grant_id);
  assert.deepEqual((await crm.saved()).expires_at, saved.expires_at);
});

test('a delayed refresh cannot overwrite a replacement grant', { timeout: 20000 }, async t => {
  const f = await fixture(t);
  const crm = await authorize(f, 'crm', 168);
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  f.provider.pause = () => {
    started.resolve();
    return finish.promise;
  };
  await crm.expire();
  const pending = f.list();
  await Promise.race([started.promise, pending.then(() => assert.fail('Missing refresh request'))]);
  try {
    assert.equal((await crm.change('connect', { secret: 'private-replacement' })).status, 200);
    const newer = await crm.saved();
    finish.resolve();
    await pending;
    assert.deepEqual(await crm.saved(), newer);
  } finally {
    finish.resolve();
  }
});

async function openRead(t, f, signal = t.signal) {
  const turn = await f.store.mcp.turn(f.actor, randomUUID(), signal);
  t.after(turn.close);
  return turn.offers[0];
}

test('nonrenewable access ends at the earlier deadline and a manual bearer keeps its literal value and expiry', async t => {
  const f = await fixture(t);
  f.provider.noRefresh = true;
  const crm = await authorize(f, 'crm', 24);
  const short = await crm.saved();
  assert.ok(short.access_expires_at < short.expires_at);
  assert.equal((await f.list())[0].expiresAt, short.access_expires_at.toISOString());
  f.provider.seconds = 48 * 3600;
  await exchange(f, crm.change, 'connected');
  const long = await crm.saved();
  assert.ok(long.access_expires_at > long.expires_at);
  assert.equal((await f.list())[0].expiresAt, long.expires_at.toISOString());
  const secret = JSON.stringify({ access_token: 'private-literal', refresh_token: 'private-unused', token_type: 'Bearer', expires_in: 60 });
  const expiresAt = new Date(Date.now() + 72 * 3600000).toISOString();
  assert.equal((await crm.change('connect', { secret, expiresAt })).status, 200);
  assert.equal((await f.list())[0].expiresAt, expiresAt);
  assert.ok((await (await openRead(t, f)).execute({})).ok);
  assert.deepEqual(f.provider.sent, ['Bearer ' + secret]);
  assert.deepEqual(f.provider.refreshes, []);
});

test('later renewals reuse the rotated refresh token when omitted without extending the original grant', async t => {
  const f = await fixture(t);
  const crm = await authorize(f, 'crm', 24);
  const original = await crm.saved();
  for (let index = 1; index <= 3; index++) {
    f.provider.noRefresh = index > 1;
    f.provider.access = 'private-access-' + index;
    await crm.expire();
    assert.ok((await (await openRead(t, f)).execute({ id: index })).ok);
    const current = await crm.saved();
    assert.equal(current.grant_id, original.grant_id);
    assert.deepEqual(current.expires_at, original.expires_at);
    assert.ok(current.refresh_secret);
  }
  assert.deepEqual(f.provider.refreshes, ['private-refresh', 'private-rotated', 'private-rotated']);
  assert.deepEqual(f.provider.sent, ['Bearer private-access-1', 'Bearer private-access-2', 'Bearer private-access-3']);
});

test('personal refresh timeout keeps an idempotent read unsubmitted and preserves shared health', { timeout: 20000 }, async t => {
  const f = await fixture(t);
  f.provider.catalog = () => [{ ...tool, annotations: { ...tool.annotations, idempotentHint: true } }];
  const crm = await authorize(f, 'crm', 24);
  const { id } = crm.config;
  await f.pool.query('UPDATE mcp_servers SET execution_ms=1000 WHERE id=$1', [id]);
  const read = await openRead(t, f);
  await crm.expire();
  const grant = await crm.saved();
  const health = async () => (await f.pool.query('SELECT * FROM mcp_health WHERE server_id=$1', [id])).rows;
  const before = await health();
  f.provider.failure = 'timeout';
  assert.equal((await read.execute({ id: 1 })).error.code, 'MCP_UNAVAILABLE');
  assert.deepEqual(f.provider.refreshes, ['private-refresh']);
  assert.deepEqual(f.provider.sent, []);
  const calls = await f.pool.query("SELECT dispatched,outcome FROM mcp_calls WHERE server_id=$1 AND kind='tool'", [id]);
  assert.deepEqual(calls.rows, [{ dispatched: false, outcome: 'unavailable' }]);
  assert.deepEqual(await health(), before);
  assert.deepEqual(await crm.saved(), grant);
  f.provider.failure = undefined;
  assert.ok((await (await openRead(t, f)).execute({ id: 1 })).ok);
  assert.deepEqual(f.provider.refreshes, ['private-refresh', 'private-refresh']);
  assert.deepEqual(f.provider.sent, ['Bearer private-new']);
});

test('an expired nonrenewable exchange fails without replacing a working connection', async t => {
  const f = await fixture(t);
  const crm = await authorize(f, 'crm');
  const saved = await crm.saved();
  f.provider.noRefresh = true;
  f.provider.seconds = 1;
  f.provider.issue = () => delay(1100);
  await exchange(f, crm.change, 'failed');
  assert.deepEqual(await crm.saved(), saved);
  assert.ok((await (await openRead(t, f)).execute({})).ok);
});

for (const method of ['initialize', 'notifications/initialized', 'tools/list']) {
  test('401 during ' + method + ' renews only proven expiry and still rejects live access', async t => {
    const f = await fixture(t);
    const crm = await authorize(f, 'crm');
    f.provider.rejectMethod = method;
    f.provider.session = 'private-old-session';
    f.provider.beforeRejection = async () => {
      f.provider.session = 'private-new-session';
      await crm.expire();
    };
    const sessions = method === 'initialize' ? ['private-new-session'] : ['private-old-session', 'private-new-session'];
    f.provider.result = { structuredContent: { sessions } };
    const result = await (await openRead(t, f)).execute({});
    assert.deepEqual(result.data.value.sessions, sessions.map(() => '[已隐藏]'));
    await exchange(f, crm.change, 'connected');
    f.provider.beforeRejection = undefined;
    assert.equal((await (await openRead(t, f)).execute({})).error.code, 'MCP_AUTH');
    assert.equal((await f.list())[0].connected, false);
    assert.deepEqual(f.provider.refreshes, ['private-refresh']);
    assert.deepEqual(f.provider.sent, ['Bearer private-new']);
  });
}

test('a late 401 cannot invalidate rotated access or replay the original call', async t => {
  const f = await fixture(t);
  const crm = await authorize(f, 'crm');
  const original = await crm.saved();
  f.provider.business = async options => {
    await crm.expire();
    await f.list();
    return rpcReply(options, {}, { statusCode: 401 });
  };
  assert.equal((await (await openRead(t, f)).execute({})).error.code, 'MCP_AUTH');
  f.provider.business = undefined;
  assert.equal((await crm.saved()).grant_id, original.grant_id);
  assert.ok((await (await openRead(t, f)).execute({})).ok);
  assert.deepEqual(f.provider.sent, ['Bearer private-original', 'Bearer private-new']);
  assert.deepEqual(f.provider.refreshes, ['private-refresh']);
});

for (const change of ['revoke', 'expire']) {
  test('queued personal read cannot dispatch after ' + change, { timeout: 15000 }, async t => {
    const f = await fixture(t);
    const crm = await authorize(f, 'crm');
    const read = await openRead(t, f);
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    f.provider.business = async options => {
      started.resolve();
      await release.promise;
      return rpcReply(options, { structuredContent: { ok: true } });
    };
    const first = read.execute({ id: 1 });
    let queued;
    try {
      await Promise.race([started.promise, first.then(() => assert.fail('first call never submitted'))]);
      queued = read.execute({ id: 2 });
      const pending = () => f.pool.query("SELECT id FROM mcp_calls WHERE kind='tool' AND outcome IS NULL");
      for (let i = 0; i < 100 && (await pending()).rowCount < 2; i++) await delay(10);
      assert.equal((await pending()).rowCount, 2);
      if (change === 'revoke') assert.equal((await crm.change('revoke')).status, 200);
      else await f.pool.query('UPDATE mcp_grants SET expires_at=now()');
    } finally {
      release.resolve();
      await first;
    }
    assert.equal((await queued).error.code, 'MCP_REVOKED');
    assert.deepEqual(f.provider.sent, ['Bearer private-original']);
    assert.deepEqual(f.provider.refreshes, []);
    const calls = await f.pool.query("SELECT dispatched FROM mcp_calls WHERE kind='tool' ORDER BY id");
    assert.deepEqual(calls.rows, [{ dispatched: true }, { dispatched: false }]);
  });
}

test('provider latency counts against access on exchange and renewal without extending the grant', async t => {
  const f = await fixture(t);
  const starts = [];
  f.provider.issue = async () => {
    starts.push((await f.pool.query('SELECT clock_timestamp() AS start')).rows[0].start);
    await delay(100);
  };
  const crm = await authorize(f, 'crm', 24);
  const first = await crm.saved();
  assert.ok(first.access_expires_at - starts[0] <= 120000);
  await crm.expire();
  assert.ok((await f.list())[0].connected);
  const renewed = await crm.saved();
  assert.ok(renewed.access_expires_at - starts[1] <= 120000);
  assert.deepEqual(renewed.expires_at, first.expires_at);
});

test('catalog expiry rotates once, checks the new catalog and protects both token pairs in results and traces', async t => {
  const f = await fixture(t);
  const crm = await authorize(f, 'crm');
  const catalogs = [];
  f.provider.catalog = async auth => {
    catalogs.push(auth);
    if (catalogs.length === 1) await crm.expire();
  };
  f.provider.pause = () => delay(350);
  f.provider.rotated = '123456789';
  f.provider.session = 'private-new-session';
  const values = ['private-original', 'private-refresh', 'private-new', '123456789', 123456789, f.provider.session, 7];
  const nested = [{ ['key-' + f.provider.session]: 7, '123456789': 'hidden', password: 'hidden', count: 11 }];
  f.provider.result = { structuredContent: { values } };
  t.after(await installTracing(() => openTraceStore(f.pool)));
  await traced('web', 'fixture', null, async () => {
    const result = await (await openRead(t, f)).execute({});
    assert.deepEqual(result.data.value.values, [...Array(6).fill('[已隐藏]'), 7]);
    await record('tool.result', 'ok', { value: 123456789, input_tokens: 7, nested }, { values, nested });
  });
  const { rows: [event] } = await f.pool.query("SELECT detail,content FROM event JOIN body USING(id) WHERE stage='tool.result'");
  assert.equal(JSON.parse(event.detail).value, '[redacted]');
  assert.equal(JSON.parse(event.detail).input_tokens, 7);
  assert.deepEqual(JSON.parse(event.content).values, [...Array(6).fill('[redacted]'), 7]);
  for (const json of [event.detail, event.content]) {
    assert.doesNotMatch(json, /private-|123456789/u);
    assert.deepEqual(JSON.parse(json).nested, [{ password: '[redacted]', count: 11 }]);
  }
  assert.deepEqual(catalogs, ['Bearer private-original', 'Bearer private-new']);
  assert.deepEqual(f.provider.refreshes, ['private-refresh']);
  assert.deepEqual(f.provider.sent, ['Bearer private-new']);
});

for (const change of ['fingerprint', 'revoke', 'expire', 'cancel', 'outage', 'reject']) {
  test('no business submission during preflight rotation after ' + change, async t => {
    const f = await fixture(t);
    const crm = await authorize(f, 'crm');
    const controller = new AbortController();
    const read = await openRead(t, f, controller.signal);
    f.provider.catalog = async auth => {
      if (auth === 'Bearer private-original') await crm.expire();
      else if (change === 'fingerprint') return [{ ...tool, description: 'changed' }];
    };
    f.provider.pause = async () => {
      if (change === 'revoke') await crm.change('revoke');
      if (change === 'expire') await f.pool.query('UPDATE mcp_grants SET expires_at=now()');
      if (change === 'cancel') controller.abort();
      if (change === 'outage') f.provider.failure = 503;
      if (change === 'reject') f.provider.reject = true;
    };
    assert.equal((await read.execute({})).ok, false);
    assert.deepEqual(f.provider.sent, []);
    assert.deepEqual(f.provider.refreshes, ['private-refresh']);
    assert.deepEqual((await f.pool.query("SELECT dispatched FROM mcp_calls WHERE kind='tool'")).rows, [{ dispatched: false }]);
    f.provider.pause = f.provider.failure = f.provider.catalog = undefined;
    if (change === 'cancel') await crm.expire();
    assert.equal((await f.list())[0].connected, !['revoke', 'expire', 'reject'].includes(change));
    if (change === 'cancel') assert.equal(f.provider.refreshes[1], 'private-rotated');
  });
}
