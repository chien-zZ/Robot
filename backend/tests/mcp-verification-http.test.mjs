import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { installTracing, openTraceStore, traced } from '../agent-trace.mjs';
import { actionReceipt } from '../mcp-actions.mjs';
import { adminFixture } from './mcp-admin-fixture.mjs';
import { httpsMcpFixture, replyMcp } from './mcp-https-fixture.mjs';

const inputSchema = { type: 'object', properties: { ref: { type: 'string' } }, required: ['ref'] };
const read = name => ({ name, inputSchema, annotations: { readOnlyHint: true, idempotentHint: true } });
const tools = [read('inspect'), read('watch'), read('public'), { name: 'change', inputSchema, annotations: { readOnlyHint: false } }];
const secret = 'private-fixture-grant';
const args = { ref: 'private-fixture-target' };
const slot = { step: 'private_step', pass: 1 };
const revoked = { status: 409, details: { code: 'MCP_REVOKED' } };

async function fixture(t, limits = {}, { dropProbe, deny, altered, replies } = {}) {
  let changes = 0;
  const calls = [];
  const wire = await httpsMcpFixture(t, (req, res, packet) => {
    if (packet.method === 'tools/list') return replyMcp(res, packet, { tools });
    if (packet.method !== 'tools/call') return replyMcp(res, packet);
    assert.equal(req.headers.authorization, 'Bearer ' + secret);
    const { name, arguments: input } = packet.params;
    assert.deepEqual(packet.params, { name, arguments: args });
    calls.push(name);
    if (name === 'change') changes++;
    if (dropProbe && calls.length === 2) return res.destroy();
    if (deny && calls.length >= 3) return res.writeHead(deny).end();
    if (replies?.[name]) return replyMcp(res, packet, replies[name]);
    const structuredContent = { ref: input.ref, changes, sequence: calls.length, body: 'private-fixture-value', ...altered };
    replyMcp(res, packet, { structuredContent });
  });
  const web = await adminFixture(t, wire.network);
  const config = { name: 'Fixture', endpoint: wire.target.endpoint, limits };
  const draft = await web.call('/test', config);
  const selections = draft.tools.map(({ name, fingerprint }) => ({ name, fingerprint, personal: name !== 'public',
    ...(name === 'change' && { access: 'write', risk: 'R1' }) }));
  const { server } = await web.call('/save', { ...config, draftId: draft.draftId, selections });
  const enabled = await web.call('/' + server.id + '/status', { revision: server.revision, enabled: true });
  const connect = async () => {
    const result = await web.post('/api/me/mcp/' + server.id + '/connect',
      { revision: enabled.server.revision, accountId: web.userId, secret }, web.user);
    assert.equal(result.status, 200);
  };
  await connect();
  const request = randomUUID();
  async function bind() {
    const turn = await web.store.mcp.turn(web.actor, request, AbortSignal.timeout(15000));
    t.after(turn.close);
    const offer = name => turn.offers.find(item => item.definition.description.startsWith(name + ':'));
    const write = offer('change');
    const apply = () => write.execute(args, { reserveAction: async () => ({ id: randomUUID() }) });
    const probe = (name = 'inspect', pass = 1) => turn.verifyRead(write, offer(name), args, { ...slot, pass });
    return { turn, offer, write, apply, probe };
  }
  return { pool: web.pool, connect, bind, calls, ...await bind() };
}

test('plain acknowledgement belongs only to the live turn and the actual write, never to a read or receipt', async t => {
  const reply = { content: [{ type: 'text', text: 'Example.' }] };
  const { turn, offer, apply, probe, bind, calls } = await fixture(t, {}, { replies: { change: reply, watch: reply } });
  const source = await offer('inspect').execute(args);
  const textRead = await offer('watch').execute(args);
  const written = await apply();
  assert.equal(turn.losslessVerification(source), true);
  assert.deepEqual(textRead.data, written.data);
  assert.equal(turn.plainVerificationAck(written), true);
  assert.equal(turn.losslessVerification(written), false);
  assert.deepEqual(actionReceipt(written), { result: written });
  assert.equal((await bind()).turn.plainVerificationAck(written), false);
  const fresh = await probe();
  assert.equal(turn.losslessVerification(fresh), true);
  assert.equal((await probe('watch', 2)).error.code, 'MCP_MALFORMED');
  for (const other of [source, textRead, fresh, written.data, { ...written }, structuredClone(written),
    { ...written, plainVerificationAck: true }, await apply(), undefined]) {
    assert.equal(turn.plainVerificationAck(other), false);
  }
  assert.deepEqual(calls, ['inspect', 'watch', 'change', 'inspect', 'watch']);
  turn.close();
  assert.equal(turn.plainVerificationAck(written), false);
});

