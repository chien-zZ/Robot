import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { consoleServer } from '../console-api.mjs';
import { knowledgeRuntime } from '../knowledge-runtime.mjs';
import { accountClient, accountFixture, adminLogin, loginCookie } from './account-fixtures.mjs';
import { http } from './review-contract-v1.mjs';

const path = '/api/model/embedding';
const serviceToken = 'synthetic-private-worker-credential';

// Exercise the actual private worker framing and authorization without starting Python.
function worker(requests, replies) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdin, stdout, kill: () => stdin.end() });
  function send(header, body = '') {
    const metadata = Buffer.from(JSON.stringify(header));
    const sizes = Buffer.alloc(8);
    sizes.writeUInt32BE(metadata.length);
    sizes.writeUInt32BE(Buffer.byteLength(body), 4);
    stdout.write(Buffer.concat([sizes, metadata, Buffer.from(body)]));
  }
  let pending = Buffer.alloc(0);
  stdin.on('data', chunk => {
    pending = Buffer.concat([pending, chunk]);
    if (pending.length < 8) return;
    const end = 8 + pending.readUInt32BE();
    const size = end + pending.readUInt32BE(4);
    if (pending.length < size) return;
    const request = JSON.parse(pending.subarray(8, end));
    const body = pending.subarray(end, size).toString();
    pending = pending.subarray(size);
    if (request.cleanup) return;
    const { id, ...meta } = request;
    requests.push({ ...meta, body });
    const [status, payload] = replies.shift() ?? [500, {}];
    Promise.resolve(payload).then(value => send({ id, status, headers: {} }, typeof value === 'string' ? value : JSON.stringify(value)));
  });
  stdin.once('end', () => child.emit('close'));
  queueMicrotask(() => send({ ready: true }));
  return child;
}

async function fixture(t, replies) {
  const requests = [];
  const knowledge = knowledgeRuntime({ connection: {}, serviceToken, travelDemo: false, launch: () => worker(requests, replies) });
  t.after(() => knowledge.close());
  const { auth, users } = accountFixture();
  const { request, origin } = await accountClient(t, consoleServer({ fleet: { ids: [] }, auth, knowledge }));
  const cookie = await loginCookie(origin);
  return { cookie, request, requests, knowledge, admin: users.get(adminLogin.email) };
}

test('embedding metadata requires a full administrator and never forwards other methods or caller claims', async t => {
  const extras = { base_url: 'https://private.invalid', has_api_key: true, api_key: 'secret' };
  const { request, cookie, requests, admin } = await fixture(t, http.embedding.map(value => [200, { ...value, ...extras }]));
  assert.equal((await request(path)).status, 401);
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']) {
    assert.equal((await request(path, { cookie, method })).status, 404);
  }
  assert.equal((await request('/api/knowledge/admin/models/embedding', { cookie })).status, 404);
  assert.equal((await request('/api/model/rerank', { cookie })).status, 404);
  assert.equal(requests.length, 0);
  for (const example of http.embedding) {
    const headers = { authorization: 'Bearer client', 'x-kb-workspace': 'other', 'x-kb-role': 'reader', 'x-kb-principal': 'other' };
    const result = await request(path + '?kind=chat', { cookie, headers });
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await result.json(), example);
  }
  admin.must_change_password = true;
  assert.equal((await request(path, { cookie })).status, 403);
  admin.must_change_password = false;
  admin.role = 'user';
  assert.equal((await request(path, { cookie })).status, 403);
  assert.deepEqual(requests, http.embedding.map(() => ({
    method: 'GET', path: '/v1/admin/models/embedding', body: '',
    headers: { authorization: 'Bearer ' + serviceToken, 'x-kb-workspace': 'robot-chat', 'x-kb-principal': 'robot-admin', 'x-kb-role': 'writer' },
  })));
});

test('worker denial, outage and malformed metadata remain distinct from disabled, with a fresh GET on retry', async t => {
  const { request, cookie } = await fixture(t, [
    [401, serviceToken], [403, serviceToken], [429, serviceToken], [503, serviceToken], [200, serviceToken], [200, { model: 'x', enabled: 'true' }],
    [200, http.embedding[2]],
  ]);
  for (const expected of [403, 403, 429, 503, 503, 503]) {
    const result = await request(path, { cookie });
    assert.equal(result.status, expected);
    assert.ok(!(await result.text()).includes(serviceToken));
  }
  assert.deepEqual(await (await request(path, { cookie })).json(), http.embedding[2]);
});

test('a saturated management queue returns 429 before dispatch and releases its slots', async t => {
  const held = Promise.withResolvers();
  const { knowledge, request, requests, cookie } = await fixture(t, [[200, held.promise], [200, held.promise], [200, http.embedding[2]]]);
  const active = [knowledge.embeddingMetadata(), knowledge.embeddingMetadata()];
  try {
    const response = await request(path, { cookie });
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.doesNotMatch(await response.text(), /synthetic-private/u);
  } finally {
    held.resolve(http.embedding[1]);
    await Promise.all(active);
  }
  assert.deepEqual(await (await request(path, { cookie })).json(), http.embedding[2]);
  assert.equal(requests.length, 3);
});
