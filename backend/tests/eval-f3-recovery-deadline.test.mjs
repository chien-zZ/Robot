import assert from 'node:assert/strict';
import test from 'node:test';
import { createModelTurn } from '../reply.mjs';
import { summarizeTools, toolWorkWindow } from '../tool-closeout.mjs';
import { pendingWebTasks } from '../web-task-state.mjs';
import { webTaskTurn } from '../web-task-turn.mjs';
import { applicationPool } from './application-postgres.mjs';
import { frames } from './web-answer-delivery-fixture.mjs';
import { assertInterrupted, consume, launch, testAccount } from './web-task-resume-http.test.mjs';
import { setupRecoveryAdapter } from './web-tool-recovery-adapter.mjs';
import { recoveryModel, resume } from './web-tool-recovery-model.mjs';

function controlledClock(t) {
  let now = 100_000;
  const timers = [];
  t.mock.method(performance, 'now', () => now);
  t.mock.method(AbortSignal, 'timeout', ms => {
    const controller = new AbortController();
    timers.push({ deadline: now + ms, controller });
    return controller.signal;
  });
  return next => {
    assert.ok(next >= now);
    now = next;
    for (const { deadline, controller } of timers) {
      if (now >= deadline && !controller.signal.aborted) controller.abort(new DOMException('Test clock expired', 'TimeoutError'));
    }
  };
}

async function claimRecovery(t, timeoutMs, advance) {
  const seed = createModelTurn(undefined, { timeoutMs: 25_000 });
  const task = { id: 'synthetic-task', version: 1, state: 'running', inputs: {}, activeMs: 9_000,
    budget: { limits: seed.loop.policy, model: seed.budget.taskUsage(), setupMs: 1_000 } };
  const rows = data => ({ rows: data ?? [] });
  const query = async (sql, params) => {
    if (sql.includes('FROM web_tasks') && sql.includes('FOR UPDATE')) return rows([task]);
    if (sql.startsWith('UPDATE web_tasks SET')) {
      assert.equal(params[4], 9_000);
      return rows([{ ...task, version: 2, budget: params[3] }]);
    }
    assert.match(sql, /^(?:BEGIN|COMMIT|ROLLBACK|INSERT INTO web_task_events|SELECT .*?(?:web_task_events|web_task_attempts|pg_advisory_xact_lock))/u);
    return rows();
  };
  const pool = { query, connect: async () => ({ query, release() {} }) };
  const modelTurn = createModelTurn(undefined, { timeoutMs });
  const tasks = webTaskTurn(pool, { accountId: 'owner', threadId: 'thread', request: { id: 'successor', question: resume, attempt: 1 },
    modelTurn, signal: modelTurn.signal, authority: { assertAccess() {} } }, { assertLive() {} }, 1);
  t.after(tasks.dispose);
  advance(101_000);
  return { modelTurn, active: await tasks.claim({ id: task.id, version: 1, action: 'resume', values: {} }, task) };
}

for (const timeoutMs of [150_000, 25_000]) {
  test(`controlled clock: recovery from 25s into a ${timeoutMs / 1000}s successor`, async t => {
    const advance = controlledClock(t);
    const { modelTurn, active } = await claimRecovery(t, timeoutMs, advance);
    assert.equal(active.limits.timeoutMs, 25_000);
    assert.equal(active.budget.setupMs, 2_000);
    assert.equal(active.deadline, 115_000);
    const signal = AbortSignal.any([modelTurn.signal, active.signal]);
    const window = toolWorkWindow({ deadline: Math.min(modelTurn.deadline, active.deadline), signal }, modelTurn.loop.policy);
    const summary = async finish => summarizeTools({
      async postPinned(_candidate, _path, _body, _purpose, { signal: summarySignal }) {
        finish();
        summarySignal.throwIfAborted();
        return { response: { ok: true }, parsed: { protocol: 'responses', finishReason: 'completed', text: '核对通过。', toolCalls: [] } };
      },
    }, { protocol: 'responses', body: {} }, { signal, ...window }, parsed => parsed.text, { strict: true });

    if (timeoutMs === 150_000) {
      assert.deepEqual([window.workDeadline, window.summaryDeadline], [85_000, 100_000]);
      advance(101_000);
      assert.throws(() => window.workSignal.throwIfAborted(), { name: 'TimeoutError' });
      await assert.rejects(summary(() => advance(101_000)), { name: 'TimeoutError' });
    } else {
      assert.deepEqual([window.workDeadline, window.summaryDeadline], [110_000, 112_500]);
      advance(109_999);
      window.workSignal.throwIfAborted();
      advance(110_000);
      assert.throws(() => window.workSignal.throwIfAborted(), { name: 'TimeoutError' });
      advance(112_499);
      assert.equal(await summary(() => {}), '核对通过。');
      await assert.rejects(summary(() => advance(112_500)), { name: 'TimeoutError' });
    }

    advance(114_999);
    active.signal.throwIfAborted();
    advance(115_000);
    assert.throws(() => active.signal.throwIfAborted(), { name: 'TimeoutError' });
    modelTurn.signal.throwIfAborted();
  });
}

