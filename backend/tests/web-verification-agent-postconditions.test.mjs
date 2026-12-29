import assert from 'node:assert/strict';
import test from 'node:test';
import { toolSuccess } from '../tool-result.mjs';
import { verifyEffect } from '../web-verification-agent.mjs';

function schema(fields) {
  const properties = Object.fromEntries(Object.entries(fields).map(([key, type]) => [key, { type }]));
  return { type: 'object', properties, required: Object.keys(fields), additionalProperties: false };
}

function offer(name, input, output, effect = 'read') {
  const definition = { name, parameters: schema(input) };
  return { definition, effect, resultSchema: schema(output), validate: args => Object.keys(args).length === 1 };
}

const id = 'X-27', ref = 'J-49';
const fields = { p: 'string', q: 'string', r: 'integer', s: 'boolean' };
const prior = offer('a', { p: 'string' }, fields);
const write = offer('b', { p: 'string', r: 'integer' }, { t: 'string' }, 'staged_write');
const check = offer('c', { t: 'string' }, { ...fields, t: 'string' });
const before = [{ offer: prior, args: { p: id }, data: { p: id, q: 'alpha', r: 41, s: false } }];
const current = { p: id, q: 'beta', r: 42, s: true };
const plan = { read: 0, args: { p: id }, subject: id, test: 'q', expect: null };
const lookup = { ...plan, args: { t: ref } };
const options = {
  goal: '请现在处理 X-27 并核实结果', write, args: { p: id, r: 41 }, before, maxPasses: 1,
  returned: {}, reads: [prior], read: async tool => toolSuccess(tool.definition.name, current),
};
const issued = { ...options, returned: { t: ref }, reads: [check], read: async () => toolSuccess('c', { ...current, t: ref }) };
const decide = (selection, state, witness = 'q') => async (_, material) =>
  JSON.stringify(material.phase === 'select' ? selection : { state, witness });

test('a fresh semantic observation separates inherited inputs from the actual outcome and independent flag', async () => {
  const ask = async (_, material) => {
    if (material.phase === 'select') return JSON.stringify(plan);
    assert.deepEqual(material.args, options.args);
    assert.deepEqual(material.fresh, current);
    assert.deepEqual(material.focus, {
      target: id, priorInputs: [['p'], ['r']], field: 'q', observed: 'beta', flags: { s: true },
    });
    assert.deepEqual(material.witnesses, { q: 'beta' });
    return JSON.stringify({ state: 'satisfied', witness: 'q' });
  };
  assert.deepEqual(await verifyEffect({ ...options, ask }), { state: 'satisfied', offer: prior, pass: 1 });
  for (const expect of [null, 'gamma', 'alpha']) {
    const ask = decide({ ...plan, expect }, 'not_met');
    assert.equal(await verifyEffect({ ...options, ask }), undefined);
  }
  for (const witness of ['s', 'r', 'p']) {
    assert.equal(await verifyEffect({ ...options, ask: decide(plan, 'satisfied', witness) }), undefined);
  }
});

test('only a supported mismatch or an unchanged targeted observation can establish not_met', async () => {
  const update = offer('d', { p: 'string', r: 'integer', u: 'string' }, { t: 'string' }, 'staged_write');
  const args = { ...options.args, u: 'gamma' };
  const selection = { ...plan, expect: args.u };
  const attempt = { ...options, write: update, args, ask: decide(selection, 'not_met') };
  const expected = { state: 'not_met', offer: prior, pass: 1 };
  assert.deepEqual(await verifyEffect(attempt), expected);
  assert.equal(await verifyEffect({ ...attempt, ask: decide(selection, 'satisfied') }), undefined);
  const read = async () => toolSuccess('a', { ...current, q: args.u });
  assert.equal(await verifyEffect({ ...attempt, read }), undefined);
  assert.equal(await verifyEffect({ ...attempt, read, ask: decide(plan, 'not_met') }), undefined);
  assert.equal((await verifyEffect({ ...attempt, read, ask: decide(selection, 'satisfied') })).state, 'satisfied');
  const unchanged = async () => toolSuccess('a', { ...current, q: 'alpha' });
  assert.deepEqual(await verifyEffect({ ...options, read: unchanged, ask: decide(plan, 'not_met') }), expected);
  assert.equal(await verifyEffect({ ...options, read: unchanged, ask: decide(plan, 'satisfied') }), undefined);
});