test('same-query verification sees new HTTPS responses and preserves normal duplicate guards and accounting', async t => {
  const { pool, turn, offer, write, apply, probe, calls, bind } = await fixture(t, { callsPerTurn: 3 });
  const inspect = offer('inspect');
  assert.deepEqual(new Set(turn.verificationReads(write)), new Set([inspect, offer('watch')]));
  const before = await inspect.execute(args);
  assert.equal(before.data.value.changes, 0);
  assert.equal(turn.losslessVerification(before), true);
  const written = await apply();
  assert.equal(written.ok, true);
  assert.equal(turn.losslessVerification(written), true);
  assert.equal(turn.plainVerificationAck(written), false);
  assert.equal(turn.losslessVerification({ ...written }), false);
  t.after(await installTracing(() => openTraceStore(pool)));
  await traced('web', 'fixture', null, async () => {
    const after = await probe();
    assert.equal(after.data.source, 'untrusted_external_data');
    assert.equal(turn.losslessVerification(after), true);
    assert.deepEqual([after.data.value.changes, after.data.value.sequence], [1, 3]);
    assert.equal((await probe('watch')).error.code, 'MCP_DUPLICATE');
    assert.equal((await probe('inspect', 2)).data.value.sequence, 4);
  });
  assert.equal(await inspect.execute(args), before);
  assert.equal((await apply()).error.code, 'TOOL_DUPLICATE');
  assert.equal(turn.loop.paused(inspect), true);
  assert.equal(turn.loop.remainingDispatches(), turn.loop.policy.toolDispatches - 4);
  const rebound = await bind();
  assert.equal(rebound.turn.losslessVerification(written), false);
  await rebound.write.authorizeReuse();
  assert.equal((await rebound.probe('watch')).error.code, 'MCP_DUPLICATE');
  assert.deepEqual(calls, ['inspect', 'change', 'inspect', 'inspect']);
  const { rows } = await pool.query("SELECT turn_id,call_key,outcome,dispatched,attempt FROM mcp_calls WHERE kind='tool'");
  assert.equal(new Set(rows.map(row => row.turn_id)).size, 1);
  assert.equal(new Set(rows.map(row => row.call_key)).size, 4);
  assert.ok(rows.every(row => row.dispatched && row.outcome === 'ok' && row.attempt === 1));
  const events = (await pool.query('SELECT stage,detail::jsonb AS detail,body_status FROM event')).rows;
  assert.deepEqual(events.filter(e => e.stage === 'mcp.attempt').map(e => e.detail.mcp.charged), [1, 1]);
  assert.ok(events.every(e => e.body_status === 'not_captured'));
  assert.doesNotMatch(JSON.stringify([events, rows]), /private-fixture|private_step/u);
});

test('a distinct verification source is fenced at delivery without extending the write provenance', async t => {
  const { pool, turn, write, apply, probe, calls } = await fixture(t, { dailyLimit: 2 });
  assert.equal((await apply()).ok, true);
  const sources = write.mcpSources();
  assert.equal((await probe('watch')).data.value.changes, 1);
  assert.deepEqual(write.mcpSources(), sources);
  assert.equal((await probe('watch', 2)).error.code, 'MCP_QUOTA');
  assert.deepEqual(calls, ['change', 'watch']);
  await turn.assertModelEvidence();
  await pool.query("UPDATE mcp_tools SET execution_revision=execution_revision+1 WHERE remote_name='watch'");
  await assert.rejects(turn.assertModelEvidence(), revoked);
  await assert.rejects(turn.assertDelivery(), revoked);
});

