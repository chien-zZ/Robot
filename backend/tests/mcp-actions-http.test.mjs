import { deliveryPacket } from './review-packets.mjs';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { installTracing, openTraceStore } from '../agent-trace.mjs';
import { approvedOffers, reserveMcp } from '../mcp-dispatch.mjs';
import { settleMcp } from '../mcp-health.mjs';
import { catalogSnapshot } from '../mcp-store.mjs';
import { adminFixture } from './mcp-admin-fixture.mjs';
import { packet } from './knowledge-handoff-fixture.mjs';
import { frames } from './web-answer-delivery-fixture.mjs';

const schema = (...fields) => ({ type: 'object', additionalProperties: false, required: fields,
  properties: Object.fromEntries(fields.map(field => [field, { type: 'string' }])) });
const change = schema('item', 'revision', 'label');
const read = { name: 'locate', inputSchema: schema('key'), annotations: { readOnlyHint: true }, outputSchema: schema('item', 'revision') };
const write = { name: 'assign_label', inputSchema: change, description: '设置标签', annotations: { readOnlyHint: false, destructiveHint: false } };
const helpers = { preview: 'inspect_change', receipt: 'verify_change' };
const enhanced = [{ ...write, _meta: { 'lab.example/action': helpers } },
  { ...read, name: helpers.preview, inputSchema: change, outputSchema: schema('target', 'impact', 'version') },
  { ...read, name: helpers.receipt, inputSchema: schema('operationId'), outputSchema: { ...schema('operationId'), additionalProperties: true } }];
const secret = 'test-user-only';
const other = 'test-second-only';
const bearer = 'Bearer ' + secret;
const connections = '/api/me/mcp';
const endpoint = id => '/api/chat/requests/' + id + '/action';
const approve = action => ({ actionId: action.id, expectedVersion: action.version, eventId: randomUUID(), decision: 'approve' });

async function service(t, profile) {
  const state = { revision: 'one', calls: [], writes: [], catalog: [read, ...profile ? enhanced : [write]] };
  const server = createServer(async (req, res) => {
    const body = Buffer.concat(await Array.fromAsync(req)).toString();
    res.setHeader('content-type', 'application/json');
    if (req.url === '/token') {
      state.exchange = new URLSearchParams(body);
      if (state.exchange.get('code') === 'bad') return res.writeHead(400).end('upstream-secret');
      return res.end(JSON.stringify({ access_token: state.access ?? other, token_type: 'Bearer', expires_in: 120,
        mcp_account: state.account, refresh_token: 'refresh-private' }));
    }
    const { method, id, params } = JSON.parse(body);
    const reply = result => res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    if (req.headers.authorization === bearer && method === state.rejectMethod) {
      if (state.rejectStatus === 200) return reply({ isError: true, content: [] });
      return res.writeHead(state.rejectStatus).end();
    }
    if (method === 'initialize') return reply({ protocolVersion: '2025-11-25' });
    if (method === 'notifications/initialized') return res.writeHead(202).end();
    if (method === 'tools/list') return reply({ tools: req.headers.authorization === bearer && state.personalCatalog || state.catalog });
    state.calls.push({ params, auth: req.headers.authorization });
    const respond = structuredContent => reply({ structuredContent });
    if (params.name === read.name) {
      const item = req.headers.authorization === bearer ? params.arguments.key : 'Y';
      return respond({ item, revision: state.versions?.[item] ?? state.revision });
    }
    if (params.name === helpers.preview) return respond({ target: '物品 X', impact: '更新标签', version: state.revision });
    if (params.name === helpers.receipt) {
      return respond({ operationId: state.wrong ? randomUUID() : state.writes.at(-1)?.operationId, status: 'completed', ...state.receipt });
    }
    const operationId = params._meta?.['lab.example/operationId'];
    state.writes.push({ args: params.arguments, operationId });
    if (state.versions) state.versions[params.arguments.item] = 'two';
    if (state.lose) return res.destroy();
    return respond({ operationId, label: params.arguments.label, ...(profile && { status: state.writeStatus ?? 'completed' }) });
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const previous = process.env.ROBOT_MCP_TRUSTED_ENDPOINTS;
  process.env.ROBOT_MCP_TRUSTED_ENDPOINTS = JSON.stringify(['/mcp', '/authorize', '/token'].map(path => origin + path));
  t.after(() => {
    server.closeAllConnections();
    server.close();
    if (previous === undefined) delete process.env.ROBOT_MCP_TRUSTED_ENDPOINTS;
    else process.env.ROBOT_MCP_TRUSTED_ENDPOINTS = previous;
  });
  return Object.assign(state, { origin });
}

function scripted(t, offers, upstream) {
  const http = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (!String(url).startsWith('https://scripted.invalid/')) return http(url, options);
    const body = JSON.parse(options.body);
    assert.doesNotMatch(options.body, /test-user-only|test-second-only|test-service-only|lab.example\/operationId/u);
    const stream = Boolean(body.stream);
    if (body.messages.at(-1).role === 'tool') return packet('chat', '已查到记录。', [], { stream });
    if (body.tools?.length) {
      if (upstream.legacy) return packet('chat', '', [{ id: 'read', name: offers.locate, args: JSON.stringify({ key: 'X' }) }], { stream });
      const names = body.tools.map(tool => tool.function.name);
      assert.ok(names.includes(offers.locate));
      assert.ok(!names.includes(offers.assign_label));
      assert.ok(body.messages[0].content.includes(offers.assign_label));
      const from = key => ({ source: 'result', ref: 'source', path: [key] });
      const plan = { mode: 'execute', goal: '查找并设置标签', missing: [], steps: [
        { id: 'source', goal: '查找物品', inputs: [], dependsOn: [], criterion: '取得编号', capability: offers.locate,
          arguments: { key: { source: 'literal', value: 'X' } } },
        { id: 'edit', goal: '设置标签', inputs: [], dependsOn: ['source'], criterion: '核对回执', capability: offers.assign_label,
          arguments: { item: from('item'), revision: from('revision'), label: { source: 'literal', value: 'blue' } } },
      ] };
      if (upstream.versions) {
        const [lookup, edit] = structuredClone(plan.steps);
        lookup.id = 'other';
        lookup.arguments.key.value = 'Z';
        edit.id = 'another';
        edit.dependsOn = ['other'];
        edit.arguments.item.ref = edit.arguments.revision.ref = 'other';
        plan.steps.push(lookup, edit);
      }
      return packet('chat', '', [{ id: 'proposal', name: 'propose_task', args: JSON.stringify(plan) }]);
    }
    const input = JSON.parse(body.messages.at(-1).content);
    if (input.phase === 'select') return packet('chat', '{}', [], { stream: false });
    const answer = input.executionRequest ? 'EXECUTE' : input.draft ? deliveryPacket(input) : '已设置标签。';
    return packet('chat', answer, [], { stream: false });
  });
}

