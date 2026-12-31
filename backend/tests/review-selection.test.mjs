import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { installTracing, openTraceStore, traced } from '../agent-trace.mjs';
import { buildChatRequest } from '../model-adapter.mjs';
import { candidatePoster } from '../model-dispatch.mjs';
import { createModelSelection, createModelSession, executeWithPool, modelRole, modelRoleForPurpose, modelRoute, resetPoolCooldown } from '../model-pool.mjs';
import { accountClient } from './account-fixtures.mjs';
import { faults, http, purposes } from './review-contract-v1.mjs';

test.afterEach(resetPoolCooldown);

test('purpose routing follows v1 and keeps independent pins even when inheriting', async () => {
  const modelSession = createModelSession();
  const choose = createModelSelection(http.legacy, { modelSession });
  const generation = choose('answer');
  const review = choose('audit');
  for (const [role, names] of Object.entries(purposes)) {
    for (const purpose of names) {
      assert.equal(modelRole(purpose), role);
      const selected = choose(purpose);
      const expected = role === 'probe' ? 'generation' : role;
      assert.equal(modelRoleForPurpose(purpose), expected);
      assert.equal(selected.role, expected);
      if (role !== 'probe') assert.equal(selected.session, role === 'review' ? review.session : generation.session);
    }
  }
  assert.throws(() => choose('unknown'));
  assert.deepEqual(review.pool, generation.pool);
  assert.throws(() => choose('search_supplement'));
  assert.notEqual(generation.pool[0], review.pool[0]);
  assert.notEqual(generation.session, review.session);
  assert.notEqual(generation.cooldown, review.cooldown);
  await executeWithPool({ ...review, runCandidate: candidate => candidate.id });
  assert.equal(modelSession.pinned, false);
  assert.equal(createModelSelection(http.inherited, { modelSession })('reaudit').session.candidate.id, 'same');
  assert.equal(choose('connection_test').session.pinned, false);
  const disabled = createModelSelection({ ...http.legacy, reviewPool: [] })('audit');
  await assert.rejects(executeWithPool({ ...disabled, runCandidate: assert.fail }), /没有可用/);
});

test('v1 route selects the requested role for probes and isolates both pins and cooldowns', () => {
  const modelSession = createModelSession();
  const settings = { ...http.explicit, modelSession };
  const review = modelRoute({ ...settings, purpose: 'audit' });
  const probe = { ...settings, purpose: 'connection_test', probeRole: 'review' };
  assert.equal(modelRoleForPurpose(probe.purpose, probe.probeRole), 'review');
  const selected = modelRoute(probe);
  assert.deepEqual(Object.keys(selected).sort(), ['cooldown', 'pool', 'role', 'session']);
  assert.equal(selected.role, 'review');
  assert.deepEqual(selected.pool, http.explicit.reviewPool);
  assert.notEqual(selected.session, review.session);
  assert.notEqual(selected.cooldown, review.cooldown);
  assert.equal(modelRoute({ ...settings, purpose: 'task_intent' }).session, modelSession);
  assert.equal(modelRoute({ ...settings, purpose: 'rewrite' }).session, modelSession);
  assert.throws(() => modelRoute({ ...probe, probeRole: 'unknown' }));
  assert.throws(() => modelRoute({ ...probe, reviewPool: null }));
  assert.throws(() => modelRoute({ ...probe, reviewPool: [...probe.reviewPool, ...probe.reviewPool] }));
  assert.equal(createModelSelection(settings, { probeRole: 'review' })('connection_test').role, 'review');
});

async function dispatch(selection, purpose, charges = [], parentSignal) {
  const post = candidatePoster({ ...selection, takeModelCall: name => { charges.push(name); } });
  return executeWithPool({
    ...selection, parentSignal,
    runCandidate(candidate, context) {
      const { path, body } = buildChatRequest(candidate.model, 'synthetic', [{ role: 'user', content: 'test' }]);
      return post(candidate, path, body, purpose, context);
    },
  });
}

async function fixture(t, responses) {
  const seen = [];
  const { origin } = await accountClient(t, createServer(async (req, res) => {
    for await (const _ of req) {}
    seen.push(req.headers.authorization);
    const [status, body] = responses.shift() ?? [500];
    res.writeHead(status);
    res.end(body ?? JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }));
  }));
  const candidate = { id: 'same', base: origin, model: 'shared', apiKey: 'writer' };
  const reviewPool = [{ ...candidate, apiKey: 'judge' }, { ...candidate, id: 'backup', apiKey: 'backup' }];
  const settings = { pool: [candidate], reviewPool };
  return { seen, settings, choose: createModelSelection(settings) };
}

test('real HTTP review outage cools only review, charges attempts and preserves the generation pin', async t => {
  const { seen, settings, choose } = await fixture(t, [[200], ...faults.outage.statuses.map(status => [status]), [200], [200]]);
  const charges = [];
  const generation = choose('answer');
  const review = choose('audit');
  await dispatch(generation, 'answer', charges);
  await dispatch(review, 'audit', charges);
  assert.equal(review.session.candidate.id, 'backup');
  assert.equal(generation.session.candidate.id, 'same');
  assert.equal(generation.cooldown.until(generation.pool[0]), 0);
  assert.ok(review.cooldown.until(review.pool[0]) > Date.now());
  await dispatch(choose('rewrite'), 'rewrite', charges);
  await dispatch(createModelSelection(settings)('task_intent'), 'task_intent', charges);
  assert.deepEqual(seen, ['Bearer writer', 'Bearer judge', 'Bearer backup', 'Bearer writer', 'Bearer writer']);
  assert.deepEqual(charges, ['answer', 'audit', 'audit', 'rewrite', 'task_intent']);
});

