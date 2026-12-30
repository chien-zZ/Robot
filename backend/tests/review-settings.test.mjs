import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import { chatServer, consoleServer } from '../console-api.mjs';
import { ConsoleStore, seal, unseal } from '../console-store.mjs';
import { poolCooldown, resetPoolCooldown, reviewPoolCooldown } from '../model-pool.mjs';
import { accountClient, accountFixture, adminLogin, loginCookie } from './account-fixtures.mjs';
import { http } from './review-contract-v1.mjs';

test.afterEach(resetPoolCooldown);

async function fixture(t, writer = http.legacy.pool[0]) {
  const key = randomBytes(32);
  const secret = seal(key, 'synthetic-writer');
  const { revision, hasKey, agentPolicyBounds, ...settings } = http.legacy;
  let row = { revision, settings: { ...settings, secret, pool: [{ ...writer, secret }], base: writer.base, model: writer.model } };
  const store = new ConsoleStore({
    async query(sql, args) {
      if (sql.startsWith('SELECT')) return { rows: [structuredClone(row)] };
      if (args[1] !== row.revision) return { rowCount: 0 };
      row = { settings: structuredClone(args[0]), revision: row.revision + 1 };
      return { rowCount: 1 };
    },
  }, key);
  const { auth, users } = accountFixture();
  const { origin, request } = await accountClient(t, consoleServer({ store, auth }));
  const cookie = await loginCookie(origin);
  async function call(path = '', body, status = 200) {
    const response = await request('/api/model' + path, { cookie, method: body ? 'POST' : 'GET', body });
    const raw = await response.text();
    assert.equal(response.status, status);
    assert.doesNotMatch(raw, /synthetic-|"(?:apiKey|secret|LLM_API_KEY)"|private-provider/u);
    for (const item of [...row.settings.pool, ...(row.settings.reviewPool ?? [])]) {
      if (item.secret) assert.ok(!raw.includes(item.secret));
    }
    return JSON.parse(raw);
  }
  return { call, row: () => row, key, store, auth, account: users.get(adminLogin.email) };
}

test('v1 legacy, explicit, omitted, cleared and stale revisions round trip over authenticated HTTP', async t => {
  const { call, row, key } = await fixture(t);
  assert.deepEqual(await call(), { ...http.inherited, deliveryReviewEnabled: true });
  const candidate = { ...http.probe.candidate, apiKey: 'synthetic-review' };
  const save = { ...http.save, revision: 7, reviewPool: [candidate] };
  const writer = row().settings.pool[0];
  poolCooldown.markFailure(writer, { status: 503 });
  assert.deepEqual(await call('/save', save), { ...http.explicit, deliveryReviewEnabled: true });
  assert.deepEqual(await call(), { ...http.explicit, deliveryReviewEnabled: true });
  assert.ok(poolCooldown.until(writer));
  const encrypted = row().settings.reviewPool[0].secret;
  assert.equal(unseal(key, encrypted), candidate.apiKey);
  assert.equal(row().settings.secret, writer.secret);
  assert.equal(row().settings.pool[0].secret, writer.secret);
  assert.ok(!JSON.stringify(row()).includes('synthetic-'));
  assert.deepEqual(await call('/save', save, 409), http.conflict.body);
  assert.deepEqual(await call('/test', { ...http.probe, revision: 7 }, 409), http.conflict.body);
  assert.deepEqual((await call('/save', http.keep)).reviewPool, http.explicit.reviewPool);
  assert.equal((await call('/save', { ...http.save, revision: 9 })).reviewPool[0].label, '复核');
  assert.equal(row().settings.reviewPool[0].secret, encrypted);
  assert.equal((await call('/save', { ...http.inherit, revision: 10 })).reviewPool, null);
  assert.ok(!JSON.stringify(row()).includes(encrypted));
  assert.equal(row().settings.pool[0].secret, writer.secret);
});