test('both subject encodings retain the exact issued query and require both identities', async () => {
  for (const subject of [id, ref]) {
    const selection = { ...lookup, subject };
    assert.equal(await verifyEffect({ ...issued, ask: decide(selection, 'satisfied') }), undefined);
    const ask = async (_, { phase }) => JSON.stringify(phase === 'select' ? selection :
      { progress: 'finished', state: 'satisfied', witness: 'q' });
    const calls = [];
    const read = async (tool, args, pass) => {
      assert.equal(tool, check);
      calls.push([args, pass]);
      return issued.read();
    };
    assert.deepEqual(await verifyEffect({ ...issued, ask, read }), { state: 'satisfied', offer: check, pass: 1 });
    assert.deepEqual(calls, [[{ t: ref }, 1]]);
    for (const delta of [
      { p: 'X-28' }, { t: 'J-50' }, { p: ref, t: id }, { p: 27 }, { t: 49 },
      { p: 'X-28', q: id }, { t: ref, q: ref }, { q: 'alpha' },
    ]) {
      const read = async () => toolSuccess('c', { ...current, t: ref, ...delta });
      assert.equal(await verifyEffect({ ...issued, ask, read }), undefined);
    }
    assert.equal(await verifyEffect({ ...issued, ask: decide({ ...lookup, subject }, 'not_met') }), undefined);
  }
});

test('the original subject cannot authorize a guessed, ambiguous, previously seen or untyped reference', async () => {
  const optional = { ...check, resultSchema: { ...check.resultSchema, required: ['q', 'r', 's', 't'] } };
  const loose = { ...write, resultSchema: undefined };
  for (const change of [
    { returned: {} }, { returned: { t: ref, u: 'J-52' } }, { reads: [optional] }, { write: loose },
    { write: loose, returned: { t: ref, p: id } }, { returned: { t: 49 } },
    { returned: { t: 'alpha' }, args: { t: 'alpha' } }, { args: { t: 'J-51' } }, { args: { v: ref } },
    { args: { t: ref, p: id } }, { args: { t: 49 } }, { subject: 'X-28' }, { subject: 'J-51' },
  ]) {
    const { args = lookup.args, subject = id, ...override } = change;
    const ask = decide({ ...lookup, args, subject }, 'satisfied');
    assert.equal(await verifyEffect({ ...issued, ...override, ask, read: assert.fail }), undefined);
  }
});

test('a second observation after pending still needs independent evidence for either conclusion', async () => {
  const legacy = async (_, { phase }) => JSON.stringify(phase === 'select' ? lookup :
    { state: 'satisfied', identity: 'p', path: 'q', value: 'beta' });
  assert.equal(await verifyEffect({ ...issued, ask: legacy }), undefined);
  for (const state of ['not_met', 'satisfied']) {
    const calls = [];
    const ask = async (_, material) => {
      if (material.phase === 'select') return JSON.stringify(lookup);
      if (material.canRetry) return JSON.stringify({ state: 'pending', witness: 'q', again: true });
      return JSON.stringify({ state, identity: 'p', path: 'q', value: 'beta', ...(state === 'satisfied' && { progress: 'finished' }) });
    };
    const read = async (_, args, pass) => {
      calls.push([args, pass]);
      return toolSuccess('c', { ...current, t: ref, ...(pass === 1 && { q: 'delta', s: false }) });
    };
    const result = await verifyEffect({ ...issued, maxPasses: 2, ask, read });
    assert.deepEqual(calls, [[lookup.args, 1], [lookup.args, 2]]);
    assert.deepEqual(result, state === 'satisfied' ? { state, offer: check, pass: 2 } : undefined);
  }
});
