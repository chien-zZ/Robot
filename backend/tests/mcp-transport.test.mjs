import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeCatalog, mcpData, validMcpArguments } from '../mcp-catalog.mjs';
import { callMcp, discoverMcp } from '../mcp-transport.mjs';
import { rpcFixture, rpcReply } from './mcp-fixture.mjs';

const endpoint = 'https://tools.example.org/mcp';
const config = { endpoint, auth_mode: 'none', connect_ms: 1000, execution_ms: 2000, result_bytes: 1024 };
const schema = { type: 'object', properties: { name: { type: 'string', minLength: 1 } }, required: ['name'] };
const sample = { name: 'read_value', inputSchema: schema, annotations: { readOnlyHint: true, idempotentHint: true } };

test('a shorter access token cannot leave the rest of a session ID in an MCP result', () => {
  const access = 'private-new';
  const session = access + '-session';
  const structuredContent = { sessions: [access, session, 'received ' + session, 'keep-session'] };
  for (const secrets of [[access, session], [session, access]]) {
    assert.deepEqual(mcpData({ structuredContent }, secrets, 1024).value.sessions,
      ['[已隐藏]', '[已隐藏]', 'received [已隐藏]', 'keep-session']);
  }
});

test('only matching numeric credentials are hidden in text and structured results', () => {
  const secrets = ['private-access', '123456789', '0'];
  const text = [{ type: 'text', text: '123456789' }];
  assert.equal(mcpData({ content: text }, secrets, 1024).value, '[已隐藏]');
  const structuredContent = { 'private-access': [123456789, 1234567891, 0, 7, false, 'echo 123456789'] };
  assert.deepEqual(mcpData({ structuredContent }, secrets, 1024).value,
    { '[已隐藏]': ['[已隐藏]', 1234567891, '[已隐藏]', 7, false, 'echo [已隐藏]'] });
});

test('MCP paginates JSON and SSE on one pinned TLS destination and opaque session', async () => {
  const methods = [];
  const tools = await discoverMcp({ ...config, auth_mode: 'query', auth_name: 'key', credential: 'fixture-only' },
    rpcFixture((url, options, { method, params }) => {
      methods.push(method);
      assert.equal(url.searchParams.get('key'), 'fixture-only');
      assert.deepEqual(options.addresses, [{ address: '93.184.215.14', family: 4 }]);
      if (method === 'initialize') return rpcReply(options, undefined, { headers: { 'mcp-session-id': 'test-session' } });
      assert.equal(options.headers['mcp-session-id'], 'test-session');
      assert.equal(options.headers['mcp-protocol-version'], '2025-06-18');
      if (method !== 'tools/list') return rpcReply(options);
      const result = params.cursor ? { tools: [{ ...sample, name: 'another_tool' }] } : { tools: [sample], nextCursor: 'second' };
      return rpcReply(options, result, { sse: Boolean(params.cursor) });
    }));
  assert.deepEqual(methods, ['initialize', 'notifications/initialized', 'tools/list', 'tools/list']);
  assert.deepEqual(tools.map(tool => tool.name), ['read_value', 'another_tool']);
});

test('MCP refuses private and mixed DNS answers before presenting credentials', async () => {
  const denySend = async () => assert.fail('a request must not reach transport');
  for (const address of ['127.0.0.1', '169.254.169.254', '100.64.0.1', '::ffff:127.0.0.1', 'fc00::1']) {
    await assert.rejects(discoverMcp(config, { send: denySend,
      resolve: async () => [{ address: '93.184.215.14', family: 4 }, { address, family: address.includes(':') ? 6 : 4 }],
    }), { code: 'endpoint' });
  }
});

for (const [statusCode, code] of [[302, 'http'], [401, 'auth'], [429, 'rate_limited'], [500, 'upstream']]) {
  test(`MCP classifies HTTP ${statusCode} without using the remote error body`, async () => {
    await assert.rejects(discoverMcp(config, rpcFixture((_, options) =>
      rpcReply(options, { response: 'secret' }, { statusCode, headers: { 'retry-after': '90' } }))), error =>
      error.code === code && error.message === code && (statusCode !== 429 || error.retryAt > new Date()));
  });
}

test('MCP fails discovery atomically for repeated cursors and bounds oversized tool frames', async () => {
  await assert.rejects(discoverMcp(config, rpcFixture((_, options, { method }) => rpcReply(options,
    method === 'tools/list' ? { tools: [sample], nextCursor: 'same' } : undefined))), { code: 'malformed' });
  await assert.rejects(callMcp(config, sample.name, { name: 'fixture' }, rpcFixture((_, options, { method }) =>
    rpcReply(options, method === 'tools/call' ? { content: [{ type: 'text', text: 'x'.repeat(3000) }] } : undefined, { sse: true }))),
  { code: 'oversized' });
});

test('MCP schemas fail closed and read results remain isolated from operation control fields', () => {
  const [read, write, unsupported] = normalizeCatalog([sample, { ...sample, name: 'no_read_hint', annotations: {} },
    { ...sample, name: 'unsupported', inputSchema: { ...schema, $ref: 'https://example.org/schema' } }], config);
  assert.equal(read.definition.readOnly, 'declared');
  assert.equal(write.definition.readOnly, 'attestation_required');
  assert.equal(write.definition.retrySafe, false);
  assert.equal(unsupported.definition.schema, null);
  assert.ok(validMcpArguments(read.definition.schema, { name: '杭州' }));
  assert.equal(validMcpArguments(read.definition.schema, { name: '', unknown: true }), false);
  assert.throws(() => mcpData({ isError: true, content: [] }, '', 1024), { code: 'tool_error' });
  assert.throws(() => mcpData({ structuredContent: { results: [] } }, '', 1024), { code: 'no_data' });
  assert.throws(() => mcpData({ content: 'invalid' }, '', 1024), { code: 'malformed' });
  assert.deepEqual(mcpData({ structuredContent: { ok: true, reminder: 'fixture-seal', token: 'credential' } }, 'fixture-seal', 1024),
    { source: 'untrusted_external_data', value: { ok: true, reminder: '[已隐藏]', token: '[已隐藏]' } });
});

test('MCP distinguishes malformed result content from empty and plain text', () => {
  assert.throws(() => mcpData({}, '', 1024), { code: 'malformed' });
  for (const structuredContent of [null, [], 'text', 2, false]) {
    assert.throws(() => mcpData({ structuredContent }, '', 1024), { code: 'malformed' });
  }
  for (const content of [[{ type: 'text' }], [{ type: 'text', text: 42 }], [{ type: 'text', text: '{"value":' }]]) {
    assert.throws(() => mcpData({ content }, '', 1024), { code: 'malformed' });
  }
  assert.throws(() => mcpData({ content: [{ type: 'text', text: ' ' }] }, '', 1024), { code: 'no_data' });
  const metadata = { results: null, query: 'fixture', query_time_ms: 0.5, generationtime_ms: 0.8 };
  assert.throws(() => mcpData({ structuredContent: metadata }, '', 1024), { code: 'no_data' });
  assert.equal(mcpData({ structuredContent: { ...metadata, forecast: 'clear' } }, '', 1024).value.forecast, 'clear');
  assert.throws(() => mcpData({ structuredContent: { ...metadata, error: 'fixture' } }, '', 1024), { code: 'tool_error' });
  assert.equal(mcpData({ content: [{ type: 'text', text: 'Plain result' }] }, '', 1024).value, 'Plain result');
});
