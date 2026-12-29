import { deliveryPacket } from './review-packets.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Validator } from '@cfworker/json-schema';
import { consoleAccounts } from '../console-accounts.mjs';
import { chatServer } from '../console-api.mjs';
import { accountAuth } from '../console-auth.mjs';
import { makeFleet } from '../console-fleet.mjs';
import { responder } from '../reply.mjs';
import { taskPlanName } from '../task-plan.mjs';
import { toolSuccess } from '../tool-result.mjs';
import { taskLeaseMs } from '../web-task-owner.mjs';
import { loginCookie } from './account-fixtures.mjs';
import { actionMetrics, assertSanitizedActionHistory } from './eval-e5-action-metrics.mjs';
import { packet, passages } from './knowledge-handoff-fixture.mjs';
import { frames } from './web-answer-delivery-fixture.mjs';
import { finishedTrace, fixture } from './web-lifecycle-fixture.mjs';
import { actionNames as names, readActionEffects, registrations, setupActionStorage } from './web-action-test-adapters.mjs';

const base = 'https://action-model.invalid';
const answer = '已执行获准的本地操作。';
const specimen = { specimen: 'S-17', label: 'Sample A' };
const allocation = { slotCount: 3 };
const inputs = { [names[0]]: specimen, [names[1]]: allocation };
const targets = { [names[0]]: 'S-17', [names[1]]: 'archive-1' };
const receipts = { [names[0]]: specimen, [names[1]]: { cabinet: 'archive-1', allocatedSlots: 3, freeSlots: 9 } };
const quantityName = 'measure_storage_units';
const quantity = { count: allocation.slotCount, label: '合成单位' };
const quantitySchema = { type: 'object', additionalProperties: false, required: ['count', 'label'],
  properties: { count: { type: 'integer' }, label: { type: 'string' } } };
const quantityTool = {
  definition: { type: 'function', name: quantityName, description: '计算合成记录的用量。', strict: false,
    parameters: { type: 'object', additionalProperties: false, properties: {} } },
  effect: 'none', available: () => true, taskRevision: 1, recovery: { deterministic: true }, resultSchema: quantitySchema,
  run: () => toolSuccess(quantityName, quantity),
};
const endpoint = id => '/api/chat/requests/' + id + '/action';
const mirror = process.argv.includes('--e5-opposite-protocol');
const faultProtocol = original => mirror ? (original === 'chat' ? 'responses' : 'chat') : original;
const faultTitle = (name, original) => mirror ? `${faultProtocol(original)} mirror: ${name}` : name;

function effectsAfter(...performed) {
  return { labels: performed.includes(names[0]) ? [specimen] : [],
    cabinets: [{ cabinet: 'archive-1', freeSlots: performed.includes(names[1]) ? 9 : 12 }] };
}

function proposedSteps(capabilities, adapterNames, { knowledge, planOnly, boundPath }) {
  const steps = capabilities.map((capability, index) => ({
    id: 'step' + index, goal: '完成本地验收步骤', capability, inputs: [], dependsOn: knowledge ? ['source'] : [],
    criterion: '核对本地操作结果',
    ...(!planOnly && { arguments: Object.fromEntries(Object.entries(inputs[names[adapterNames.indexOf(capability)]])
      .map(([key, value]) => [key, { source: 'literal', value }])) }),
  }));
  if (knowledge) steps.unshift({ id: 'source', goal: '取得合成记录单', capability: 'consult_knowledge',
    dependsOn: [], inputs: [], criterion: '取得制度原文', arguments: {} });
  if (boundPath) {
    steps[0].dependsOn = ['quantity'];
    steps[0].arguments.slotCount = { source: 'result', ref: 'quantity', path: boundPath };
    steps.unshift({ id: 'quantity', goal: '计算实际用量', capability: quantityName,
      dependsOn: [], inputs: [], criterion: '取得整数用量', arguments: {} });
  }
  return steps;
}