async function setup(t, profile = false) {
  const upstream = await service(t, profile);
  const web = await adminFixture(t, undefined, { id: 'synthetic', base: 'https://scripted.invalid', protocol: 'chat', model: 'fixture' });
  const origin = upstream.origin;
  const config = { name: '物品', endpoint: origin + '/mcp', auth: { mode: 'bearer', secret: 'test-service-only' },
    oauth: { clientId: 'synthetic', authorizationEndpoint: origin + '/authorize', tokenEndpoint: origin + '/token',
      redirectUri: web.origin + connections + '/oauth/callback' } };
  const draft = await web.call('/test', config);
  const selections = draft.tools.map(({ name, fingerprint }) => ({ name, fingerprint, personal: true,
    ...name === write.name ? { access: 'write', risk: 'R1' } : { access: 'read' } }));
  const save = { ...config, selections, draftId: draft.draftId };
  await web.call('/save', { ...save, selections: [{ ...selections[1], risk: 'R3' }] }, { status: 422 });
  const { server } = await web.call('/save', save);
  assert.equal(server.enabled, false);
  const path = '/' + server.id;
  const enabled = await web.call(path + '/status', { revision: server.revision, enabled: true });
  const { revision } = enabled.server;
  const { tools } = await web.call(path + '/tools');
  scripted(t, Object.fromEntries(tools.map(tool => [tool.name, tool.modelName])), upstream);
  const connect = (action, fields, cookie = web.user) => web.post(connections + path + '/' + action,
    { revision, accountId: cookie === web.user ? web.userId : web.adminId, ...fields }, cookie);
  assert.equal(await web.store.mcp.turn(web.actor, randomUUID(), AbortSignal.timeout(5000)), undefined);
  assert.equal((await connect('connect', { secret })).status, 200);
  const stream = async (path, body) => {
    const response = await web.request(path, { method: 'POST', body, cookie: web.user, headers: { accept: 'application/x-ndjson; progress=1' } });
    return (await Array.fromAsync(frames(response))).at(-1);
  };
  const propose = async () => {
    const result = await stream('/api/chat', { lifecycle: 'durable', mode: 'model', requestId: randomUUID(), question: '查找 X 并将标签设为 blue。' });
    assert.equal(result.type, 'done', JSON.stringify(result));
    assert.equal(result.action.status, 'pending');
    [upstream.firstReference] = result.answer.match(/确认单 [A-R]{8}-1/u);
    assert.deepEqual(result.action.arguments, { item: 'X', revision: 'one', label: 'blue' });
    return result.action;
  };
  const status = async path => (await (await web.request(path, { cookie: web.user })).json()).action.status;
  return { ...web, connect, upstream, propose, status, stream, path, revision, tools };
}

