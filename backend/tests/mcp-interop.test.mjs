import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { mcpAddresses, validEndpoint } from '../mcp-endpoint.mjs';
import { mcpConfig } from '../mcp-config.mjs';
import { normalizeCatalog, validMcpArguments } from '../mcp-catalog.mjs';
import { publicTools } from '../mcp-store.mjs';
import { resultPathValue } from '../task-result-schema.mjs';
import { actionAdapter, actionMembers, completedOperation, offerRevision } from '../mcp-actions.mjs';
import { publicWebAction, resolveWebAction } from '../web-task-actions.mjs';
import { callMcp, createMcpTurn, discoverMcp } from '../mcp-transport.mjs';
import { resumeWebAction } from '../web-task-graph.mjs';
import { taskAttemptIdentity, taskCapability } from '../web-task-receipts.mjs';
import { toolLoop } from '../tool-loop.mjs';
import { toolSuccess } from '../tool-result.mjs';
import { rpcFixture, rpcReply } from './mcp-fixture.mjs';

const schema = { type: 'object', properties: { label: { type: 'string' } }, required: ['label'] };
const operation = { name: 'annotate', inputSchema: schema, annotations: { readOnlyHint: false, destructiveHint: false } };
const config = { auth_mode: 'none', execution_ms: 3000, connect_ms: 1000, result_bytes: 2048 };

test('primitive constants remain exact in closed inputs and open results', () => {
  for (const [type, value, wrong] of [['string', 'completed', 'pending'], ['boolean', false, true],
    ['integer', 0, 1], ['number', 1.5, 2], ['null', null, 'null'], [undefined, 'fixed', 'other']]) {
    const shape = { type: 'object', properties: { field: { type, const: value } }, required: ['field'] };
    const tool = { name: 'record', inputSchema: shape, outputSchema: shape };
    const [{ definition, fingerprint }] = normalizeCatalog([tool], {});
    assert.equal(definition.schema.properties.field.const, value);
    assert.ok(validMcpArguments(definition.schema, { field: value }));
    assert.equal(validMcpArguments(definition.schema, { field: value, extra: true }), false);
    assert.ok(validMcpArguments(definition.output, { field: value, extra: true }));
    for (const projected of [definition.schema, definition.output]) {
      assert.equal(validMcpArguments(projected, { field: wrong }), false);
    }
    const changed = { ...shape, properties: { field: { type, const: wrong } } };
    assert.notEqual(normalizeCatalog([{ ...tool, outputSchema: changed }], {})[0].fingerprint, fingerprint);
  }
});

test('unsupported or sensitive constants block selection without disclosing their values', () => {
  const credential = 'private/value';
  for (const value of [credential, encodeURIComponent(credential), 'Bearer hidden', {}, [], 42]) {
    const shape = { type: 'object', properties: { field: { type: 'string', const: value } } };
    for (const key of ['inputSchema', 'outputSchema']) {
      const tools = publicTools(normalizeCatalog([{ ...operation, [key]: shape }], { credential }));
      assert.equal(tools[0].canWrite, false);
      assert.doesNotMatch(JSON.stringify(tools), /private|hidden/u);
    }
  }
});

test('ordinary confirmation stays bounded while the separate card arguments remain exact', async () => {
  const fields = { item: 'X', label: 'blue', note: '长'.repeat(2200) };
  const inputSchema = { type: 'object', properties: Object.fromEntries(Object.keys(fields).map(key => [key, { type: 'string' }])) };
  const [tool] = normalizeCatalog([{ ...operation, inputSchema, description: '设置标签'.repeat(200) }], {});
  const write = { ...tool, remote_name: tool.name, server_name: '示例', risk: 'R1', server_revision: 1, tool_revision: 1 };
  const actor = { id: 'user', version: 1, viewer: { live: () => true } };
  const db = { query: async () => ({ rows: [{ execution_revision: 1, enabled: true, state: 'approved' }] }) };
  const { resolveAction } = actionAdapter([write], actor);
  const resolved = await resolveWebAction(resolveAction, db, { accountId: actor.id }, fields);
  assert.ok(resolved);
  assert.match(resolved.target, /"item":"X"/u);
  assert.match(resolved.impact, /^annotate · 设置标签/u);
  assert.match(resolved.impact, /"label":"blue"/u);
  assert.doesNotMatch(resolved.impact, /"item"|长|R[12]/u);
  assert.ok(Buffer.byteLength(resolved.target + resolved.impact) < 512);
  assert.deepEqual(publicWebAction({ arguments: fields, resolved }).arguments, fields);
});