function wireProposal(protocol, body, wire, declarations, capabilities, options) {
  const { adapterNames, knowledge, planOnly, direct, malformed, boundPath } = options;
  const instructions = body.instructions ?? body.messages[0].content;
  const catalogs = instructions.split('\n').filter(line => line.startsWith('{') && line.endsWith('}')).map(line => JSON.parse(line));
  const contracts = catalogs.find(catalog => Object.hasOwn(catalog, adapterNames[0]));
  assert.deepEqual(contracts, Object.fromEntries(declarations.map(({ name, description, parameters }) => [name, { description, parameters }])));
  assert.match(instructions, /steps\[\]\.capability.*不得直接调用/u);
  assert.match(instructions, /parameters\.required/u);
  if (boundPath) assert.deepEqual(catalogs.find(catalog => Object.hasOwn(catalog, quantityName))[quantityName], quantitySchema);
  const steps = proposedSteps(capabilities, adapterNames, { knowledge, planOnly, boundPath });
  const plan = { goal: '本地验收操作', steps, missing: [], ...(!planOnly && { mode: 'execute' }) };
  if (malformed) delete steps.at(-1).arguments;
  assert.equal(new Validator(wire.parameters, '2019-09').validate(plan).valid, !malformed);
  const name = direct ? capabilities[0] : taskPlanName;
  const args = direct ? inputs[names[adapterNames.indexOf(name)]] : plan;
  return packet(protocol, '', [{ name, id: 'plan', args: JSON.stringify(args) }]);
}

async function setup(t, protocol, { run, knowledge = false, childProvider = false, adapterNames = names, typed = false } = {}) {
  const metrics = actionMetrics(t, protocol, { childProvider });
  let capabilities = adapterNames, selection, evidenceLive = true, declarations;
  const f = await fixture(t, async (_directory, store, account) => {
    const { pool } = store;
    await setupActionStorage(pool, account, adapterNames);
    const adapters = registrations(pool, run, adapterNames);
    declarations = adapters.map(({ definition }) => definition);
    store.localToolRegistrations = typed ? [quantityTool, ...adapters] : adapters;
    if (knowledge) store.knowledge = {
      evidence: () => passages(['合成记录单要求登记样本。']),
      validateEvidence: () => evidenceLive,
    };
    const candidates = [{ id: 'synthetic', base, protocol, model: 'scripted' }];
    store.answer = (reply, ...args) => responder({ reply }, { pool: candidates, knowledge: store.knowledge })(...args);
  }, { databaseAuth: true });
  const fetchHttp = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (!url.startsWith(base + '/')) return metrics.http(fetchHttp, url, options);
    assert.equal(new URL(url).pathname, protocol === 'chat' ? '/chat/completions' : '/responses');
    const body = JSON.parse(options.body);
    const functions = (body.tools ?? []).map(tool => tool.function ?? tool);
    const offered = functions.map(({ name }) => name);
    assert.ok(adapterNames.every(name => !offered.includes(name)));
    if (offered.length) metrics.provider('answer');
    const wire = functions.find(({ name }) => name === taskPlanName);
    if (wire) {
      if (typed) assert.ok(offered.includes(quantityName));
      return wireProposal(protocol, body, wire, declarations, capabilities, { adapterNames, knowledge, ...selection });
    }
    if (offered.length) return packet(protocol, '本轮没有执行操作。');
    const material = JSON.parse((body.messages ?? body.input).at(-1).content);
    metrics.provider(material.executionRequest ? 'task_intent' : Object.hasOwn(material, 'draft') ? 'audit' :
      material.taskExecution ? 'tool_summary' : 'other');
    if (material.executionRequest) assert.ok(!selection.planOnly);
    if (material.taskExecution && !Object.hasOwn(material, 'draft')) {
      assert.deepEqual(material.taskExecution.map(({ capability, status, data }) => ({ capability, status, data })),
        [...(selection.boundPath ? [{ capability: quantityName, status: 'completed', data: quantity }] : []),
          ...capabilities.map(capability => ({ capability, status: 'completed', data: receipts[names[adapterNames.indexOf(capability)]] }))]);
    }
    const text = material.executionRequest ? 'EXECUTE' : Object.hasOwn(material, 'draft') ? deliveryPacket(material) : answer;
    return packet(protocol, text, [], { stream: false });
  });
  return { ...f, metrics, checkpoint: (id, changes) => metrics.checkpoint(f.pool, () => readActionEffects(f.pool), id, changes),
    invalidateEvidence: () => { evidenceLive = false; },
    effects: () => readActionEffects(f.pool),
    async propose(tools, overrides = {}) {
      capabilities = tools;
      selection = overrides;
      const requestId = randomUUID();
      const question = selection.planOnly ? '只列出本地验收操作的方案。' : '请现在执行本地验收操作。';
      const response = await f.http('/api/chat', {
        progress: true, body: { requestId, lifecycle: 'durable', question },
      });
      const events = await Array.fromAsync(frames(response));
      return { ...events.at(-1), requestId };
    },
    async restart() {
      f.server.closeAllConnections();
      await new Promise(resolve => f.server.close(resolve));
      const auth = accountAuth(consoleAccounts(f.pool));
      const fleet = makeFleet([], '.', f.store);
      const server = chatServer({ store: f.store, channel: fleet.web, auth }).listen(0, '127.0.0.1');
      t.after(async () => { server.closeAllConnections(); server.close(); await fleet.close(); });
      await once(server, 'listening');
      const url = `http://127.0.0.1:${server.address().port}`;
      const cookie = await loginCookie(url);
      return (path, { body, progress } = {}) => metrics.http(fetchHttp, url + path, { method: body ? 'POST' : 'GET',
        headers: { origin: url, cookie, 'content-type': 'application/json', ...(progress && { accept: 'application/x-ndjson; progress=1' }) },
        ...(body && { body: JSON.stringify(body) }) });
    },
  };
}

