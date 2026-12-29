import assert from 'node:assert/strict';
import test from 'node:test';
import { mcpData } from '../mcp-catalog.mjs';
import { bindVerification, plainTextReply, verificationResults } from '../mcp-verification.mjs';
import { toolLoop } from '../tool-loop.mjs';
import { toolFailure, toolSuccess } from '../tool-result.mjs';

const schema = { type: 'object', properties: { ref: { type: 'string' } }, required: ['ref'], additionalProperties: false };
const args = { ref: 'private-marker' };
const first = { step: 'effect_one', pass: 1 };

test('a single unchanged text block can be discarded but cannot be fresh proof', () => {
  const results = verificationResults();
  for (const text of ['An ordinary message.', '一段普通文字。']) {
    const response = { content: [{ type: 'text', text }], isError: false };
    const data = mcpData(response, '', 1024);
    assert.equal(plainTextReply(response, data.value), true);
    assert.equal(results.losslessVerification(results.success('tool', data)), false);
    assert.throws(() => results.success('tool', data, undefined, true), { code: 'malformed' });
  }
});

test('JSON, altered text, credentials, mixed blocks and metadata do not qualify as plain replies', () => {
  const block = text => ({ type: 'text', text });
  const content = [block('Example')];
  for (const response of [
    ...['"Example"', '{"plainVerificationAck":true}', '["Example"]', 'true', '123', ' Example ', 'Exam\u200bple',
      'Exam\u0001ple', 'Exam\nple', 'private-grant', 'Bearer opaque', 'Basic YWJj', 'Example [已隐藏]', 'https://example.invalid/?a=b']
      .map(text => ({ content: [block(text)] })),
    { content: [...content, block('')] }, { content: [...content, block('Example')] },
    { content: [...content, { type: 'image' }] }, { content: [{ ...content[0], _meta: {} }] },
    { content, _meta: {} }, { content, plainVerificationAck: true }, { content, structuredContent: { text: 'Example' } },
    { content, structuredContent: { text: 'Exam\u200bple' } },
  ]) {
    const data = mcpData(response, 'private-grant', 1024);
    assert.equal(plainTextReply(response, data.value), false);
  }
  for (const response of [{ content, isError: true }, { content: [block(' ')] }, { content: [block(1)] }, { content: [block('{')] }]) {
    assert.throws(() => mcpData(response, '', 1024));
  }
});

test('only exact structured successes from this turn carry verification provenance', () => {
  const { success, losslessVerification } = verificationResults();
  const structuredContent = { records: [{ ref: 'ab', enabled: false }], losslessVerification: false };
  const data = mcpData({ structuredContent }, '', 1024);
  for (const verification of [false, true]) {
    const result = success('tool', data, structuredContent, verification);
    assert.equal(losslessVerification(result), true);
    assert.equal(losslessVerification({ ...result }), false);
    assert.equal(verificationResults().losslessVerification(result), false);
    assert.deepEqual(result, toolSuccess('tool', data));
  }
  assert.equal(losslessVerification(undefined), false);
});

test('normalization changes and JSON inside text never create a structured witness', () => {
  const { success, losslessVerification } = verificationResults();
  const responses = [
    { structuredContent: { ref: 'a\u200bb', losslessVerification: true } },
    { structuredContent: { nested: [{ ref: 'a\u0001b' }] } },
    { structuredContent: { ref: 'other', 'r\u200bef': 'ab' } },
    { structuredContent: { ref: 'ab', note: 'private-grant' } },
    { structuredContent: { ref: 'ab', token: 'redact-me' } },
    { content: [{ type: 'text', text: '{"ref":"ab"}' }] },
  ];
  for (const response of responses) {
    const data = mcpData(response, 'private-grant', 1024);
    assert.equal(data.value.ref ?? data.value.nested[0].ref, 'ab');
    const ordinary = success('tool', data, response.structuredContent, false);
    assert.equal(ordinary.ok, true);
    assert.equal(losslessVerification(ordinary), false);
    assert.throws(() => success('tool', data, response.structuredContent, true), { code: 'malformed' });
  }
});