test('standard unknown service binds a typed read to one individually approved mutation', async t => {
  const f = await setup(t);
  await authorize(f, f.user, firstAccount);
  const action = await f.propose();
  const path = endpoint(action.requestId);
  assert.match(action.target, /"item":"X"/u);
  assert.match(action.impact, /"label":"blue"/u);
  assert.equal((await f.request(path, { cookie: f.admin })).status, 404);
  assert.equal((await f.post(path, approve(action), f.admin)).status, 404);
  assert.equal((await f.post(path, { ...approve(action), arguments: {} }, f.user)).status, 422);
  await f.pool.query('UPDATE mcp_grants SET access_expires_at=now() WHERE account_id=$1', [f.userId]);
  assert.equal(await f.status(path), 'pending');
  await f.pool.query('UPDATE mcp_grants SET access_expires_at=now() WHERE account_id=$1', [f.userId]);
  assert.equal(f.upstream.writes.length, 0);
  const result = await f.stream(path, approve(action));
  assert.equal(result.type, 'done', JSON.stringify(result));
  assert.ok(result.answer.includes(f.upstream.firstReference));
  assert.match(result.answer, /第 1 项.*assign_label.*尚无可核实的完成回执/u);
  assert.doesNotMatch(result.answer, /blue|已设置标签|操作成功/u);
  assert.equal(await f.status(path), 'completed');
  assert.equal((await f.post(path, approve(action), f.user)).status, 409);
  assert.deepEqual(f.upstream.writes, [{ args: action.arguments, operationId: undefined }]);
  assert.ok(f.upstream.calls.every(call => call.auth === bearer));
  assert.equal(f.upstream.calls.filter(call => call.params.name === read.name).length, 2);
});

test('a new read version, a decline, or personal revocation prevents dispatch', async t => {
  const f = await setup(t);
  const first = await f.propose();
  f.upstream.revision = 'two';
  assert.equal((await f.stream(endpoint(first.requestId), approve(first))).type, 'error');
  f.upstream.revision = 'one';
  const declined = await f.propose();
  await f.post(endpoint(declined.requestId), { ...approve(declined), decision: 'decline' }, f.user);
  assert.equal(await f.status(endpoint(declined.requestId)), 'declined');
  const pending = await f.propose();
  assert.equal((await f.connect('revoke')).status, 200);
  assert.equal(await f.status(endpoint(pending.requestId)), 'stale');
  assert.equal((await f.post(endpoint(pending.requestId), approve(pending), f.user)).status, 409);
  assert.equal(f.upstream.writes.length, 0);
});

for (const profile of [false, true]) {
  test('lost reply never replays and only a corresponding approved receipt settles, enhanced=' + profile, async t => {
    const f = await setup(t, profile);
    const action = await f.propose();
    const path = endpoint(action.requestId);
    if (profile) assert.equal(action.target, '物品 X');
    f.upstream.lose = true;
    f.upstream.wrong = true;
    assert.equal((await f.stream(path, approve(action))).type, 'error');
    assert.equal(await f.status(path), 'reconciliation');
    f.upstream.wrong = false;
    if (profile) {
      await f.call(f.path + '/refresh', { revision: f.revision });
      for (const receipt of [{ status: undefined }, { status: 'unknown' }, { status: 'pending' }, { status: 'failed' }, { success: false }]) {
        f.upstream.receipt = receipt;
        assert.equal(await f.status(path), 'reconciliation');
      }
      f.upstream.receipt = {};
    }
    assert.equal(await f.status(path), profile ? 'completed' : 'reconciliation');
    assert.equal((await f.post(path, approve(action), f.user)).status, 409);
    assert.deepEqual(f.upstream.writes, [{ args: action.arguments, operationId: profile ? action.id : undefined }]);
    assert.ok(f.upstream.calls.filter(call => call.params.name !== write.name).every(call => !call.params._meta));
  });
}