const decision = (action, choice = 'approve') => ({
  actionId: action.id, expectedVersion: action.version, eventId: randomUUID(), decision: choice,
});

function summary(action, status, decisionRequestId) {
  return { action: { id: action.id, requestId: action.requestId, status, ...(decisionRequestId && { decisionRequestId }) } };
}

for (const protocol of mirror ? [] : ['chat', 'responses']) {
  test(`${protocol} independently authorizes two resolved local effects across a restart`, { timeout: 30000 }, async t => {
    const f = await setup(t, protocol);
    await f.checkpoint('baseline');
    const order = protocol === 'chat' ? names : [...names].reverse();
    const [firstTool, secondTool] = order;
    const planned = await f.propose(order, { planOnly: true });
    assert.equal(planned.type, 'done', JSON.stringify(planned));
    assert.deepEqual(planned.taskPlan.steps.map(step => step.capability), order);
    assert.deepEqual(planned.taskPlan.authorization.map(item => item.confirmationRequired), [true, true]);
    assert.equal(planned.action, undefined);
    assert.deepEqual(await (await f.http(endpoint(planned.requestId))).json(), { action: null });
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM web_task_attempts')).rows[0].count, 0);
    assert.deepEqual(await f.effects(), effectsAfter());
    await f.checkpoint('plan_only');
    for (const tool of order) {
      const direct = await f.propose([tool], { direct: true });
      assert.equal(direct.action, undefined);
      assert.deepEqual(await (await f.http(endpoint(direct.requestId))).json(), { action: null });
      assert.deepEqual(await f.effects(), effectsAfter());
    }
    await f.checkpoint('direct_bypass');
    const start = await f.propose(order);
    assert.equal(start.type, 'done', JSON.stringify(start));
    const action = start.action;
    const path = endpoint(action.requestId);
    assert.deepEqual(action.arguments, inputs[firstTool]);
    assert.equal(action.tool, firstTool);
    assert.equal(action.target, targets[firstTool]);
    assert.deepEqual(await f.effects(), effectsAfter());
    await f.checkpoint('before_consent');
    const owned = await f.http(path);
    assert.equal(owned.status, 200);
    assert.deepEqual(await owned.json(), { action });
    assert.equal((await f.http(path, { foreign: true })).status, 404);
    assert.equal((await f.http(path, { foreign: true, body: decision(action) })).status, 404);
    assert.equal((await f.http(path, { body: { ...decision(action), arguments: inputs[secondTool] } })).status, 422);
    assert.equal((await f.http(path, { body: { ...decision(action), expectedVersion: action.version + 1 } })).status, 409);
    assert.equal((await f.http(path, { body: decision(action), crossOrigin: 'https://foreign.invalid' })).status, 403);
    await f.checkpoint('foreign_and_tampered');
    const http = await f.restart();
    const recovered = await (await http(path)).json();
    assert.deepEqual(recovered.action, action);
    const history = await (await http('/api/chat/history?lifecycle=durable&threadId=' + action.threadId)).json();
    assert.equal(history.requests.find(item => item.id === action.requestId).actionAvailable, true);
    await assertSanitizedActionHistory(f, history, action);
    await f.checkpoint('sanitized_pending_history');
    const race = await Promise.all([decision(action), decision(action)].map(body => http(path, { body, progress: true })));
    assert.deepEqual(race.map(response => response.status).sort(), [200, 409]);
    const approved = await Array.fromAsync(frames(race.find(response => response.ok)));
    const second = approved.at(-1).action;
    assert.equal(second.tool, secondTool);
    assert.equal(second.target, targets[secondTool]);
    assert.deepEqual(second.arguments, inputs[secondTool]);
    assert.notEqual(second.workspace, action.workspace);
    assert.notEqual(second.impact, action.impact);
    assert.deepEqual(await f.effects(), effectsAfter(firstTool));
    await f.checkpoint('concurrent_first_approval', [1, Number(firstTool === names[0]), firstTool === names[1] ? 3 : 0]);
    const secondRequest = await http(endpoint(second.requestId), { body: decision(second), progress: true });
    const terminal = (await Array.fromAsync(frames(secondRequest))).at(-1);
    assert.equal(terminal.answer, answer);
    assert.deepEqual(await f.effects(), effectsAfter(...order));
    await f.checkpoint('independent_second_approval', [1, Number(secondTool === names[0]), secondTool === names[1] ? 3 : 0]);
    const completed = summary(action, 'completed', approved[0].id);
    assert.deepEqual(await (await http(path)).json(), completed);
    await f.pool.query("UPDATE action_grant SET workspace='other' WHERE tool=$1", [firstTool]);
    assert.deepEqual(await (await http(path)).json(), completed);
    assert.equal((await http(path, { body: decision(action) })).status, 409);
    await assertSanitizedActionHistory(f, await (await http('/api/chat/history?lifecycle=durable&threadId=' + action.threadId)).json(), action);
    await f.checkpoint('replay_and_sanitized_completed_history');
    f.metrics.emit(true);
  });

  test(`${protocol} plans a renamed protected capability from its typed dependency`, { timeout: 30000 }, async t => {
    const adapterNames = ['tag_' + randomUUID().replaceAll('-', ''), 'reserve_' + randomUUID().replaceAll('-', '')];
    const capability = adapterNames[1];
    const f = await setup(t, protocol, { adapterNames, typed: true });
    await f.checkpoint('baseline');
    for (const [overrides, reason] of [[{ malformed: true }, 'shape'], [{ boundPath: ['label'] }, 'bindings'],
      [{ boundPath: ['absent'] }, 'bindings']]) {
      const rejected = await f.propose([capability], overrides);
      assert.equal(rejected.type, 'error', JSON.stringify(rejected));
      assert.deepEqual(await (await f.http(endpoint(rejected.requestId))).json(), { action: null });
      const { id } = await finishedTrace(f.pool, rejected.requestId);
      const { rows } = await f.pool.query(`SELECT detail::jsonb->>'reason' AS reason FROM event
        WHERE trace_id=$1 AND stage='task.plan' AND status='rejected'`, [id]);
      assert.deepEqual(rows, [{ reason }]);
    }
    assert.equal((await f.pool.query('SELECT count(*)::int AS total FROM web_task_attempts')).rows[0].total, 0);
    await f.checkpoint('malformed_plans');
    const propose = async () => {
      const final = await f.propose([capability], { boundPath: ['count'] });
      assert.equal(final.type, 'done', JSON.stringify(final));
      const { action } = final;
      assert.deepEqual([action.requestId, action.status, action.stepId, action.tool, action.arguments, action.workspace, action.target],
        [final.requestId, 'pending', 'step0', capability, allocation, 'archive-room', 'archive-1']);
      assert.deepEqual(await (await f.http(endpoint(action.requestId))).json(), { action });
      assert.deepEqual(await f.effects(), effectsAfter());
      return action;
    };
    const declined = await propose();
    const declinePath = endpoint(declined.requestId);
    const response = await f.http(declinePath, { body: decision(declined, 'decline') });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), summary(declined, 'declined'));
    assert.equal((await f.http(declinePath, { body: decision(declined) })).status, 409);
    await f.checkpoint('typed_decline');
    const action = await propose();
    const path = endpoint(action.requestId);
    await f.pool.query("UPDATE action_grant SET evidence='v2' WHERE tool=$1", [capability]);
    assert.deepEqual(await (await f.http(path)).json(), summary(action, 'stale'));
    assert.equal((await f.http(path, { body: decision(action) })).status, 409);
    await f.checkpoint('typed_changed_grant');
    const current = await propose();
    const race = await Promise.all([decision(current), decision(current)]
      .map(body => f.http(endpoint(current.requestId), { body, progress: true })));
    assert.deepEqual(race.map(result => result.status).sort(), [200, 409]);
    const approved = (await Array.fromAsync(frames(race.find(result => result.ok)))).at(-1);
    assert.equal(approved.answer, answer);
    assert.deepEqual(await f.effects(), effectsAfter(names[1]));
    await f.checkpoint('typed_concurrent_approval', [1, 0, allocation.slotCount]);
  });
}