test('personal write previews keep the version and bind the stored risk without displaying it', async () => {
  const actor = { id: 'user', version: 1, viewer: { live: () => true } };
  const db = { query: async () => ({ rows: [{ execution_revision: 1, revision: 1, enabled: true, state: 'approved' }] }) };
  const offer = { server_id: 's', server_name: '示例', server_revision: 1, tool_revision: 1, config_revision: 1,
    personal: true, grant_id: 'grant', definition: { schema } };
  const preview = { ...offer, id: 'preview' };
  const receipt = { ...offer, id: 'receipt' };
  const value = { target: '物品 X', impact: '更新标签', version: 'v5' };
  const lookup = () => ({ execute: () => toolSuccess('preview', { value }) });
  const args = { label: 'blue' };
  const confirmations = [];
  for (const risk of ['R1', 'R2']) {
    const write = { ...offer, id: 'write', remote_name: operation.name, risk };
    const adapter = actionAdapter([write, preview, receipt], actor, lookup);
    await adapter.loadPreview(args);
    const resolved = await resolveWebAction(adapter.resolveAction, db, { accountId: actor.id }, args);
    const card = publicWebAction({ resolved, arguments: args });
    assert.equal(card.target, value.target);
    assert.equal(card.impact, 'annotate · 更新标签（版本 v5）');
    confirmations.push(resolved);
  }
  assert.notEqual(confirmations[0].evidence, confirmations[1].evidence);
});

function trust(t, entries) {
  const previous = process.env.ROBOT_MCP_TRUSTED_ENDPOINTS;
  t.after(() => {
    if (previous === undefined) delete process.env.ROBOT_MCP_TRUSTED_ENDPOINTS;
    else process.env.ROBOT_MCP_TRUSTED_ENDPOINTS = previous;
  });
  process.env.ROBOT_MCP_TRUSTED_ENDPOINTS = JSON.stringify(entries);
}

test('only exact trusted loopback URLs and approved private HTTPS destinations can bypass public addresses', async t => {
  const endpoint = 'http://127.0.0.1:9123/mcp';
  const privateUrl = 'https://private.internal/mcp';
  trust(t, [endpoint, privateUrl, 'http://localhost:9123/mcp', 'http://127.0.0.1/*']);
  assert.equal(mcpConfig({ name: 'Example', endpoint }).endpoint, endpoint);
  for (const url of [endpoint + '/', endpoint + '?x', endpoint + '#', endpoint + '/../mcp',
    'http://localhost:9123/mcp', 'http://127.0.0.1:9124/mcp', 'http://127.0.0.1/mcp', 'http://127.1:9123/mcp']) {
    assert.equal(validEndpoint(url), false, url);
  }
  const local = [{ address: '10.2.3.4', family: 4 }];
  assert.deepEqual(await mcpAddresses(privateUrl, { resolve: async () => local }), local);
  await assert.rejects(mcpAddresses(privateUrl + '/other', { resolve: async () => local }));
  await assert.rejects(mcpAddresses(privateUrl, { resolve: async () => [...local, { address: '93.184.215.14', family: 4 }] }));
  await assert.rejects(mcpAddresses(privateUrl, { resolve: async () => [{ address: '169.254.169.254', family: 4 }] }));
});

test('modern-only HTTP rejects legacy initialization and requires stateless headers and metadata on each RPC', async t => {
  const received = [];
  const server = createServer(async (req, res) => {
    const { id, method, params } = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    if (method === 'initialize') return res.writeHead(400).end();
    received.push({ method, params, headers: req.headers });
    const result = method === 'server/discover' ? { supportedVersions: ['2026-07-28'], capabilities: { tools: {} } }
      : method === 'tools/list' ? { tools: [operation] } : { structuredContent: { accepted: true } };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  }).listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  const endpoint = 'http://127.0.0.1:' + server.address().port + '/mcp';
  trust(t, [endpoint]);
  const settings = { ...config, endpoint };
  assert.deepEqual(await discoverMcp(settings), [operation]);
  const turn = createMcpTurn();
  t.after(turn.close);
  const result = await turn.call(settings, 'annotate', { label: 'A' }, {});
  assert.equal(result.structuredContent.accepted, true);
  assert.deepEqual(received.map(entry => entry.method), ['server/discover', 'tools/list', 'server/discover', 'tools/call']);
  for (const { headers, params, method } of received) {
    assert.equal(headers['mcp-method'], method);
    assert.equal(headers['mcp-name'], params.name);
    assert.equal(headers['mcp-session-id'], undefined);
    assert.equal(headers['mcp-protocol-version'], '2026-07-28');
    assert.equal(params._meta['io.modelcontextprotocol/protocolVersion'], '2026-07-28');
    assert.deepEqual(params._meta['io.modelcontextprotocol/clientCapabilities'], {});
    assert.equal(params._meta['lab.example/operationId'], undefined);
  }
});