test('review validation names the field and index, rejects invalid lists atomically and never trusts supplied ciphertext', async t => {
  const { call, row } = await fixture(t);
  const candidate = { ...http.probe.candidate, apiKey: 'synthetic-review' };
  await call('/save', { ...http.save, revision: 7, reviewPool: [candidate] });
  const moved = { ...http.probe.candidate, base: http.legacy.base, secret: row().settings.secret };
  assert.deepEqual(await call('/save', { ...http.save, reviewPool: [moved] }, 422), http.invalid.body);
  assert.deepEqual(await call('/test', { ...http.probe, candidate: moved }, 422), http.invalid.body);
  for (const reviewPool of [false, {}, [], [null], [{ ...candidate, enabled: false }], Array(11).fill(candidate)]) {
    assert.equal((await call('/save', { ...http.save, reviewPool }, 422)).field, 'reviewPool');
  }
  const duplicate = await call('/save', { ...http.save, reviewPool: [candidate, candidate] }, 422);
  assert.equal(duplicate.field, 'reviewPool.id');
  assert.equal(duplicate.candidateIndex, 1);
  const invalid = await call('/save', { ...http.save, reviewPool: [{ ...candidate, enabled: 'false' }] }, 422);
  assert.equal(invalid.field, 'reviewPool.enabled');
  assert.equal((await call('/test', { ...http.probe, role: 'unknown' }, 422)).field, 'role');
  const listProbe = { revision: 8, role: 'review', reviewPool: [candidate], candidateId: candidate.id };
  assert.equal((await call('/test', listProbe, 422)).field, 'reviewPool');
  assert.equal((await call('/save', { ...http.keep, pool: {} }, 422)).field, 'pool');
  assert.deepEqual(await call(), { ...http.explicit, deliveryReviewEnabled: true });
});

test('only the saved administrator choice changes delivery, preserving history, credentials and revision checks', async t => {
  const { call, store, row, auth, account } = await fixture(t);
  const chat = await accountClient(t, chatServer({ store, auth }));
  const cookie = await loginCookie(chat.origin);
  const calls = [];
  store.answer = (_settings, text, history, rules, { purpose }) => {
    calls.push(purpose ?? 'answer');
    if (purpose) return 'invalid';
    if (text === '新一轮') assert.deepEqual(history.map(item => item.content), ['第二问', '原样答复']);
    return '原样答复';
  };
  const ask = (question, deliveryReviewEnabled) => chat.post('/api/chat', { question, deliveryReviewEnabled }, cookie);
  assert.equal((await ask('第一问', false)).status, 502);
  const reviewPool = [{ ...http.probe.candidate, apiKey: 'synthetic-review' }];
  await call('/save', { ...http.save, revision: 7, reviewPool });
  const before = row().settings;
  const update = { ...http.keep, deliveryReviewEnabled: false };
  assert.equal((await call('/save', update)).deliveryReviewEnabled, false);
  await call('/save', update, 409);
  for (const value of [null, 'false', 0, [], {}]) {
    const error = await call('/save', { ...http.keep, revision: 9, deliveryReviewEnabled: value }, 422);
    assert.equal(error.field, 'deliveryReviewEnabled');
  }
  assert.equal((await call('/save', { ...http.keep, revision: 9 })).deliveryReviewEnabled, false);
  assert.equal((await call()).deliveryReviewEnabled, false);
  for (const field of ['pool', 'reviewPool']) assert.deepEqual(row().settings[field], before[field]);
  assert.deepEqual(await (await ask('第二问', true)).json(), { answer: '原样答复' });
  const enable = { ...http.keep, revision: 10, deliveryReviewEnabled: true };
  assert.equal((await call('/save', enable)).deliveryReviewEnabled, true);
  account.role = 'user';
  await call('/save', { ...update, revision: 11 }, 403);
  assert.equal(row().settings.deliveryReviewEnabled, true);
  assert.equal((await ask('新一轮', false)).status, 502);
  assert.deepEqual(calls, ['answer', 'audit', 'answer', 'answer', 'audit']);
});

