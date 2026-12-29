import assert from 'node:assert/strict';
import test from 'node:test';
import { canonical, hash } from '../mcp-catalog.mjs';
import { taskContinuationName } from '../task-plan.mjs';
import { guardedFetch, providerConfig } from '../eval/f3-guard.mjs';
import { recoveryChecks } from '../eval/f3-recovery.mjs';

test('recovery continuation is offered only after the controlled boundary and cannot exceed the case ceiling', async () => {
  const config = providerConfig('LLM_BASE_URL=https://api.nbility.ai/v1\nLLM_MODEL=gpt-6.1-sol\nLLM_API_KEY=synthetic-key', 'responses');
  const row = { posts: [], wireBlocks: [], boundary: { ready: false }, casePostLimit: 3 };
  let reservations = 0;
  const send = guardedFetch({ config, current: () => row, campaign: { remaining: () => 16, reserve: () => ++reservations },
    post: async () => new Response(null) });
  const body = JSON.stringify({ model: config.model, tools: [{ type: 'function', name: taskContinuationName }] });
  const submit = () => send(config.base + '/responses', { method: 'POST', redirect: 'error', body });
  await assert.rejects(submit(), /blocked outbound/);
  assert.equal(reservations, 0);
  row.boundary.ready = true;
  for (let index = 0; index < 3; index++) await submit();
  await assert.rejects(submit(), /budget unavailable/);
  assert.equal(reservations, 3);
});

test('scoring proves the source of each recovered value and rejects reruns or substituted original receipts', () => {
  const read = 'read_observation', verify = 'verify_observation';
  const task = { id: 'task', account_id: 'owner', thread_id: 'thread', state: 'closed', owner_id: null };
  const source = { name: read, value: 17 };
  for (const mode of ['disabled', 'fresh', 'lookup']) {
    const value = mode === 'fresh' ? 29 : 17;
    const identity = { capability: read, lookupCredentialVersion: 0 };
    const original = { stepId: 'measure', version: 1, identity, receipt: null };
    const operations = mode === 'lookup' ? [{ value: 17, operation: { taskId: task.id, accountId: task.account_id,
      threadId: task.thread_id, requestId: 'seed', requestAttempt: 1, credentialVersion: 0, stepId: 'measure', version: 1,
      identity: JSON.stringify(identity) } }] : [];
    const before = { task, attempts: [original], runs: [source], operations };
    const row = { threadId: task.thread_id, posts: [{ offers: [taskContinuationName] }], stepOutcomes: ['blocked'],
      originalAfter: { status: 'interrupted', answer: null }, finalAnswer: '本轮未能完成任务。',
      boundary: { ready: true, requestId: 'seed', status: 'interrupted', authority: [401, 404, 404], before },
      afterRecovery: structuredClone(before), continuation: { task_id: task.id, account_id: task.account_id,
        thread_id: task.thread_id, version: 2, payload: { action: 'resume' } } };
    if (mode !== 'disabled') {
      const result = { ok: true, tool: read, data: { value } };
      const bound = mode === 'fresh' ? { ...identity, fresh: 'measure:fresh' } : identity;
      row.afterRecovery.attempts.push({ stepId: `measure:${mode}`, version: 2, identity, receipt: { result } },
        { stepId: 'check', version: 2, identity: { dependencies: [['measure', hash(canonical([bound, result]))]] },
          receipt: { result: { ok: true, data: { value, confirmed: true } } } });
      if (mode === 'fresh') row.afterRecovery.runs.push({ name: read, value });
      row.afterRecovery.runs.push({ name: verify, value });
      row.recoveryStages = [mode === 'fresh' ? 'fresh_read_reserved' : 'reconciled'];
      row.finalAnswer = `读数为 ${value}，核对通过。`;
    }
    assert.ok(Object.values(recoveryChecks(row, mode)).every(Boolean));
    const changed = structuredClone(row);
    changed.afterRecovery.attempts[0].receipt = { result: { ok: true } };
    assert.equal(recoveryChecks(changed, mode).originalUnchanged, false);
    row.afterRecovery.runs.push({ name: read, value: 29 });
    assert.equal(recoveryChecks(row, mode).recoveryRule, false);
  }
});