for (const protocolVersion of ['2025-03-26', '2025-06-18', '2025-11-25']) {
  test('negotiated legacy HTTP version ' + protocolVersion, async () => {
    const methods = [];
    const transport = rpcFixture((_, options, { method }) => {
      methods.push(method);
      if (method === 'initialize') return rpcReply(options, { protocolVersion });
      assert.equal(options.headers['mcp-protocol-version'], protocolVersion);
      return rpcReply(options, { content: [{ type: 'text', text: 'done' }] });
    });
    await callMcp({ ...config, endpoint: 'https://public.example.org/mcp' }, 'read', {}, transport);
    assert.deepEqual(methods, ['initialize', 'notifications/initialized', 'tools/call']);
  });
}

test('metadata and hints never grant authority or override an explicitly destructive definition', () => {
  const enhanced = { ...operation, _meta: { 'lab.example/action': { preview: 'preview', receipt: 'receipt' } } };
  const tools = normalizeCatalog([operation, { ...operation, name: 'unclassified', annotations: {} },
    { ...operation, name: 'unsafe', annotations: { destructiveHint: true } },
    { ...operation, name: 'invalid', inputSchema: { ...schema, $ref: '#' } }], {});
  assert.deepEqual(publicTools(tools).map(tool => [tool.canRead, tool.canWrite, tool.risk]), [
    [false, true, null], [true, true, null], [false, false, null], [false, false, null],
  ]);
  const [profile] = normalizeCatalog([enhanced], {});
  assert.notEqual(profile.fingerprint, tools[0].fingerprint);
  assert.equal(actionMembers(profile, []), undefined);
  const approved = { ...profile, risk: 'R2', personal: true, grant_id: 'grant', server_id: 's' };
  const helper = { server_id: 's', grant_id: 'grant', personal: true, remote_name: 'preview', definition: { schema } };
  const receipt = { ...helper, remote_name: 'receipt', definition: { schema: { properties: { operationId: { type: 'string' } } } } };
  assert.equal(actionMembers(approved, [helper]), undefined);
  assert.equal(actionMembers(approved, [helper, { ...receipt, server_id: 'foreign' }]), undefined);
  assert.deepEqual(actionMembers(approved, [helper, receipt]), [approved, helper, receipt]);
});

test('a resumed protected task verifies external evidence and only credits the reserved change', async () => {
  const evidence = [], changes = [];
  const read = { id: 'r', capability: 'lookup', goal: '查询物品', dependsOn: [], arguments: {} };
  const edit = { id: 'w', capability: 'tag', goal: '标记物品', dependsOn: ['r'],
    arguments: { item: { source: 'result', ref: 'r', path: ['items', 0] } } };
  const result = items => toolSuccess('lookup', { source: 'untrusted_external_data', value: { items, record: 'one' } });
  let items = ['one'];
  const base = { external: true, managesAttempts: true, validate: () => true };
  const lookup = { ...base, effect: 'read', definition: { name: 'lookup' }, execute: async () => result(items) };
  const tag = { ...base, effect: 'staged_write', definition: { name: 'tag' }, resolveAction: () => {},
    async execute(args, { reserveAction }) {
      const action = await reserveAction();
      changes.push([action.id, args]);
      return toolSuccess('tag', { source: 'untrusted_external_data', value: { done: true } });
    } };
  const graph = { plan: { steps: [read, edit] }, batches: [['r'], ['w']], revisions: { r: taskCapability(lookup), w: taskCapability(tag) } };
  const identity = taskAttemptIdentity(read, lookup, {}, new Map());
  const checkpoint = { attempts: new Map([['r', { identity, receipt: { result: result(items) } }]]),
    reserveAction: async () => ({ id: 'approved' }), settle: async () => true };
  const client = { select: async run => run({ protocol: 'chat', model: 'synthetic' }),
    postCandidate: async () => ({ response: { ok: true }, parsed: { text: '已标记', toolCalls: [], protocol: 'chat', finishReason: 'stop' } }) };
  const run = () => {
    const deadline = performance.now() + 60000;
    const signal = AbortSignal.timeout(3000);
    const tasks = { adopt: async () => ({ graph, signal, deadline, inputs: {}, checkpoint, approvedStep: 'w', goal: '查找并标记' }) };
    return resumeWebAction(client, { signal, deadline, toolLoop: toolLoop(), tasks, onMcpResult: item => evidence.push(item.tool) }, [], '',
      () => ({ offer: name => ({ lookup, tag })[name] }));
  };
  assert.equal(await run(), '已标记');
  assert.deepEqual(evidence, ['lookup', 'tag']);
  items = ['two'];
  await assert.rejects(run(), { status: 409 });
  items = ['one', 'two'];
  checkpoint.attempts.get('r').receipt.result = result(items);
  await assert.rejects(run(), { status: 422 });
  edit.arguments.item = { source: 'literal', value: 'one' };
  await assert.rejects(run(), { status: 422 });
  assert.deepEqual(changes, [['approved', { item: 'one' }]]);
  edit.arguments.item = { source: 'result', ref: 'r', path: ['record'] };
  assert.equal(await run(), '已标记');
});

