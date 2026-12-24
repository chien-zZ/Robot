import assert from 'node:assert/strict';
import test from 'node:test';
import { applicationPool } from './application-postgres.mjs';
import { frames } from './web-answer-delivery-fixture.mjs';
import { assertInterrupted, launch, testAccount } from './web-task-resume-http.test.mjs';
import { setupRecoveryAdapter } from './web-tool-recovery-adapter.mjs';
import { recoveryModel, resume } from './web-tool-recovery-model.mjs';

const attempts = async (pool, task) => (await pool.query(`SELECT step_id AS step,version,identity,receipt
  FROM web_task_attempts WHERE task_id=$1 ORDER BY step_id`, [task])).rows;
const runs = async pool => (await pool.query('SELECT name,value FROM recovery_runs ORDER BY name,value')).rows;

async function interrupt(t, pool, protocol, model, goal, recovery) {
  const owner = await launch(t, pool, protocol, model.base, undefined, { pauseAfterFirstReceipt: true, recovery });
  const start = await loseOwner(pool, owner, goal, undefined, recovery.fault ? 'unknown_observation' : 'first_receipt');
  const { rows: [task] } = await pool.query('SELECT id,version FROM web_tasks WHERE origin_id=$1', [start.id]);
  const original = await attempts(pool, task.id);
  const expected = [['measure', task.version, recovery.fault ? null : true]];
  if (recovery.pauseStep === 'check') expected.unshift(['check', task.version, true]);
  assert.deepEqual(original.map(row => [row.step, row.version, row.receipt?.result?.ok ?? null]), expected);
  return { owner, start, task, original: original.find(row => row.step === 'measure') };
}

async function loseOwner(pool, owner, question, thread, expectedBoundary) {
  const stream = frames(await owner.send(question, thread));
  const { value: start } = await stream.next();
  assert.equal(start.type, 'start');
  const reading = Array.fromAsync(stream);
  const terminal = reading.catch(error => {
    assert.match(String(error), /terminated|aborted|reset|closed/iu);
    return [];
  });
  const boundary = await Promise.race([owner.firstReceipt, terminal.then(events => assert.fail(JSON.stringify(events)))]);
  assert.equal(boundary.type, expectedBoundary);
  await owner.kill();
  await terminal;
  // Release the measured lease only after the owning process has exited.
  assert.equal((await pool.query(`UPDATE web_tasks SET expires_at=clock_timestamp()-interval '1 millisecond'
    WHERE owner_id=$1 AND state='running'`, [start.id])).rowCount, 1);
  return start;
}

async function open(t, protocol, kind, options = {}) {
  const pool = await applicationPool(t);
  const account = await testAccount(pool);
  await setupRecoveryAdapter(pool);
  const capability = kind === 'clock' ? 'get_current_time' : kind === 'knowledge' ? 'consult_knowledge' : 'read_observation';
  const goal = `请执行${capability === 'consult_knowledge' ? '值班手册' : '合成读数'}核对任务并报告结果。`;
  const model = await recoveryModel(t, pool, protocol, goal, capability, options);
  const previous = await interrupt(t, pool, protocol, model, goal, { kind, enabled: true, ...options });
  const replacement = changes => launch(t, pool, protocol, model.base, undefined, {
    pauseAfterFirstReceipt: Boolean(changes?.pauseStep),
    recovery: { kind, enabled: true, toolDispatches: options.toolDispatches, ...changes },
  });
  return { pool, account, model, ...previous, replacement };
}

async function published(connection, response, expected) {
  const events = await Array.fromAsync(frames(response));
  const { id } = events[0];
  assert.equal(events.at(-1)?.type, 'done', JSON.stringify(events));
  assert.match(events.at(-1).answer, expected);
  const { request } = await (await connection.request('/api/chat/requests/' + id)).json();
  assert.deepEqual([request.status, request.answer], ['completed', events.at(-1).answer]);
  return request.answer;
}