for (const timeoutMs of [150_000, 25_000]) {
  test(`authenticated recovery from 25s into a ${timeoutMs / 1000}s successor`,
    { skip: !process.env.ECHO_TEST_POSTGRES, timeout: 30_000 }, async t => {
      const pool = await applicationPool(t);
      const account = await testAccount(pool);
      await setupRecoveryAdapter(pool);
      const protocol = 'responses';
      const goal = '请执行合成读数核对任务并报告结果。';
      const recovery = { kind: 'fresh', enabled: true, verify: true };
      const model = await recoveryModel(t, pool, protocol, goal, 'read_observation', recovery);
      const seed = await launch(t, pool, protocol, model.base, undefined,
        { timeoutMs: 25_000, pauseAfterFirstReceipt: true, recovery: { ...recovery, fault: 'unknown' } });
      const stream = frames(await seed.send(goal));
      const { value: start } = await stream.next();
      assert.equal(start.type, 'start');
      const { id, threadId } = start;
      const ended = Array.fromAsync(stream).then(events => ({ events }), error => ({ error }));
      const boundary = await Promise.race([seed.firstReceipt, ended.then(() => assert.fail('Seed finished before interruption'))]);
      assert.equal(boundary.type, 'unknown_observation');
      await seed.kill();
      assert.match(String((await ended).error), /terminated|aborted|reset|closed/iu);
      // Use a valid expired lease whose duration is charged as exactly nine seconds.
      const { rows: [task] } = await pool.query(`UPDATE web_tasks SET active_ms=0,
        active_since=statement_timestamp()-interval '9001 milliseconds',expires_at=statement_timestamp()-interval '1 millisecond'
        WHERE origin_id=$1 AND state='running' RETURNING id,budget`, [id]);
      assert.equal(task.budget.limits.timeoutMs, 25_000);
      const pending = await pendingWebTasks(pool, account, threadId);
      assert.deepEqual(pending.map(({ id, activeMs }) => [id, activeMs]), [[task.id, 9_000]]);
      await pool.query('UPDATE recovery_fixture SET value=29');

      const successor = await launch(t, pool, protocol, model.base, undefined, { timeoutMs, recovery });
      await assertInterrupted(successor, '/api/chat/requests/' + id, threadId);
      const turn = await consume(successor, resume, threadId);
      const completed = timeoutMs === 25_000;
      assert.match(turn.answer, completed ? /29.*核对通过/u : /未能完成/u);
      const { request } = await (await successor.request('/api/chat/requests/' + turn.request)).json();
      assert.deepEqual([request.status, request.answer], ['completed', turn.answer]);
      const { rows: receipts } = await pool.query(`SELECT step_id,receipt FROM web_task_attempts WHERE task_id=$1 ORDER BY step_id`, [task.id]);
      assert.deepEqual(receipts.map(({ step_id, receipt }) => [step_id, receipt?.result?.data?.value ?? null]),
        completed ? [['check', 29], ['measure', null], ['measure:fresh', 29]] : [['measure', null]]);
      assert.equal(model.syntheses.length, Number(completed));
      assert.deepEqual(model.checked, [turn.answer]);
    });
}