test('same ID and address never transfer credentials on save or probe, even on an upstream outage', async t => {
  const seen = [];
  const { origin } = await accountClient(t, createServer(async (req, res) => {
    for await (const _ of req) {}
    seen.push(req.headers.authorization);
    if (seen.length === 4) return res.writeHead(503).end('private-provider');
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'OK' } }] }));
  }));
  const candidate = { ...http.probe.candidate, base: origin };
  const { call, row } = await fixture(t, candidate);
  const draft = { ...candidate, secret: row().settings.secret, hasKey: true };
  const first = await call('/save', { ...http.save, revision: 7, reviewPool: [draft] });
  assert.equal(first.reviewPool[0].hasKey, false);
  const probe = { ...http.probe, candidate };
  assert.equal((await call('/test', probe)).hasKey, false);
  await call('/save', { ...http.save, reviewPool: [{ ...candidate, apiKey: 'synthetic-review' }] });
  const review = { ...probe, revision: 9, candidate: { ...candidate, enabled: false } };
  const result = await call('/test', review);
  assert.equal(result.role, 'review');
  assert.equal(result.execution.status, 'received');
  assert.equal(result.candidateId, 'same');
  assert.equal((await call('/test', { revision: 9, candidate })).role, 'generation');
  await call('/test', review, 502);
  assert.deepEqual(seen, [undefined, 'Bearer synthetic-review', 'Bearer synthetic-writer', 'Bearer synthetic-review']);
  assert.equal(row().revision, 9);
  assert.deepEqual(poolCooldown.snapshot(), {});
  assert.deepEqual(reviewPoolCooldown.snapshot(), {});
});

test('a concurrent save before probe dispatch returns 409 without a POST', async t => {
  const post = t.mock.method(globalThis, 'fetch', assert.fail);
  const store = new ConsoleStore({}, randomBytes(32));
  let revision = http.probe.revision;
  store.model = async () => ({ revision: revision++ });
  await assert.rejects(store.configure(http.probe, false), { status: 409, message: http.conflict.body.message });
  assert.equal(post.mock.callCount(), 0);
});

test('probes never retry a failed POST, fall back to another protocol or modify either cooldown', async t => {
  const store = new ConsoleStore({}, randomBytes(32));
  store.model = async () => ({ revision: http.probe.revision });
  const calls = [];
  const statuses = [404, 503, 429];
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    calls.push({ url, body: JSON.parse(body) });
    return Response.json({}, { status: statuses.shift() ?? 200 });
  });
  const candidate = { ...http.probe.candidate, protocol: 'responses', enabled: false };
  for (const role of ['review', 'generation', 'review']) {
    await assert.rejects(store.configure({ ...http.probe, candidate, role }, false), { status: 502 });
  }
  assert.equal(calls.length, 3);
  for (const { url, body } of calls) {
    assert.equal(url, candidate.base + '/responses');
    assert.equal(body.stream, undefined);
    assert.equal(body.tools, undefined);
    assert.deepEqual(body.input, [{ role: 'user', content: '连接测试，请回复 OK' }]);
  }
  assert.deepEqual(poolCooldown.snapshot(), {});
  assert.deepEqual(reviewPoolCooldown.snapshot(), {});
});

test('management routes require a full administrator even when the caller has a demo session', async t => {
  const auth = { require(_req, admin) {
    assert.equal(admin, true);
    return { role: 'admin', temporaryAccess: { role: 'demo_admin' } };
  } };
  const store = { model: assert.fail, configure: assert.fail };
  const { request, post } = await accountClient(t, consoleServer({ auth, store, knowledge: { embeddingMetadata: assert.fail } }));
  for (const suffix of ['', '/embedding']) assert.equal((await request('/api/model' + suffix)).status, 403);
  for (const suffix of ['/save', '/test', '/review/debug']) assert.equal((await post('/api/model' + suffix, http.probe)).status, 403);
});