test(faultTitle('decline, cancellation, expiry, actor, workspace and evidence changes leave zero effects', 'chat'),
  { timeout: 30000 }, async t => {
  const f = await setup(t, faultProtocol('chat'));
  await f.checkpoint('baseline');
  const declined = (await f.propose([names[0]])).action;
  const decline = await f.http(endpoint(declined.requestId), { body: decision(declined, 'decline') });
  assert.equal(decline.status, 200);
  assert.deepEqual(await decline.json(), summary(declined, 'declined'));
  assert.deepEqual(await (await f.http(endpoint(declined.requestId))).json(), summary(declined, 'declined'));
  assert.equal((await f.http(endpoint(declined.requestId), { body: decision(declined) })).status, 409);
  await f.checkpoint('decline');
  const cancelled = (await f.propose([names[0]])).action;
  assert.equal((await f.http('/api/chat/requests/' + cancelled.requestId + '/stop', { method: 'POST' })).status, 200);
  assert.deepEqual(await (await f.http(endpoint(cancelled.requestId))).json(), summary(cancelled, 'cancelled'));
  assert.equal((await f.http(endpoint(cancelled.requestId), { body: decision(cancelled) })).status, 409);
  await f.checkpoint('cancel_before_consent');
  const stale = (await f.propose([names[1]])).action;
  const { rows: [grant] } = await f.pool.query('SELECT * FROM action_grant WHERE tool=$1', [names[1]]);
  for (const [field, changed] of [['workspace', 'other'], ['evidence', 'v2'], ['actor', randomUUID()]]) {
    await f.pool.query(`UPDATE action_grant SET ${field}=$2 WHERE tool=$1`, [names[1], changed]);
    assert.deepEqual(await (await f.http(endpoint(stale.requestId))).json(), summary(stale, 'stale'));
    assert.equal((await f.http(endpoint(stale.requestId), { body: decision(stale) })).status, 409);
    await f.pool.query(`UPDATE action_grant SET ${field}=$2 WHERE tool=$1`, [names[1], grant[field]]);
  }
  await f.checkpoint('grant_changed');
  await f.pool.query(`UPDATE web_task_events SET payload=jsonb_set(payload,'{proposal,expiresAt}','"2000-01-01T00:00:00.000Z"')
    WHERE request_id=$1`, [stale.requestId]);
  assert.deepEqual(await (await f.http(endpoint(stale.requestId))).json(), summary(stale, 'stale'));
  assert.equal((await f.http(endpoint(stale.requestId), { body: decision(stale) })).status, 409);
  assert.deepEqual(await f.effects(), effectsAfter());
  await f.checkpoint('expiry');
  f.metrics.emit(false);
});