function fixture(settings) {
  const loop = toolLoop(settings);
  const controller = new AbortController();
  const calls = [];
  const failed = (name, code) => toolFailure(name, code, '');
  const row = { personal: true, grant_id: 'g', server_id: 's', definition: { schema, readOnly: 'declared' } };
  const rows = [
    { ...row, risk: 'R1' }, row, { ...row, definition: { schema, readOnly: 'attestation_required' } },
    { ...row, helper: true }, { ...row, personal: false }, { ...row, grant_id: 'other' }, { ...row, server_id: 'other' },
    { ...row, risk: 'R2' }, { ...row, grant_id: null }, { ...row, definition: { schema, readOnly: 'blocked' } },
  ];
  const offers = rows.map(({ risk }, index) => ({
    effect: risk ? 'staged_write' : 'read', definition: { name: 'offer_' + index }, external: true,
  }));
  const lookup = source => offers[rows.indexOf(source)];
  const methods = bindVerification(rows, lookup, { loop, signal: controller.signal, failed,
    async dispatch(write, read, offer, input, key) {
      assert.equal(write, rows[0]);
      assert.equal(lookup(read), offer);
      const denied = loop.take(offer, () => calls.push({ input, key }));
      return denied ?? toolSuccess(offer.definition.name, { count: calls.length });
    } });
  const [write, read, other] = offers;
  return { ...methods, controller, calls, write, read, other, offers };
}

test('only real visible personal reads on the same server and grant are eligible', async () => {
  const { write, read, other, offers, verificationReads, verifyRead, calls } = fixture();
  const foreign = fixture();
  assert.deepEqual(verificationReads(write), [read, other]);
  assert.equal(verificationReads(write)[0], read);
  for (const invalid of [foreign.write, { ...write }, read, undefined]) {
    assert.deepEqual(verificationReads(invalid), []);
    assert.equal((await verifyRead(invalid, read, args, first)).ok, false);
  }
  verificationReads(write).push(write);
  for (const invalid of [write, ...offers.slice(3), { ...read }, foreign.read, undefined]) {
    assert.equal((await verifyRead(write, invalid, args, first)).ok, false);
  }
  read.lookupOperation = () => {};
  other.operation = {};
  assert.deepEqual(verificationReads(write), []);
  assert.deepEqual(calls, []);
});

test('different tools or arguments cannot claim the same slot, including concurrent calls', async () => {
  const { write, read, other, verifyRead, calls } = fixture();
  const pending = verifyRead(write, read, args, first);
  const duplicate = verifyRead(write, other, { ref: 'different' }, first);
  assert.equal((await pending).data.count, 1);
  assert.equal((await duplicate).error.code, 'duplicate');
  assert.equal((await verifyRead(write, read, args, { ...first, pass: 2 })).data.count, 2);
  assert.equal((await verifyRead(write, read, args, { ...first, step: 'effect_two' })).data.count, 3);
  assert.equal(new Set(calls.map(call => call.key)).size, 3);
  assert.deepEqual(calls.map(call => call.input), [args, args, args]);
  assert.doesNotMatch(calls.map(call => call.key).join(''), /effect_one|private-marker/u);
});

test('malformed slots and arguments fail closed, and probes respect the existing turn cap', async () => {
  const { write, read, verifyRead, calls } = fixture({ toolDispatches: 1 });
  for (const pass of [0, '1', 3, null]) assert.equal((await verifyRead(write, read, args, { ...first, pass })).ok, false);
  for (const step of ['', 'x:lookup', 'a'.repeat(33), ['x']]) {
    assert.equal((await verifyRead(write, read, args, { ...first, step })).ok, false);
  }
  assert.equal((await verifyRead(write, read, { ref: 1 }, first)).error.code, 'invalid_arguments');
  assert.equal((await verifyRead(write, read, args, first)).ok, true);
  assert.equal((await verifyRead(write, read, args, { ...first, pass: 2 })).error.code, 'turn_limit');
  assert.equal(calls.length, 1);
});

test('both turn cancellation and probe cancellation propagate before dispatch', async () => {
  for (const cancelTurn of [true, false]) {
    const { write, read, verifyRead, calls, controller } = fixture();
    const active = new AbortController();
    const reason = new Error('stop');
    const progress = { begin: () => ({ ready: Promise.resolve().then(() => (cancelTurn ? controller : active).abort(reason)), finish() {} }) };
    await assert.rejects(verifyRead(write, read, args, { ...first, signal: active.signal, progress }), reason);
    assert.deepEqual(calls, []);
  }
});
