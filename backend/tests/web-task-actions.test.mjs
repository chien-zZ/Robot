import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { chatServer } from '../console-api.mjs';
import { createLocalToolRegistry } from '../local-tool-registry.mjs';
import { toolSuccess } from '../tool-result.mjs';
import { actionStatus, publicWebAction } from '../web-task-actions.mjs';
import { taskAttemptIdentity } from '../web-task-receipts.mjs';
import { accountClient, accountFixture, loginCookie } from './account-fixtures.mjs';

test('versioned protected adapters are only offered to durable Web tasks and reject direct calls', async () => {
  let writes = 0;
  const definition = { type: 'function', name: 'mark_sample', description: 'Mark one sample', strict: false,
    parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false } };
  const entry = { definition, effect: 'staged_write', available: () => true, taskRevision: 1,
    authorization: { resolve() {} }, canonicalArguments: () => ({}),
    run: args => { writes++; return toolSuccess(definition.name, args); } };
  assert.throws(() => createLocalToolRegistry([{ ...entry, effect: 'read' }]), /Invalid local action/u);
  assert.throws(() => createLocalToolRegistry([{ ...entry, taskRevision: undefined }]), /Invalid local action/u);
  const registry = createLocalToolRegistry([entry]);
  assert.equal(registry.forTurn({ options: {} }).offer(definition.name), undefined);
  const turn = registry.forTurn({ options: { tasks: { actions: true } } });
  const offer = turn.offer(definition.name);
  assert.deepEqual(turn.definitions, []);
  assert.deepEqual(turn.protectedOffers, [offer]);
  assert.equal((await turn.execute(definition.name, { value: 'A' })).error.code, 'ACTION_REQUIRED');
  assert.equal(writes, 0);
  const step = { capability: definition.name, dependsOn: [] };
  const identity = value => taskAttemptIdentity(step, offer, { value }, new Map());
  assert.notEqual(identity('A').input, identity('a').input);
});

test('an approved reservation with no confirmed receipt becomes reconciliation after its lease ends', () => {
  const proposal = { id: 'action', version: 2 };
  const pending = { proposal, state: 'paused', version: 2, expired: false };
  assert.equal(actionStatus(pending), 'pending');
  assert.equal(actionStatus({ ...pending, expired: true }), 'stale');
  assert.equal(actionStatus({ ...pending, version: 3 }), 'stale');
  assert.equal(actionStatus({ ...pending, decision: { value: 'decline' } }), 'declined');
  const running = { ...pending, state: 'running', owner: 'owner', live: true,
    decision: { value: 'approve', eventId: 'owner' }, reservedAction: proposal.id };
  assert.equal(actionStatus(running), 'running');
  assert.equal(actionStatus({ ...running, live: false }), 'reconciliation');
  assert.equal(actionStatus({ ...running, live: false, confirmed: 'true' }), 'completed');
});

test('the same authenticated action path dispatches GET and POST and rejects invalid JSON decisions', async t => {
  const { auth, users } = accountFixture();
  const accountId = users.values().next().value.id;
  const id = randomUUID();
  const tool = 'mark_sample';
  const resolved = { actor: accountId, workspace: 'samples', target: 'target', impact: 'impact', evidence: 'version' };
  const proposal = { id: randomUUID(), requestId: id, accountId, threadId: randomUUID(), taskId: randomUUID(),
    requestAttempt: 1, credentialVersion: 0, version: 2, adapterRevision: 1, tool, arguments: { value: 'A' }, resolved };
  const adapter = { definition: { name: tool }, taskRevision: 1, authorization: { resolve: () => resolved } };
  const lookups = [];
  let recorded;
  const query = async (sql, params) => {
    if (sql.includes("e.payload->'proposal' AS proposal")) return { rows: [{ proposal, state: 'paused', version: 2, decision: recorded }] };
    if (sql.includes('FROM console_accounts a')) return { rows: [{ status: 'active', credential_version: 0 }] };
    if (sql.startsWith('UPDATE web_task_events')) recorded = JSON.parse(params[2]).decision;
    if (sql.includes('FROM web_task_attempts')) return { rows: [] };
    assert.match(sql, /^(BEGIN|COMMIT|ROLLBACK|SELECT|UPDATE web_task)/u);
    return { rows: [{}] };
  };
  const pool = { connect: async () => ({ query, release() {} }) };
  const requests = {
    hasTaskLinks: async () => true,
    get(account, requestId) { lookups.push([account, requestId]); return { id: requestId }; },
  };
  const endpoint = '/api/chat/requests/' + id + '/action';
  const store = { pool, localToolRegistrations: [adapter] };
  const history = [{ question: '原问题', reply: '已保存的答复' }];
  const channel = { threads: { requests, resolve: async () => 'legacy' }, transcript: async account => {
    assert.equal(account, accountId);
    return history;
  } };
  const historyClient = await accountClient(t, chatServer({ auth, channel }));
  const historyCookie = await loginCookie(historyClient.origin);
  const stored = await historyClient.request('/api/chat/history', { cookie: historyCookie });
  assert.equal(stored.status, 200);
  assert.deepEqual(await stored.json(), { history });
  assert.equal((await historyClient.request(endpoint, { cookie: historyCookie })).status, 404);

  const client = await accountClient(t, chatServer({ auth, store, channel }));
  const cookie = await loginCookie(client.origin);
  assert.equal((await client.request(endpoint)).status, 401);
  const get = await client.request(endpoint, { cookie });
  assert.equal(get.status, 200);
  assert.deepEqual((await get.json()).action.arguments, proposal.arguments);
  const decision = { actionId: proposal.id, expectedVersion: 2, eventId: randomUUID(), decision: 'decline' };
  assert.equal((await client.post(endpoint, { ...decision, arguments: { value: 'tampered' } }, cookie)).status, 422);
  assert.equal((await client.request(endpoint, { method: 'POST', body: decision, cookie, site: 'https://foreign.invalid' })).status, 403);
  const post = await client.post(endpoint, decision, cookie);
  assert.equal(post.status, 200);
  const summary = { action: { id: proposal.id, requestId: id, status: 'declined' } };
  assert.deepEqual(await post.json(), summary);
  assert.deepEqual(lookups.map(([, requestId]) => requestId), [id, id]);
  assert.deepEqual(await (await client.request(endpoint, { cookie })).json(), summary);
});

test('only a pending action projects the resolved tool, parameters and workspace', () => {
  const proposal = { id: 'action', requestId: 'request', tool: 'sample_tool', version: 2,
    arguments: { value: 'sample' }, resolved: { workspace: 'workspace', target: 'target', impact: 'impact' } };
  assert.deepEqual(publicWebAction(proposal).arguments, proposal.arguments);
  for (const status of ['stale', 'declined', 'cancelled', 'running', 'completed', 'reconciliation']) {
    assert.deepEqual(publicWebAction(proposal, status), { id: proposal.id, requestId: proposal.requestId, status });
  }
});
