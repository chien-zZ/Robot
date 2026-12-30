import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { packet } from './knowledge-handoff-fixture.mjs';
import { followUpFixture } from './mcp-outcome-fixture.mjs';
import { deliveryPacket } from './review-packets.mjs';

test('authenticated web replay hides unapproved writes and preserves the read-only result', async t => {
  const base = 'https://scripted.invalid';
  const { web, ask, calls, server } = await followUpFixture(t, { base, protocol: 'chat', model: 'fixture', id: 'synthetic' });
  const http = globalThis.fetch;
  const answer = '已查到杭州云舟智造。本轮只能查询，未保存跟进记录，请在原服务手动填写。';
  let audits = 0;
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (String(url).startsWith(web.origin + '/')) return http(url, options);
    assert.equal(String(url), base + '/chat/completions');
    assert.doesNotMatch(options.body, /hidden_change/u);
    const { messages, tools, stream } = JSON.parse(options.body);
    if (messages.at(-1).role === 'tool') return packet('chat', answer, [], { stream });
    if (tools?.length) {
      const { name } = tools.find(tool => tool.function.description?.startsWith('lookup_customer:')).function;
      return packet('chat', '', [{ name, id: 'lookup', args: '{"name":"杭州云舟智造"}' }], { stream });
    }
    const input = JSON.parse(messages.at(-1).content);
    assert.equal(input.externalOutcome.reads[0].readOnly, true);
    audits++;
    return packet('chat', deliveryPacket(input), [], { stream: false });
  });
  assert.deepEqual(await ask(), { type: 'done', answer });
  const { request } = await ask();
  assert.deepEqual([request.status, request.answer], ['completed', answer]);
  assert.deepEqual(calls, ['lookup_customer']);
  assert.equal(audits, 1);

  const path = '/' + server.id;
  const { tools, revision } = await web.call(path + '/tools');
  const { name, fingerprint } = tools.find(row => row.name === 'lookup_customer');
  const saved = await web.call(path + '/tools/save', { revision, selections: [{ name, fingerprint, personal: true }] });
  async function open() {
    const turn = await web.store.mcp.turn(web.actor, randomUUID(), t.signal, undefined, async () => {}, { guidance: true });
    t.after(turn.close);
    return turn;
  }
  const grant = { revision: saved.revision, accountId: web.userId, secret: 'test-only' };
  for (const status of ['required', 'expired']) {
    const turn = await open();
    assert.deepEqual(turn.describeAccess([]), { reads: [], unlinked: [status] });
    await turn.assertModelEvidence();
    await turn.assertDelivery();
    assert.equal((await web.post('/api/me/mcp' + path + '/connect', grant, web.user)).status, 200);
    const stale = { status: 409, details: { code: 'MCP_REVOKED' } };
    await assert.rejects(turn.assertModelEvidence(), stale);
    await assert.rejects(turn.assertDelivery(), stale);
    assert.equal((await open()).describeAccess([]).reads.length, 1);
    await web.pool.query('UPDATE mcp_grants SET expires_at=clock_timestamp() WHERE account_id=$1', [web.userId]);
  }
  assert.deepEqual(calls, ['lookup_customer']);
});