test('personal discovery binds the list to the session even for headerless clients', async t => {
  const f = await setup(t);
  const list = (cookie, expected) => f.request(connections, {
    cookie, headers: expected === undefined ? {} : { 'X-Expected-Account-Id': expected },
  });
  assert.equal((await list(undefined, f.userId)).status, 401);
  for (const [cookie, accountId, connected] of [[f.user, f.userId, true], [f.admin, f.adminId, false]]) {
    for (const expected of [undefined, accountId]) {
      const response = await list(cookie, expected);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await response.json(), { accountId, servers: [
        { id: f.path.slice(1), name: '物品', revision: f.revision, connected, expiresAt: null, oauth: true },
      ] });
    }
  }
  for (const [expected, status] of [['', 422], ['invalid', 422], [f.userId + ', ' + f.adminId, 422], [f.adminId, 409]]) {
    const response = await list(f.user, expected);
    assert.equal(response.status, status);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await response.json();
    assert.ok(!Object.hasOwn(body, 'servers') && !Object.hasOwn(body, 'accountId'));
    assert.ok(!JSON.stringify(body).includes(f.userId));
  }
});

async function oauthAttempt(f, cookie) {
  const start = await f.connect('oauth', {}, cookie);
  assert.equal(start.status, 200);
  const { authorizationUrl, returnId } = await start.json();
  const parameters = new URL(authorizationUrl).searchParams;
  const state = parameters.get('state');
  assert.ok(state);
  assert.match(returnId, /^[A-Za-z0-9_-]{43}$/u);
  assert.ok(!authorizationUrl.includes(returnId));
  return { parameters, state, returnId };
}

async function navigate(f, path, cookie, location) {
  const response = await fetch(f.origin + path, { redirect: 'manual', headers: { cookie, accept: 'text/html' } });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), location);
  assert.equal(await response.text(), '');
}

async function callbackTarget(f, query) {
  const bridge = await f.request(connections + '/oauth/callback?' + query + '&error_description=upstream-secret&next=https://example.invalid&mcpReturn=forged');
  assert.equal(bridge.status, 200);
  const html = await bridge.text();
  assert.doesNotMatch(html, /upstream-secret|example\.invalid|forged/u);
  const target = html.match(/content="0;url=([^"]+)"/u)[1].replaceAll('&amp;', '&');
  assert.equal(target, connections + '/oauth/finish?' + query);
  return target;
}

test('OAuth PKCE state is one-use, user bound and isolated from a second personal token', async t => {
  const f = await setup(t);
  const { parameters, state, returnId } = await oauthAttempt(f, f.admin);
  const target = await callbackTarget(f, 'code=fixture&state=' + state);
  const callback = target + '&mcpReturn=forged&next=https://example.invalid';
  const finish = cookie => fetch(f.origin + callback, { redirect: 'manual', headers: { cookie } });
  assert.equal((await finish(f.user)).status, 409);
  await navigate(f, callback, f.user, '/?mcp=failed');
  await navigate(f, callback, f.admin, '/?mcp=connected&mcpReturn=' + returnId);
  assert.equal((await finish(f.admin)).status, 409);
  await navigate(f, callback, f.admin, '/?mcp=failed');
  const verifier = f.upstream.exchange.get('code_verifier');
  assert.equal(createHash('sha256').update(verifier).digest('base64url'), parameters.get('code_challenge'));
  const readAs = async id => {
    const turn = await f.store.mcp.turn({ ...f.actor, id }, randomUUID(), AbortSignal.timeout(5000));
    t.after(turn.close);
    const offer = turn.offers.find(item => item.effect === 'read');
    return (await offer.execute({ key: 'X' })).data.value.item;
  };
  assert.deepEqual(await Promise.all([readAs(f.userId), readAs(f.adminId)]), ['X', 'Y']);
  const grants = await f.pool.query('SELECT secret FROM mcp_grants');
  assert.doesNotMatch(JSON.stringify(grants.rows), /test-user-only|test-second-only/u);
  await f.pool.query("UPDATE mcp_grants SET expires_at=now()-interval '1 minute' WHERE account_id=$1", [f.userId]);
  assert.equal(await f.store.mcp.turn(f.actor, randomUUID(), AbortSignal.timeout(5000)), undefined);
  assert.equal(await readAs(f.adminId), 'Y');
});

async function authorize(f, cookie, account, result = 'code=fixture') {
  f.upstream.account = account;
  f.upstream.access = cookie === f.user ? secret : other;
  const { state, returnId } = await oauthAttempt(f, cookie);
  const target = await callbackTarget(f, result + '&state=' + state);
  const status = result === 'code=fixture' ? 'connected' : 'failed';
  await navigate(f, target + '&id=forged&display_name=forged&mcp_account=forged', cookie, '/?mcp=' + status + '&mcpReturn=' + returnId);
}