test('bounded JSON Schema identifiers and optional fixed-width segments validate both input and output', () => {
  const shape = pattern => ({ type: 'object', properties: { field: { type: 'string', pattern } }, required: ['field'] });
  const [item, rejected] = normalizeCatalog([
    { name: 'query', inputSchema: shape('^Z[0-9]{3}$'), outputSchema: shape('^(?:[0-9]{2}-[0-9]{4})?$') },
    { name: 'unknown', inputSchema: shape('^(?:a+)+$') },
  ], {});
  assert.equal(validMcpArguments(item.definition.schema, { field: 'Z017' }), true);
  assert.equal(validMcpArguments(item.definition.schema, { field: 'Z01' }), false);
  assert.equal(validMcpArguments(item.definition.output, { field: '10-0001' }), true);
  assert.equal(validMcpArguments(item.definition.output, { field: 'invalid' }), false);
  assert.equal(rejected.definition.schema, null);
});

test('enhanced operations require matching, uncontradicted completion evidence', () => {
  const operationId = 'operation';
  const success = { operationId, status: 'completed' };
  assert.ok(completedOperation(success, operationId));
  for (const status of [undefined, 'unknown', 'pending', 'failed']) {
    assert.equal(completedOperation({ operationId, status }, operationId), false);
  }
  for (const contradiction of [{ operationId: 'unrelated' }, { success: false }, { found: false }, { ok: false },
    { pending: true }, { error: 'failed' }, { failed: true }, { isError: true }, { completed: false }]) {
    assert.equal(completedOperation({ ...success, ...contradiction }, operationId), false);
  }
});

test('personal revision tracks authority and definitions independently of administrative refresh', () => {
  const original = { personal: true, config_revision: 4, server_revision: 1, grant_id: 'g', server_id: 's', fingerprint: 'f' };
  assert.deepEqual(offerRevision(original), offerRevision({ ...original, config_revision: 5 }));
  for (const key of ['server_revision', 'server_id', 'grant_id', 'fingerprint', 'tool_revision', 'dispatch_revision', 'tool_dispatch_revision']) {
    assert.notDeepEqual(offerRevision(original), offerRevision({ ...original, [key]: 'changed' }));
  }
});

test('valid open MCP results preserve extra fields but inputs and closed outputs stay strict', () => {
  const field = { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] };
  const data = { value: { a: 'ok', extension: 'extra' }, other: 2 };
  for (const additionalProperties of [undefined, true, false]) {
    const spec = { type: 'object', properties: { value: { ...field, additionalProperties } }, required: ['value'], additionalProperties };
    const shape = JSON.parse(JSON.stringify(spec));
    const [{ definition }] = normalizeCatalog([{ name: 'lookup', inputSchema: shape, outputSchema: shape }], {});
    assert.equal(validMcpArguments(definition.schema, data), false);
    assert.equal(validMcpArguments(definition.output, data), additionalProperties !== false);
    assert.equal(resultPathValue(data, [], definition.output), additionalProperties === false ? undefined : data);
    assert.equal(validMcpArguments(definition.output, { value: { a: 5 } }), false);
  }
});