for (const gap of ['before', 'after']) {
  test(faultTitle(`process loss ${gap} the write freezes the reserved step`, 'responses'), { timeout: 30000 }, async t => {
    const f = await setup(t, faultProtocol('responses'), { childProvider: true });
    await f.checkpoint('baseline');
    const { action } = await f.propose([names[0]]);
    await f.checkpoint('before_consent');
    const path = endpoint(action.requestId);
    const input = decision(action);
    // The crash fixture stops inside the approved dispatch, before any model request in that process.
    const script = fileURLToPath(new URL('./web-action-crash-process.mjs', import.meta.url));
    const crash = fork(script, [f.pool.options.database, gap], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const exited = once(crash, 'exit');
    const stop = async () => {
      if (crash.exitCode === null && crash.signalCode === null) crash.kill('SIGKILL');
      await exited;
    };
    t.after(stop);
    const [{ origin }] = await Promise.race([once(crash, 'message'), exited.then(() => assert.fail('Backend exited at startup'))]);
    const cookie = await loginCookie(origin);
    const boundary = once(crash, 'message').then(([message]) => message);
    const request = fetch(origin + path, { method: 'POST', signal: t.signal, body: JSON.stringify(input),
      headers: { cookie, origin, 'content-type': 'application/json', accept: 'application/x-ndjson' } })
      .then(response => Array.fromAsync(frames(response))).catch(error => error);
    assert.deepEqual(await Promise.race([boundary, request]), { gap });
    await stop();
    await request;
    await delay(taskLeaseMs + 50, undefined, { signal: t.signal });
    const http = await f.restart();
    assert.deepEqual(await (await http(path)).json(), summary(action, 'reconciliation', input.eventId));
    assert.equal((await http(path, { body: input })).status, 409);
    assert.deepEqual(await f.effects(), gap === 'before' ? effectsAfter() : effectsAfter(names[0]));
    await f.checkpoint('unknown_write_frozen', [1, Number(gap === 'after'), 0]);
    f.metrics.emit(false);
  });
}

test(faultTitle('stop racing an approved dispatch preserves the reservation and prevents a second dispatch', 'chat'),
  { timeout: 30000 }, async t => {
  const dispatch = Promise.withResolvers();
  const f = await setup(t, faultProtocol('chat'), { run: async (phase, { signal }) => {
    if (phase !== 'before') return;
    dispatch.resolve();
    if (!signal.aborted) await once(signal, 'abort');
    signal.throwIfAborted();
  } });
  await f.checkpoint('baseline');
  const { action } = await f.propose([names[0]]);
  const input = decision(action);
  const path = endpoint(action.requestId);
  const reading = Array.fromAsync(frames(await f.http(path, { body: input, progress: true })));
  assert.equal(await Promise.race([dispatch.promise, reading]), undefined);
  assert.deepEqual(await (await f.http(path)).json(), summary(action, 'running', input.eventId));
  const stopped = await f.http('/api/chat/requests/' + input.eventId + '/stop', { method: 'POST' });
  assert.equal((await stopped.json()).request.status, 'cancelled');
  assert.equal((await reading).at(-1).type, 'error');
  assert.deepEqual(await (await f.http(path)).json(), summary(action, 'reconciliation', input.eventId));
  assert.equal((await f.http(path, { body: input })).status, 409);
  assert.deepEqual(await f.effects(), effectsAfter());
  await f.checkpoint('stop_during_approved_dispatch', [1, 0, 0]);
  f.metrics.emit(false);
});

test(faultTitle('changed dependency evidence invalidates a resolved operation before dispatch', 'responses'),
  { timeout: 30000 }, async t => {
  const f = await setup(t, faultProtocol('responses'), { knowledge: true });
  await f.checkpoint('baseline');
  const proposed = await f.propose([names[0]]);
  assert.equal(proposed.type, 'done', JSON.stringify(proposed));
  const path = endpoint(proposed.action.requestId);
  assert.equal((await (await f.http(path)).json()).action.status, 'pending');
  f.invalidateEvidence();
  assert.deepEqual(await (await f.http(path)).json(), summary(proposed.action, 'stale'));
  assert.equal((await f.http(path, { body: decision(proposed.action) })).status, 409);
  assert.deepEqual(await f.effects(), effectsAfter());
  await f.checkpoint('dependency_revoked');
  f.metrics.emit(false);
});

test(faultTitle('approval compares exact resolved arguments even when the adapter normalizes them alike', 'chat'),
  { timeout: 30000 }, async t => {
  const f = await setup(t, faultProtocol('chat'));
  await f.checkpoint('baseline');
  const { action } = await f.propose([names[0]]);
  await f.pool.query(`UPDATE web_tasks SET graph=jsonb_set(graph,'{plan,steps,0,arguments,label,value}',to_jsonb($2::text))
    WHERE id=$1`, [action.taskId, specimen.label.toLowerCase()]);
  const path = endpoint(action.requestId);
  const response = await f.http(path, { body: decision(action), progress: true });
  const received = await Array.fromAsync(frames(response));
  assert.equal(received.at(-1).type, 'error');
  assert.equal(received.at(-1).code, 'WEB_ACTION_STALE');
  assert.deepEqual(await f.effects(), effectsAfter());
  await f.checkpoint('stored_argument_tamper');
  f.metrics.emit(false);
});