async function personalServer(f, cookie = f.user, id = f.path.slice(1)) {
  const accountId = cookie === f.user ? f.userId : f.adminId;
  const response = await f.request(connections, { cookie, headers: { 'X-Expected-Account-Id': accountId } });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.accountId, accountId);
  assert.doesNotMatch(JSON.stringify(body), /test-(user|second|service)-only|refresh-private|forged|secret|grant_id|account_profile|display_name/u);
  return body.servers.find(server => server.id === id);
}

const firstAccount = { id: 'sample-301', display_name: '林晓（东区）', extra: 'forged' };
const nextAccount = { id: 'sample-302', display_name: '田宇 · 西区' };
const display = ({ id, display_name }) => ({ id, displayName: display_name });

test('only the live owner sees token response identity across reload, denial, replacement, expiration and revocation', async t => {
  const f = await setup(t);
  await authorize(f, f.user, firstAccount);
  await authorize(f, f.admin, nextAccount);
  assert.deepEqual((await personalServer(f)).boundAccount, display(firstAccount));
  assert.deepEqual((await personalServer(f, f.admin)).boundAccount, display(nextAccount));
  assert.doesNotMatch(JSON.stringify(await f.call(f.path)), /sample-30|林晓|田宇/u);
  const saved = async () => (await f.pool.query('SELECT * FROM mcp_grants WHERE account_id=$1', [f.userId])).rows[0];
  const before = await saved();
  assert.ok(before.account_profile);
  assert.doesNotMatch(JSON.stringify(before), /sample-301|林晓|test-user-only|refresh-private|forged/u);
  for (const failure of ['error=access_denied', 'code=bad']) {
    await authorize(f, f.user, nextAccount, failure);
    assert.deepEqual(await saved(), before);
    assert.deepEqual((await personalServer(f)).boundAccount, display(firstAccount));
  }
  await authorize(f, f.user, nextAccount);
  assert.notEqual((await saved()).grant_id, before.grant_id);
  assert.deepEqual((await personalServer(f)).boundAccount, display(nextAccount));
  await f.pool.query('UPDATE mcp_grants SET account_profile=$1 WHERE account_id=$2', [before.account_profile, f.userId]);
  assert.equal((await personalServer(f)).boundAccount, undefined);
  await authorize(f, f.user, firstAccount);
  await f.pool.query('UPDATE mcp_grants SET expires_at=now() WHERE account_id=$1', [f.userId]);
  assert.equal((await personalServer(f)).connected, false);
  assert.equal((await personalServer(f)).boundAccount, undefined);
  await authorize(f, f.user, firstAccount);
  assert.equal((await f.connect('revoke')).status, 200);
  assert.equal(await saved(), undefined);
  assert.equal((await personalServer(f)).boundAccount, undefined);
  assert.deepEqual((await personalServer(f, f.admin)).boundAccount, display(nextAccount));
});

test('a profile cannot follow a grant number to another owner or service', async t => {
  const f = await setup(t);
  await authorize(f, f.admin, firstAccount);
  await f.pool.query('UPDATE mcp_grants a SET account_profile=b.account_profile,grant_id=b.grant_id FROM mcp_grants b ' +
    'WHERE a.account_id=$1 AND b.account_id=$2', [f.userId, f.adminId]);
  assert.equal((await personalServer(f)).boundAccount, undefined);
  assert.deepEqual((await personalServer(f, f.admin)).boundAccount, display(firstAccount));
  await f.pool.query("UPDATE mcp_grants SET account_profile='damaged'");
  assert.equal((await personalServer(f, f.admin)).boundAccount, undefined);
  await authorize(f, f.user, firstAccount);
  const { rows: [second] } = await f.pool.query("INSERT INTO mcp_servers(name,endpoint,enabled,oauth) " +
    "SELECT 'another',endpoint || '/another',true,oauth FROM mcp_servers RETURNING id");
  await f.pool.query("INSERT INTO mcp_tools(server_id,remote_name,definition,fingerprint,personal,state) " +
    "SELECT $1,remote_name,definition,fingerprint,true,state FROM mcp_tools WHERE risk IS NULL", [second.id]);
  await f.pool.query('UPDATE mcp_grants SET server_id=$1 WHERE account_id=$2', [second.id, f.userId]);
  const moved = await personalServer(f, f.user, second.id);
  assert.equal(moved.connected, true);
  assert.equal(moved.boundAccount, undefined);
});

