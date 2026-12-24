import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { applicationPool } from './application-postgres.mjs';
import { withTransaction } from '../storage-query.mjs';
import { claimWebTask, closeWebTask, guardWebTask, openWebTask } from '../web-task-owner.mjs';
import { readTaskAttempts, reserveTaskAttempt, settleTaskAttempt } from '../web-task-attempts.mjs';
import { lockWebAccount } from '../web-requests.mjs';

test('task event CAS preserves one owner and a charged, unsettled step across fences', async t => {
  const pool = await applicationPool(t);
  const account = randomUUID(), thread = randomUUID();
  const budget = { toolDispatches: 2, toolDispatchesPerTool: 2 };
  const scope = () => ({ account, thread, request: randomUUID(), goal: 'original goal' });
  const [origin, a, b] = Array.from({ length: 3 }, scope);
  await pool.query('INSERT INTO web_threads(account_id,id) VALUES ($1,$2)', [account, thread]);
  for (const { request } of [origin, a, b]) {
    await pool.query(`INSERT INTO web_requests(account_id,thread_id,id,question,status,created_at,updated_at)
      VALUES ($1,$2,$3,'fixture','completed','fixture','fixture')`, [account, thread, request]);
  }
  const transaction = work => withTransaction(pool, async db => {
    await lockWebAccount(db, account);
    return work(db);
  });
  const opened = await transaction(db => openWebTask(db, origin, {}, 'execute', budget));
  const owner = { ...origin, ...opened };
  const identity = { capability: 'lookup', input: 'original' };
  assert.equal(await transaction(db => reserveTaskAttempt(db, owner, 'unsettled', identity, budget)), true);
  await transaction(db => closeWebTask(db, owner, 'paused', budget));
  const event = { id: opened.id, version: opened.version + 1, action: 'resume', values: {} };
  const claim = (scope, input = event) => transaction(db => claimWebTask(db, scope, input, budget));
  const result = await Promise.allSettled([claim(a), claim(b)]);
  assert.deepEqual(result.map(item => item.status).sort(), ['fulfilled', 'rejected']);
  const winner = result[0].status === 'fulfilled' ? a : b;
  const { task } = await claim(winner);
  assert.equal((await claim(winner)).duplicate, true);
  await assert.rejects(claim(winner, { ...event, action: 'cancel' }), { status: 409 });
  await assert.rejects(transaction(db => guardWebTask(db, owner)), { status: 409 });
  const next = { ...winner, ...task };
  assert.equal(await transaction(db => reserveTaskAttempt(db, next, 'unsettled', identity, budget)), false);
  assert.equal(await transaction(db => reserveTaskAttempt(db, next, 'alias', identity, budget)), false);
  assert.equal(await transaction(db => reserveTaskAttempt(db, next, 'normalized-alias', {
    ...identity, input: 'normalized', normalized: true,
  }, budget)), false);
  assert.equal((await readTaskAttempts(pool, opened.id))[0].receipt, null);
  await transaction(db => closeWebTask(db, next, 'cancelled', budget));
  await settleTaskAttempt(pool, owner, 'unsettled', { result: 'late result' });
  assert.deepEqual((await readTaskAttempts(pool, opened.id))[0].receipt, { result: 'late result' });
  await assert.rejects(transaction(db => guardWebTask(db, next)), { status: 409 });
});