test('exhaustion, malformed output, cancellation and revoked history cannot route to generation', async t => {
  const { seen, settings, choose } = await fixture(t, [[503], [503], [200, '{}'], [200, 'bad json']]);
  await assert.rejects(dispatch(choose('audit'), 'audit'), /503/);
  assert.deepEqual(seen, ['Bearer judge', 'Bearer backup']);
  for (const count of [3, 4]) {
    const review = createModelSelection(settings)('audit');
    await assert.rejects(dispatch(review, 'audit'));
    assert.equal(review.session.pinned, true);
    assert.equal(seen.length, count);
  }
  const other = createModelSelection(settings);
  await assert.rejects(dispatch(other('answer'), 'audit'), /角色/);
  await assert.rejects(dispatch(other('audit'), 'audit', [], AbortSignal.abort()), { name: 'AbortError' });
  other('answer').session.assertHistory = () => { throw Error('revoked'); };
  await assert.rejects(dispatch(other('audit'), 'audit'), /revoked/);
  assert.equal(seen.length, 4);
  assert.ok(!seen.includes('Bearer writer'));
});

test('review rejects a generation candidate, a stale pin, tools and streams before charging', async t => {
  const { seen, settings } = await fixture(t, [[200]]);
  const modelSession = createModelSession();
  const choose = createModelSelection(settings, { modelSession });
  const review = choose('audit');
  const post = candidatePoster({ ...review, takeModelCall: assert.fail });
  const context = { signal: new AbortController().signal };
  const send = (candidate, extra) => post(candidate, '/chat/completions', { model: candidate.model, ...extra }, 'audit', context);
  assert.throws(() => send(choose('answer').pool[0]), /候选池/);
  assert.throws(() => send(review.pool[0], { tools: [{}] }), /工具/);
  assert.throws(() => send(review.pool[0], { stream: true }), /流式/);
  assert.throws(() => send(review.pool[0], { previous_response_id: 'generation-response' }), /历史会话/);
  assert.throws(() => send(review.pool[0], { conversation: 'generation-session' }), /历史会话/);
  await dispatch(review, 'audit');
  const updated = createModelSelection({ ...settings, reviewPool: [settings.reviewPool[1]] }, { modelSession });
  await assert.rejects(dispatch(updated('reaudit'), 'reaudit'), /候选池/);
  assert.deepEqual(seen, ['Bearer judge']);
});

test('native options and calls are rejected at dispatch before any POST or budget charge', async t => {
  const { seen, choose } = await fixture(t, []);
  const generation = choose('answer');
  const [candidate] = generation.pool;
  const send = candidatePoster({ ...generation, takeModelCall: assert.fail });
  for (const invalid of [{ tools: [{ type: 'web_search' }] }, { web_search_options: {} },
    { include: ['web_search_call.results'] }, { tool_choice: { type: 'web_search_preview' } }]) {
    assert.throws(() => send(candidate, '/responses', { model: candidate.model, ...invalid }, 'answer', { signal: t.signal }), /函数工具/u);
  }
  assert.deepEqual(seen, []);
});

test('a probe charges no generation or review slots', async t => {
  const { seen, settings } = await fixture(t, [[200], [200]]);
  const charges = [];
  for (const probeRole of ['generation', 'review']) {
    const probe = createModelSelection({ ...settings, reviewPool: settings.reviewPool.slice(0, 1) }, { probeRole })('connection_test');
    await dispatch(probe, 'connection_test', charges);
  }
  assert.deepEqual(charges, []);
  assert.deepEqual(seen, ['Bearer writer', 'Bearer judge']);
});

test('only eligible transport errors can try another reviewer, bounded to five attempts', async t => {
  const partial = JSON.stringify({ status: 'failed', output: [{ type: 'message' }] });
  const { seen, settings } = await fixture(t, [[200, partial], ...Array(6).fill([503])]);
  settings.reviewPool = Array.from({ length: 8 }, (_, index) => ({
    ...settings.reviewPool[0], id: String(index), enabled: index > 0, apiKey: 'review-' + index,
  }));
  await assert.rejects(dispatch(createModelSelection(settings)('audit'), 'audit'));
  assert.deepEqual(seen, ['Bearer review-1']);
  await assert.rejects(dispatch(createModelSelection(settings)('audit'), 'audit'), /503/);
  assert.deepEqual(seen.slice(1), [1, 2, 3, 4, 5].map(index => 'Bearer review-' + index));
});

test('trace bodies redact both roles before the first model response', async t => {
  const bodies = [];
  const db = {
    async connect() { return this; },
    release() {},
    async query(sql, args) {
      if (sql.startsWith('INSERT INTO body')) bodies.push(JSON.parse(args[1]));
      return { rows: [{ revoked: false, total: 0 }] };
    },
  };
  t.after(await installTracing(() => openTraceStore(db)));
  const packet = JSON.stringify({ choices: [{ message: { content: 'writer judge backup' }, finish_reason: 'stop' }] });
  const { settings } = await fixture(t, [[200, packet]]);
  await traced('web', 'test', null, async () => {
    await dispatch(createModelSelection(settings)('answer'), 'answer');
  });
  assert.deepEqual(bodies, []);
});