test('manual credentials and missing, unsafe or malformed metadata never inherit or create an identity', async t => {
  const f = await setup(t);
  await authorize(f, f.user, firstAccount);
  assert.equal((await f.connect('connect', { secret, mcp_account: firstAccount, boundAccount: display(firstAccount) })).status, 200);
  assert.equal((await personalServer(f)).boundAccount, undefined);
  await authorize(f, f.user, firstAccount);
  for (const profile of [undefined, null, { ...firstAccount, id: 123 }, { ...firstAccount, id: 'x'.repeat(129) },
    { ...firstAccount, id: 'a\nb' }, { ...firstAccount, id: secret }, { ...firstAccount, id: 'refresh-private' },
    { ...firstAccount, id: 'test-service-only' }, { ...firstAccount, display_name: 'A test-service-only' },
    ...['', ' ', '李'.repeat(81), '李\u202e晓', '<b>李</b>', 'Bearer x', 'A ' + secret].map(display_name => ({ ...firstAccount, display_name }))]) {
    await authorize(f, f.user, profile);
    const server = await personalServer(f);
    assert.equal(server.connected, true);
    assert.equal(server.boundAccount, undefined);
    const stored = await f.pool.query('SELECT account_profile FROM mcp_grants WHERE account_id=$1', [f.userId]);
    assert.equal(stored.rows[0].account_profile, null);
  }
});

async function personalRead(f, id = f.userId) {
  const turn = await f.store.mcp.turn({ ...f.actor, id }, randomUUID(), AbortSignal.timeout(5000));
  try { return await turn.offers.find(item => item.effect === 'read').execute({ key: 'X' }); }
  finally { turn.close(); }
}

test('only HTTP 401 expires a personal grant and preserves service health, other users and pending OAuth', async t => {
  const f = await setup(t);
  await authorize(f, f.user, firstAccount);
  await authorize(f, f.admin, nextAccount);
  f.upstream.rejectMethod = 'tools/call';
  for (const [status, code] of [[403, 'MCP_AUTH'], [200, 'MCP_TOOL_ERROR'], [503, 'MCP_UPSTREAM']]) {
    f.upstream.rejectStatus = status;
    assert.equal((await personalRead(f)).error.code, code);
    assert.deepEqual((await personalServer(f)).boundAccount, display(firstAccount));
  }
  const pending = await oauthAttempt(f, f.user);
  const health = async () => (await f.pool.query('SELECT * FROM mcp_health')).rows;
  const before = await health();
  f.upstream.rejectStatus = 401;
  assert.equal((await personalRead(f)).error.code, 'MCP_AUTH');
  assert.deepEqual(await health(), before);
  const expired = await personalServer(f);
  assert.equal(expired.connected, false);
  assert.ok(expired.expiresAt);
  assert.equal(expired.boundAccount, undefined);
  assert.equal(await f.store.mcp.turn(f.actor, randomUUID(), AbortSignal.timeout(5000)), undefined);
  assert.deepEqual((await personalServer(f, f.admin)).boundAccount, display(nextAccount));
  assert.equal((await personalRead(f, f.adminId)).data.value.item, 'Y');
  const path = await callbackTarget(f, 'code=fixture&state=' + pending.state);
  f.upstream.access = secret;
  await navigate(f, path, f.user, '/?mcp=connected&mcpReturn=' + pending.returnId);
  f.upstream.rejectMethod = 'initialize';
  assert.equal((await personalRead(f)).error.code, 'MCP_AUTH');
  assert.equal((await personalServer(f)).connected, false);
});

test('late personal 401 settlement cannot expire a newer grant for the same owner and server', async t => {
  const f = await setup(t);
  const offer = (await approvedOffers(f.pool, f.actor)).find(item => !item.risk);
  const pending = await reserveMcp(f.pool, f.actor, randomUUID(), offer, 'late', 1, t.signal, (await f.store.model()).agentPolicy);
  await authorize(f, f.user, nextAccount);
  assert.equal(await settleMcp(f.pool, pending.server, pending.id, 'auth', { httpStatus: 401 }), true);
  assert.deepEqual((await personalServer(f)).boundAccount, display(nextAccount));
  assert.equal((await personalRead(f)).data.value.item, 'X');
});

test('a deployment awaiting the profile migration can list, exchange and replace credentials', async t => {
  const f = await setup(t);
  await f.pool.query('ALTER TABLE mcp_grants RENAME COLUMN account_profile TO unavailable_profile');
  assert.equal((await personalServer(f)).connected, true);
  await authorize(f, f.admin, firstAccount);
  const server = await personalServer(f, f.admin);
  assert.equal(server.connected, true);
  assert.equal(server.boundAccount, undefined);
  assert.equal((await f.connect('connect', { secret }, f.admin)).status, 200);
  assert.equal((await personalServer(f, f.admin)).connected, true);
});