test('a replaced personal grant prevents even a warm probe under the old binding', async t => {
  const { connect, apply, probe, calls } = await fixture(t);
  assert.equal((await apply()).ok, true);
  await connect();
  await assert.rejects(probe(), revoked);
  assert.deepEqual(calls, ['change']);
});

test('a revoked read selection prevents dispatch even if its schema and grant are unchanged', async t => {
  const { pool, apply, probe, calls } = await fixture(t);
  assert.equal((await apply()).ok, true);
  await pool.query("UPDATE mcp_tools SET state='off',dispatch_revision=dispatch_revision+1 WHERE remote_name='inspect'");
  await assert.rejects(probe(), revoked);
  assert.deepEqual(calls, ['change']);
});

for (const deny of [401, 403]) {
  test('HTTPS ' + deny + ' revokes a second probe while ordinary reads retain MCP_AUTH', async t => {
    const { apply, probe, calls, offer, turn, pool, connect, bind } = await fixture(t, {}, { deny });
    assert.equal((await apply()).ok, true);
    assert.equal(turn.losslessVerification(await probe()), true);
    await assert.rejects(probe('inspect', 2), revoked);
    assert.equal((await probe('inspect', 2)).error.code, 'MCP_DUPLICATE');
    let watch = offer('watch');
    if (deny === 401) {
      assert.equal((await watch.execute(args)).error.code, 'MCP_REVOKED');
      assert.deepEqual(calls, ['change', 'inspect', 'inspect']);
      await connect();
      watch = (await bind()).offer('watch');
    }
    assert.equal((await watch.execute(args)).error.code, 'MCP_AUTH');
    assert.deepEqual(calls, ['change', 'inspect', 'inspect', 'watch']);
    const { rows } = await pool.query("SELECT outcome,dispatched FROM mcp_calls WHERE kind='tool' ORDER BY id");
    assert.deepEqual(rows, ['ok', 'ok', 'auth', 'auth'].map(outcome => ({ outcome, dispatched: true })));
  });
}

test('lossy HTTPS responses stay sanitized for ordinary calls and cannot witness verification', async t => {
  const altered = { ref: args.ref + '\u200b', note: secret, losslessVerification: true };
  const { apply, probe, calls, offer, turn } = await fixture(t, {}, { altered });
  for (const result of [await offer('inspect').execute(args), await apply()]) {
    assert.equal(result.ok, true);
    assert.equal(result.data.value.ref, args.ref);
    assert.equal(result.data.value.note, '[已隐藏]');
    assert.equal(turn.losslessVerification(result), false);
    assert.equal(turn.plainVerificationAck(result), false);
  }
  const result = await probe();
  assert.equal(result.error.code, 'MCP_MALFORMED');
  assert.equal(result.data, null);
  assert.equal(turn.losslessVerification(result), false);
  assert.equal((await probe()).error.code, 'MCP_DUPLICATE');
  assert.deepEqual(calls, ['inspect', 'change', 'inspect']);
  assert.equal(turn.loop.remainingDispatches(), turn.loop.policy.toolDispatches - 3);
});

test('a lost response is charged once and does not poison the first ordinary read', async t => {
  const { apply, probe, calls, offer, pool } = await fixture(t, {}, { dropProbe: true });
  assert.equal((await apply()).ok, true);
  assert.equal((await probe()).error.code, 'MCP_NETWORK');
  assert.equal((await probe()).error.code, 'MCP_DUPLICATE');
  assert.deepEqual(calls, ['change', 'inspect']);
  assert.equal((await offer('inspect').execute(args)).data.value.changes, 1);
  assert.deepEqual(calls, ['change', 'inspect', 'inspect']);
  const { rows } = await pool.query("SELECT outcome,dispatched FROM mcp_calls WHERE kind='tool' ORDER BY id");
  assert.deepEqual(rows, ['ok', 'network', 'ok'].map(outcome => ({ outcome, dispatched: true })));
});
