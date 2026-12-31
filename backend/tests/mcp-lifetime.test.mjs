import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { adminLogin, loginCookie } from './account-fixtures.mjs';
import { adminFixture } from './mcp-admin-fixture.mjs';
import { rpcFixture, rpcReply } from './mcp-fixture.mjs';

const path = '/api/me/mcp';
const tool = { name: 'lookup', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } };

async function fixture(t) {
  const provider = { refreshes: [], sent: [] };
  const listener = createServer(async (req, res) => {
    const form = new URLSearchParams(Buffer.concat(await Array.fromAsync(req)).toString());
    res.setHeader('Content-Type', 'application/json');
    const renew = form.get('grant_type') === 'refresh_token';
    if (renew) {
      provider.refreshes.push(form.get('refresh_token'));
      await provider.pause?.();
      if (provider.failure === 'network') return res.destroy();
      if (provider.failure === 'temporarily_unavailable') return res.writeHead(400).end(JSON.stringify({ error: provider.failure }));
      if (provider.failure) return res.writeHead(provider.failure).end('private-provider-error');
      if (provider.reject) return res.writeHead(400).end('private-provider-error');
    }
    res.end(JSON.stringify({ token_type: 'Bearer', expires_in: 120, access_token: renew ? 'private-new' : 'private-original',
      refresh_token: provider.noRefresh ? undefined : renew ? 'private-rotated' : 'private-refresh' }));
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
  const f = await adminFixture(t, rpcFixture((url, options, { method }) => {
    if (method === 'tools/list') return rpcReply(options, { tools: [tool] });
    if (method !== 'tools/call') return rpcReply(options);
    provider.sent.push(options.headers.authorization);
    return rpcReply(options, { content: [{ type: 'text', text: 'ok' }] });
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
  const start = await (await change('oauth')).json();
  const state = new URL(start.authorizationUrl).searchParams.get('state');
  const result = await fetch(f.origin + path + '/oauth/finish?code=fixture&state=' + state, { redirect: 'manual', headers: { cookie: f.user } });
  assert.equal(result.headers.get('location'), '/?mcp=connected&mcpReturn=' + start.returnId);
  const saved = async () => (await f.pool.query('SELECT * FROM mcp_grants WHERE server_id=$1', [id])).rows[0];
  const expire = () => f.pool.query("UPDATE mcp_grants SET access_expires_at=now()-interval '1 second' WHERE server_id=$1", [id]);
  return { config: { ...config, id, revision }, saved, expire, change };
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