test('two separate approvals refresh only their own prerequisites and never repeat the earlier mutation', async t => {
  const f = await setup(t);
  f.upstream.versions = { X: 'one', Z: 'one' };
  const first = await f.propose();
  const next = await f.stream(endpoint(first.requestId), approve(first));
  assert.equal(next.type, 'done', JSON.stringify(next));
  assert.equal(next.action.arguments.item, 'Z');
  assert.deepEqual(f.upstream.versions, { X: 'two', Z: 'one' });
  const result = await f.stream(endpoint(next.action.requestId), approve(next.action));
  assert.equal(result.type, 'done', JSON.stringify(result));
  const references = next.answer.match(/确认单 [A-R]{8}-\d+/gu);
  assert.equal(references[0], f.upstream.firstReference);
  assert.equal(new Set(references).size, 2);
  assert.deepEqual(result.answer.match(/确认单 [A-R]{8}-\d+/gu), references);
  assert.doesNotMatch(result.answer, /blue|已设置标签|操作成功/u);
  assert.deepEqual(f.upstream.writes.map(item => item.args.item), ['X', 'Z']);
  assert.deepEqual(f.upstream.calls.filter(call => call.params.name === read.name).map(call => call.params.arguments.key), ['X', 'Z', 'X', 'Z']);
  assert.equal(await f.status(endpoint(first.requestId)), 'completed');
  assert.equal(await f.status(endpoint(next.action.requestId)), 'completed');
});

test('ordinary personal reads check the account catalog before charging or sending', async t => {
  const f = await setup(t);
  f.upstream.personalCatalog = [{ ...read, annotations: { readOnlyHint: false } }];
  const turn = await f.store.mcp.turn(f.actor, randomUUID(), AbortSignal.timeout(5000));
  t.after(turn.close);
  const result = await turn.offers.find(offer => offer.effect === 'read').execute({ key: 'X' });
  assert.equal(result.error.code, 'MCP_REVOKED');
  assert.deepEqual(f.upstream.calls, []);
  const { rows } = await f.pool.query("SELECT dispatched,outcome FROM mcp_calls WHERE kind='tool'");
  assert.deepEqual(rows, [{ dispatched: false, outcome: 'revoked' }]);
});

test('a pending enhanced response requires a completed receipt and never repeats the write', async t => {
  const f = await setup(t, true);
  f.upstream.writeStatus = 'pending';
  f.upstream.receipt = { status: 'pending' };
  const action = await f.propose();
  const path = endpoint(action.requestId);
  assert.equal((await f.stream(path, approve(action))).type, 'error');
  assert.equal(await f.status(path), 'reconciliation');
  f.upstream.receipt = { status: 'completed' };
  assert.equal(await f.status(path), 'completed');
  assert.equal(f.upstream.writes.length, 1);
});

test('legacy personal reads keep results out of captured diagnostic bodies', async t => {
  const f = await setup(t);
  f.upstream.legacy = true;
  f.upstream.revision = 'private-result-marker';
  t.after(await installTracing(() => openTraceStore(f.pool)));
  const response = await f.post('/api/chat', { question: '请查询物品 X。', mode: 'model' }, f.user);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).answer, '已查到记录。');
  assert.equal(f.upstream.calls.length, 1);
  assert.equal((await f.pool.query("SELECT 1 FROM event WHERE stage='mcp.attempt' AND status='completed'")).rowCount, 1);
  assert.equal((await f.pool.query("SELECT 1 FROM body WHERE content LIKE '%private-result-marker%'")).rowCount, 0);
});

test('a stale form cannot change the new session owner and failure navigation hides OAuth details', async t => {
  const f = await setup(t);
  for (const action of ['connect', 'revoke', 'oauth']) {
    assert.equal((await f.connect(action, { accountId: undefined })).status, 422);
    assert.equal((await f.connect(action, { accountId: f.userId, secret }, f.admin)).status, 409);
  }
  await navigate(f, connections + '/oauth/callback?error=upstream-secret', f.user, '/?mcp=failed');
  await navigate(f, connections + '/oauth/finish?state=unknown&code=synthetic', f.user, '/?mcp=failed');
  const { state, returnId } = await oauthAttempt(f, f.user);
  await navigate(f, connections + '/oauth/finish?code=bad&state=' + state, f.user, '/?mcp=failed&mcpReturn=' + returnId);
  await navigate(f, connections + '/oauth/finish?code=fixture&state=' + state, f.user, '/?mcp=failed');
  assert.equal(f.upstream.exchange.get('code'), 'bad');
  assert.equal((await f.request(connections + '/oauth/finish?state=unknown&code=synthetic', { cookie: f.user })).status, 409);
  assert.equal((await f.pool.query('SELECT 1 FROM mcp_grants WHERE account_id=$1', [f.adminId])).rowCount, 0);
});

