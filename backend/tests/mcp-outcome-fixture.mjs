import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { adminFixture, provision } from './mcp-admin-fixture.mjs';
import { httpsMcpFixture, replyMcp } from './mcp-https-fixture.mjs';

export const followUp = '我今天跟进了帮我填写杭州云舟智造，对方暂停了与我们的合作，帮我填写一下跟进记录';
const inputSchema = { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] };
const lookup = { name: 'lookup_customer', description: '按客户名称查询客户', inputSchema, annotations: { readOnlyHint: true } };
const hidden = { name: 'hidden_change', inputSchema, annotations: { readOnlyHint: false } };

export async function followUpFixture(t, settings) {
  const calls = [];
  const wire = await httpsMcpFixture(t, (_, res, request) => {
    if (request.method === 'tools/list') return replyMcp(res, request, { tools: [lookup, hidden] });
    if (request.method !== 'tools/call') return replyMcp(res, request);
    calls.push(request.params.name);
    assert.equal(request.params.name, lookup.name);
    return replyMcp(res, request, { structuredContent: { name: '杭州云舟智造', id: 'synthetic' } });
  });
  const web = await adminFixture(t, wire.network, settings);
  const config = { name: '合成客户记录', endpoint: wire.target.endpoint };
  const server = await provision(web.call, config, [lookup.name]);
  const requestId = randomUUID();
  async function ask() {
    const response = await web.request('/api/chat', { method: 'POST', cookie: web.user, headers: { Accept: 'application/x-ndjson' },
      body: { lifecycle: 'durable', requestId, mode: 'model', question: followUp } });
    assert.equal(response.status, 200);
    return (await response.text()).trim().split('\n').map(line => JSON.parse(line)).at(-1);
  }
  return { web, ask, calls, server };
}
