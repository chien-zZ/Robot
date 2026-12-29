import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createSyntheticLedger, inspectSyntheticLedger, reserveSyntheticPost } from '../eval/f3e-ledger.mjs';
import { proof, request, simulatePost } from './eval-f3e-fixture.mjs';

const tmp = fileURLToPath(new URL('../../tmp/', import.meta.url));
const cli = fileURLToPath(new URL('../eval/f3e-preflight.mjs', import.meta.url));
const fixture = fileURLToPath(new URL('./eval-f3e-fixture.mjs', import.meta.url));

function ledger(t) {
  mkdirSync(tmp, { recursive: true });
  const path = mkdtempSync(join(tmp, 'f3e-test-'));
  t.after(() => {
    for (const entry of readdirSync(path)) unlinkSync(join(path, entry));
    rmdirSync(path);
  });
  createSyntheticLedger(path);
  return path;
}

function startWorker(t, path, id, cost) {
  const child = fork(fixture, [path, id, String(cost)], { env: {}, execArgv: [] });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  });
  return { child, exited, message: once(child, 'message').then(([message]) => message) };
}

const reserve = (path, id, cost = 1, phase = 'pilot') => reserveSyntheticPost(path, request(id, cost, phase), proof());

test('offline CLI remains blocked with zero requests even when supplied override arguments', () => {
  const result = spawnSync(process.execPath, [cli, '--live', '--trusted', '--campaign=other'], { env: {}, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  const { campaign, status, requests, limits, blockers } = JSON.parse(result.stdout);
  assert.deepEqual([campaign, status, requests], ['00F-3E', 'blocked', 0]);
  assert.deepEqual([limits.maxUsdMicros, limits.maxPosts, limits.maxPilotPosts], [5_000_000, 48, 4]);
  assert.equal(blockers.length, 5);
});

test('explicit pricing fields are required before accessing the ledger', () => {
  for (const field of ['input', 'output', 'reasoning', 'overhead', 'tools', 'surcharges']) {
    const missing = proof();
    delete missing.pricing[field];
    assert.throws(() => reserveSyntheticPost(undefined, request(field), missing), /pricing bounds incomplete/);
  }
});

test('unknown pricing, incomplete bounds, wrong route/model and invalid caps cannot claim a slot', t => {
  const path = ledger(t);
  const attempt = request('invalid', 4);
  for (const patch of [{ method: 'GET' }, { redirect: 'follow' }, { route: attempt.route + '?new=1' }, { model: 'other' }]) {
    assert.throws(() => reserveSyntheticPost(path, { ...attempt, ...patch }, proof()), /request blocked/);
  }
  assert.throws(() => reserveSyntheticPost(path, attempt, { ...proof(), credential: true }), /credential evidence/);
  assert.throws(() => reserveSyntheticPost(path, attempt, { ...proof(), pricing: {} }), /authoritative pricing/);
  const full = proof(2);
  Object.assign(full.pricing, { output: 1, reasoning: 1, overhead: 1, tools: 1, surcharges: 1 });
  for (const cap of [0, -1, 1.5, NaN, Infinity, '7', 5, 6, 5_000_001]) {
    assert.throws(() => reserveSyntheticPost(path, { ...attempt, maxUsdMicros: cap }, full), /invalid USD cap/);
  }
  assert.equal(inspectSyntheticLedger(path).posts, 0);
  reserveSyntheticPost(path, { ...attempt, maxUsdMicros: 7 }, full).settle('success');
  assert.equal(inspectSyntheticLedger(path).usdMicros, 7);
});

test('four pilot attempts count toward 48 and expanded attempts require durable pilot verification', t => {
  const path = ledger(t);
  assert.throws(() => reserve(path, 'early', 1, 'expanded'), /pilot verification required/);
  reserve(path, 'pilot-1').settle('success');
  assert.throws(() => reserve(path, 'early', 1, 'expanded'), /pilot verification required/);
  reserve(path, 'pilot-2').settle('pilot-verified');
  reserve(path, 'pilot-3').settle('failure');
  reserve(path, 'pilot-4').settle('redirect');
  assert.throws(() => reserve(path, 'pilot-5'), /pilot cap/);
  for (let number = 5; number <= 48; number++) {
    const claim = reserve(path, `expanded-${number}`, 1, 'expanded');
    assert.equal(claim.number, number);
    claim.settle('success');
  }
  assert.throws(() => reserve(path, 'expanded-49', 1, 'expanded'), /campaign budget/);
  assert.deepEqual(inspectSyntheticLedger(path), {
    posts: 48, usdMicros: 48, pilotPosts: 4, pilotVerified: true, expanded: true, unresolved: false,
  });
});

test('reserve precedes transport and redirect, explicit retry and timeout consume the exact USD ceiling', async t => {
  const path = ledger(t);
  let calls = 0;
  const redirect = async () => {
    calls++;
    assert.equal(inspectSyntheticLedger(path).usdMicros, 4_999_999);
    return 'redirect';
  };
  await simulatePost(path, request('first', 4_999_999), redirect);
  await assert.rejects(simulatePost(path, request('first', 1), redirect), /duplicate attempt/);
  await assert.rejects(simulatePost(path, request('too-much', 2), redirect), /campaign budget/);
  await assert.rejects(simulatePost(path, request('explicit-retry'), async () => {
    calls++;
    assert.equal(inspectSyntheticLedger(path).usdMicros, 5_000_000);
    throw Error('synthetic timeout');
  }), /synthetic timeout/);
  assert.equal(calls, 2);
  const { posts, usdMicros, unresolved } = inspectSyntheticLedger(path);
  assert.deepEqual([posts, usdMicros, unresolved], [2, 5_000_000, true]);
  assert.throws(() => reserve(path, 'another'), /unresolved reservation/);
});

test('separate processes cannot compete for the last USD unit or reclaim a settled attempt', { timeout: 10_000 }, async t => {
  const path = ledger(t);
  reserve(path, 'spent', 4_999_999).settle('failure');
  const winner = startWorker(t, path, 'last', 1);
  assert.equal(await winner.message, 'reserved');
  const loser = startWorker(t, path, 'competing', 1);
  assert.match(await loser.message, /unresolved reservation/);
  assert.deepEqual(await loser.exited, [0, null]);
  winner.child.send('settle');
  assert.deepEqual(await winner.exited, [0, null]);
  const restart = startWorker(t, path, 'last', 1);
  assert.match(await restart.message, /duplicate attempt/);
  assert.deepEqual(await restart.exited, [0, null]);
  assert.throws(() => reserve(path, 'remaining'), /campaign budget/);
  assert.equal(inspectSyntheticLedger(path).usdMicros, 5_000_000);
});

test('crash after reservation leaves a durable charge and blocks a restarted process', { timeout: 10_000 }, async t => {
  const path = ledger(t);
  const owner = startWorker(t, path, 'before-crash', 123);
  assert.equal(await owner.message, 'reserved');
  owner.child.send('crash');
  assert.deepEqual(await owner.exited, [17, null]);
  const restart = startWorker(t, path, 'after-crash', 1);
  assert.match(await restart.message, /unresolved reservation/);
  assert.deepEqual(await restart.exited, [0, null]);
  const { posts, usdMicros, unresolved } = inspectSyntheticLedger(path);
  assert.deepEqual([posts, usdMicros, unresolved], [1, 123, true]);
});

test('an active transaction blocks a separate writer without creating a partial charge', { timeout: 10_000 }, async t => {
  const path = ledger(t);
  const db = new DatabaseSync(join(path, '00F-3E.synthetic.sqlite'));
  try {
    db.exec('BEGIN IMMEDIATE');
    const competing = startWorker(t, path, 'concurrent', 1);
    assert.match(await competing.message, /locked/);
    assert.deepEqual(await competing.exited, [0, null]);
  } finally {
    db.close();
  }
  assert.equal(inspectSyntheticLedger(path).posts, 0);
  const claim = reserve(path, 'concurrent');
  claim.settle('failure');
  assert.throws(() => claim.settle('success'), /no longer outstanding/);
  assert.equal(inspectSyntheticLedger(path).usdMicros, 1);
});

test('missing ledger, lost reservation and corrupt database all fail closed', t => {
  const path = ledger(t);
  const file = join(path, '00F-3E.synthetic.sqlite');
  assert.throws(() => createSyntheticLedger(path), { code: 'EEXIST' });
  reserve(path, 'lost').settle('failure');
  const edit = new DatabaseSync(file);
  try {
    edit.exec("UPDATE attempts SET outcome = 'success'");
    assert.throws(() => reserve(path, 'new'), /ledger invalid/);
    edit.exec('DELETE FROM attempts');
  } finally {
    edit.close();
  }
  assert.throws(() => reserve(path, 'new'), /ledger invalid/);
  writeFileSync(file, 'corrupt');
  assert.throws(() => reserve(path, 'new'), /database/i);
  unlinkSync(file);
  assert.throws(() => reserve(path, 'new'), { code: 'ENOENT' });
  assert.deepEqual(readdirSync(path), []);
});