test('provider denial crosses the public bridge and consumes only a live owner attempt without exchanging', async t => {
  const f = await setup(t);
  const { state, returnId } = await oauthAttempt(f, f.admin);
  const target = await callbackTarget(f, 'error=access_denied&state=' + state);
  await navigate(f, target + '&state=duplicate', f.admin, '/?mcp=failed');
  await navigate(f, target + '&code=fixture', f.admin, '/?mcp=failed');
  await navigate(f, target, f.user, '/?mcp=failed');
  await navigate(f, target, f.admin, '/?mcp=failed&mcpReturn=' + returnId);
  await navigate(f, target, f.admin, '/?mcp=failed');
  await navigate(f, connections + '/oauth/finish?code=fixture&state=' + state, f.admin, '/?mcp=failed');
  const next = await oauthAttempt(f, f.admin);
  assert.notEqual(next.returnId, returnId);
  await f.pool.query("UPDATE mcp_oauth_states SET expires_at=now()-interval '1 minute' WHERE account_id=$1", [f.adminId]);
  await navigate(f, connections + '/oauth/finish?error=access_denied&state=' + next.state, f.admin, '/?mcp=failed');
  await navigate(f, connections + '/oauth/finish?code=fixture&state=' + next.state, f.admin, '/?mcp=failed');
  assert.equal(f.upstream.exchange, undefined);
  assert.equal((await f.pool.query('SELECT 1 FROM mcp_grants WHERE account_id=$1', [f.adminId])).rowCount, 0);
});

for (const change of ['disable', 'deselect', 'missing']) {
  test('removing personal access clears grants and pending OAuth states via ' + change, async t => {
    const f = await setup(t);
    assert.equal((await f.connect('oauth', {}, f.admin)).status, 200);
    const counts = async () => (await f.pool.query(`SELECT (SELECT count(*)::int FROM mcp_grants) AS grants,
      (SELECT count(*)::int FROM mcp_oauth_states) AS states`)).rows[0];
    assert.deepEqual(await counts(), { grants: 1, states: 1 });
    const revision = f.revision;
    if (change === 'disable') await f.call(f.path + '/status', { revision, enabled: false });
    if (change === 'deselect') await f.call(f.path + '/tools/save', { revision, selections: [] });
    if (change === 'missing') {
      f.upstream.catalog = [];
      await f.call(f.path + '/refresh', { revision });
    }
    assert.deepEqual(await counts(), { grants: 0, states: 0 });
  });
}

test('held, missing and unselected parent tools cannot hide approved helper reads', async t => {
  const f = await setup(t, true);
  const visible = async () => {
    const turn = await f.store.mcp.turn(f.actor, randomUUID(), AbortSignal.timeout(5000));
    try { return turn.offers.filter(item => item.effect === 'read').length; }
    finally { turn.close(); }
  };
  assert.equal(await visible(), 1);
  let revision = f.revision;
  const selections = f.tools.filter(tool => tool.access === 'read').map(({ name, fingerprint }) => ({ name, fingerprint, personal: true }));
  ({ revision } = await f.call(f.path + '/tools/save', { revision, selections }));
  assert.equal(await visible(), 3);
  f.upstream.catalog[1] = { ...enhanced[0], description: '新定义' };
  ({ revision } = await f.call(f.path + '/refresh', { revision }));
  assert.equal(await visible(), 3);
  f.upstream.catalog.splice(1, 1);
  await f.call(f.path + '/refresh', { revision });
  assert.equal(await visible(), 3);
});

test('a newly unsupported projection holds an unchanged fingerprint and blocks old approvals', async t => {
  const f = await setup(t);
  const { rows } = await f.pool.query('SELECT server_id,remote_name AS name,definition,fingerprint FROM mcp_tools');
  for (const row of rows) row.definition.schema = null;
  await catalogSnapshot(f.pool, rows[0].server_id, rows);
  assert.ok((await f.call(f.path + '/tools')).tools.every(tool => tool.state === 'held' && !tool.canRead && !tool.canWrite));
  assert.equal(await f.store.mcp.turn(f.actor, randomUUID(), AbortSignal.timeout(5000)), undefined);
});