for (const protocol of ['chat', 'responses']) {
  test(`${protocol} continues with a fresh clock receipt after process replacement`, { timeout: 30000 }, async t => {
    const f = await open(t, protocol, 'clock');
    const next = await f.replacement({ date: '2032-01-01T00:00:00Z' });
    assert.notEqual(next.pid, f.owner.pid);
    await assertInterrupted(next, '/api/chat/requests/' + f.start.id, f.start.threadId);
    const answer = await published(next, await next.send(resume, f.start.threadId), /2032/u);
    assert.doesNotMatch(answer, /2031/u);
    const [old, fresh] = await attempts(f.pool, f.task.id);
    assert.deepEqual(old, f.original);
    assert.equal(fresh.step, 'measure:fresh');
    assert.ok(fresh.version > old.version);
    assert.match(fresh.receipt.result.data.dateTime, /2032/u);
    assert.deepEqual(f.model.syntheses[0][0].data, fresh.receipt.result.data);
    assert.ok(f.model.checked.some(draft => draft.includes('2032')));
  });

  test(`${protocol} admits a single fresh local observation across concurrent retries`, { timeout: 30000 }, async t => {
    const f = await open(t, protocol, 'fresh', { verify: true, holdSummary: true, fault: 'unknown' });
    await f.pool.query('UPDATE recovery_fixture SET value=29');
    const connections = await Promise.all([f.replacement(), f.replacement()]);
    const results = await Promise.all(connections.map(connection => connection.send(resume, f.start.threadId)));
    f.model.releaseSummary();
    assert.deepEqual(results.map(response => response.status).sort(), [200, 409]);
    const winner = results.findIndex(response => response.ok);
    await published(connections[winner], results[winner], /29.*核对通过/u);
    const [confirm, old, fresh] = await attempts(f.pool, f.task.id);
    assert.deepEqual(old, f.original);
    assert.deepEqual([fresh.step, fresh.receipt.result.data.value], ['measure:fresh', 29]);
    assert.deepEqual(confirm.receipt.result.data, { value: 29, confirmed: true });
    assert.deepEqual(await runs(f.pool), [
      { name: 'read_observation', value: 17 }, { name: 'read_observation', value: 29 }, { name: 'verify_observation', value: 29 },
    ]);
  });

  test(`${protocol} spends the single fresh-read allowance across successive restarts`, { timeout: 30000 }, async t => {
    const f = await open(t, protocol, 'fresh');
    const first = await f.replacement({ pauseStep: 'measure:fresh' });
    await loseOwner(f.pool, first, resume, f.start.threadId, 'first_receipt');
    const before = await attempts(f.pool, f.task.id);
    assert.deepEqual(before.map(row => [row.step, row.receipt.result.data.value]), [['measure', 17], ['measure:fresh', 17]]);
    const next = await f.replacement();
    await published(next, await next.send(resume, f.start.threadId), /未能完成/u);
    assert.deepEqual(await attempts(f.pool, f.task.id), before);
    assert.equal((await runs(f.pool)).length, 2);
    assert.deepEqual(f.model.syntheses, []);
  });

  test(`${protocol} blocks a dependent receipt bound to the original observation even when the fresh value matches`,
    { timeout: 30000 }, async t => {
      const f = await open(t, protocol, 'fresh', { verify: true, pauseStep: 'check' });
      const before = await attempts(f.pool, f.task.id);
      const next = await f.replacement();
      await published(next, await next.send(resume, f.start.threadId), /部分完成.*17/su);
      assert.deepEqual(f.model.syntheses[0].map(step => step.status), ['completed', 'blocked']);
      assert.deepEqual((await attempts(f.pool, f.task.id)).slice(0, 2), before);
      assert.equal((await runs(f.pool)).filter(row => row.name === 'verify_observation').length, 1);
    });

  for (const control of ['disabled', 'replaced', 'exhausted']) {
    test(`${protocol} freezes a local read when recovery is ${control}`, { timeout: 30000 }, async t => {
      const f = await open(t, protocol, 'fresh', {
        fault: 'unknown', enabled: control !== 'disabled', ...(control === 'exhausted' && { toolDispatches: 1 }),
      });
      const next = await f.replacement({ enabled: control !== 'disabled', revision: control === 'replaced' ? 2 : 1 });
      const response = await next.send(resume, f.start.threadId);
      if (control === 'replaced') {
        const events = await Array.fromAsync(frames(response));
        assert.equal(events.at(-1).type, 'error');
        assert.match(events.at(-1).message, /无法确认/u);
      } else await published(next, response, /未能完成/u);
      assert.deepEqual(await attempts(f.pool, f.task.id), [f.original]);
      assert.deepEqual(await runs(f.pool), [{ name: 'read_observation', value: 17 }]);
      assert.deepEqual(f.model.syntheses, []);
    });
  }

  for (const control of ['exact', 'different operation']) {
    test(`${protocol} looks up only the original operation under the authenticated scope (${control})`,
      { timeout: 30000 }, async t => {
        const f = await open(t, protocol, 'lookup', { verify: true, fault: 'unknown' });
        const { rows: [row] } = await f.pool.query('SELECT operation FROM recovery_operations');
        const operation = row.operation;
        assert.deepEqual([operation.accountId, operation.threadId, operation.requestId, operation.taskId, operation.version],
          [f.account, f.start.threadId, f.start.id, f.task.id, f.task.version]);
        assert.deepEqual(JSON.parse(operation.identity), f.original.identity);
        if (control !== 'exact') {
          await f.pool.query(`UPDATE recovery_operations SET operation=jsonb_set(operation,'{stepId}','"other"')`);
        }
        await f.pool.query('UPDATE recovery_fixture SET value=29');
        const next = await f.replacement();
        const expected = control === 'exact' ? /17.*核对通过/u : /未能完成/u;
        await published(next, await next.send(resume, f.start.threadId), expected);
        const rows = await attempts(f.pool, f.task.id);
        assert.deepEqual(rows.find(item => item.step === 'measure'), f.original);
        const lookup = rows.find(item => item.step === 'measure:lookup');
        assert.ok(lookup.version > f.original.version);
        assert.deepEqual(lookup.receipt.result?.data, control === 'exact' ? { value: 17 } : undefined);
        assert.deepEqual(await runs(f.pool), [{ name: 'read_observation', value: 17 },
          ...(control === 'exact' ? [{ name: 'verify_observation', value: 17 }] : [])]);
      });
  }

  test(`${protocol} rejects revoked credentials and freezes a changed document receipt`, { timeout: 30000 }, async t => {
    const f = await open(t, protocol, 'knowledge');
    const next = await f.replacement();
    await f.pool.query('UPDATE console_accounts SET credential_version=credential_version+1 WHERE id=$1', [f.account]);
    assert.equal((await next.send(resume, f.start.threadId)).status, 401);
    await f.pool.query("UPDATE recovery_fixture SET value=29,fingerprint=repeat('b',64)");
    const renewed = await f.replacement();
    const answer = await published(renewed, await renewed.send(resume, f.start.threadId), /未能完成/u);
    assert.doesNotMatch(answer, /17|29|资料来源/u);
    assert.deepEqual(await attempts(f.pool, f.task.id), [f.original]);
    assert.deepEqual((await runs(f.pool)).filter(row => row.name === 'consult_knowledge'), [{ name: 'consult_knowledge', value: 17 }]);
    assert.ok((await runs(f.pool)).some(row => row.name === 'validate_evidence' && row.value === 29));
    assert.deepEqual(f.model.syntheses, []);
  });
}
