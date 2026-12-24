import assert from 'node:assert/strict';
import test from 'node:test';
import { toolFailure, toolSuccess } from '../tool-result.mjs';
import { createTravelExecutor, travelPlan } from '../travel-plan.mjs';

const task_id = 'travel:employee-a:request-1';
const question = '酒店发票遗失，请准备补办草稿。';
const receipt = '住宿发票遗失';
const checklist = ['住宿发票遗失：提交书面说明。 [1]'];
const citations = [{ document_id: 'a'.repeat(32), ordinal: 2, text: '住宿发票遗失须提交书面说明。' }];
const evidence = { status: 'grounded', receipt, checklist, citations };
const draft = {
  status: 'draft', ticket_number: null, draft_number: 'TRD-' + 'b'.repeat(32),
  digest: 'c'.repeat(64), checklist, citations,
};

function fixture(overrides = {}, options = {}) {
  const calls = [];
  const handlers = {
    classify_receipt: () => toolSuccess('classify_receipt', { status: 'classified', receipt }),
    resolve_policy: () => toolSuccess('resolve_policy', evidence),
    create_draft: () => toolSuccess('create_draft', draft),
    ...overrides,
  };
  const tools = {};
  for (const [name, handler] of Object.entries(handlers)) {
    tools[name] = handler && (args => {
      calls.push(args);
      return handler(args);
    });
  }
  const execute = createTravelExecutor({ task_id, question, currentVersion: () => 2, maxSteps: 3, tools, ...options });
  return { calls, execute, plan: travelPlan(task_id, 2) };
}

test('future-01-plan-dependency-validation', async () => {
  const { execute, calls, plan } = fixture();
  const [classify, resolve, write] = plan.steps;
  const proposal = (...steps) => ({ ...plan, steps });
  const invalid = [
    { ...plan, plan_version: 1 },
    { ...plan, plan_version: 3 },
    proposal(classify, resolve, { ...write, dependencies: [] }),
    proposal(classify, resolve, { ...write, dependencies: ['missing'] }),
    proposal(classify, { ...resolve, dependencies: ['draft'] }, write),
    proposal(classify, resolve, { ...write, step_id: 'evidence' }),
    proposal(classify, resolve, { ...write, input_refs: ['classify'] }),
    proposal(classify, resolve, { ...write, tool: 'approve' }),
  ];
  for (const candidate of invalid) {
    const duplicate = new Set(candidate.steps.map(step => step.step_id)).size !== 3;
    const code = candidate.plan_version !== 2 ? 'STALE_PLAN' : duplicate ? 'DUPLICATE_STEP' : 'INVALID_PLAN';
    await assert.rejects(execute(candidate), { code });
  }
  assert.deepEqual(calls, []);
  const result = await execute(proposal(write, resolve, classify));
  assert.equal(result.status, 'waiting_confirmation');
  assert.deepEqual(result.draft, draft);
  assert.deepEqual(calls.map(call => call.inputs), [{ question }, { question, classify: { status: 'classified', receipt } }, { evidence }]);
  assert.equal(calls.filter(call => call.tool === 'create_draft').length, 1);
  assert.equal(result.draft.ticket_number, null);
});

test('preflight rejects forged authority, altered criteria, incomplete capabilities and exhausted budgets', async () => {
  const { execute, plan, calls } = fixture();
  for (const patch of [{ task_id: 'other' }, { actor: 'employee-a' }, { plan_version: '2' }, { steps: [] }]) {
    await assert.rejects(execute({ ...plan, ...patch }));
  }
  for (const patch of [
    { success_criteria: 'ok' }, { operation_key: 'from-model' }, { tool: 'confirm' },
    { dependencies: ['evidence', 'evidence'] }, { input_refs: ['evidence', 'actor'] },
  ]) {
    const candidate = structuredClone(plan);
    Object.assign(candidate.steps[2], patch);
    await assert.rejects(execute(candidate), { code: 'INVALID_PLAN' });
  }
  assert.deepEqual(calls, []);
  const unbound = fixture({ create_draft: undefined });
  await assert.rejects(unbound.execute(plan), { code: 'UNAVAILABLE_TOOL' });
  assert.deepEqual(unbound.calls, []);
  for (const maxSteps of [2, -1, Infinity, undefined]) {
    const limited = fixture({}, { maxSteps });
    await assert.rejects(limited.execute(plan), { code: 'STEP_BUDGET_EXCEEDED' });
    assert.deepEqual(limited.calls, []);
  }
});

test('failed or ungrounded prerequisites never reach the draft writer', async () => {
  for (const [tool, result, expected] of [
    ['classify_receipt', { status: 'clarification_required' }, 'clarification_required'],
    ['classify_receipt', { status: 'classified', receipt: '' }, 'failed'],
    ['resolve_policy', { status: 'insufficient_evidence' }, 'insufficient_evidence'],
    ['resolve_policy', { ...evidence, receipt: 'other' }, 'failed'],
    ['resolve_policy', { ...evidence, checklist: [...checklist, 'unsupported'] }, 'failed'],
    ['resolve_policy', { ...evidence, checklist: ['unsupported [2]'] }, 'failed'],
    ['resolve_policy', { ...evidence, citations: [] }, 'failed'],
    ['resolve_policy', { ...evidence, citations: [{}] }, 'failed'],
  ]) {
    const { execute, calls, plan } = fixture({ [tool]: () => toolSuccess(tool, result) });
    assert.equal((await execute(plan)).status, expected);
    assert.equal(calls.at(-1).tool, tool);
    assert.ok(!calls.some(call => call.tool === 'create_draft'));
  }
});

test('a completed task cannot expose its preview again or trigger confirmation', async () => {
  const { execute, calls, plan } = fixture({
    confirm: () => toolSuccess('confirm', { status: 'confirmed' }),
    approve: () => toolSuccess('approve', { status: 'delivered' }),
  });
  assert.equal((await execute(plan)).status, 'waiting_confirmation');
  await assert.rejects(execute(travelPlan('other', 2)), { code: 'INVALID_TASK' });
  await assert.rejects(execute(travelPlan(task_id, 1)), { code: 'STALE_PLAN' });
  await assert.rejects(execute(plan), { code: 'AWAITING_CONFIRMATION' });
  assert.deepEqual(calls.map(call => call.tool), ['classify_receipt', 'resolve_policy', 'create_draft']);
});

test('the executor snapshots validated steps, protects evidence and accounts for failed attempts', async () => {
  const { execute, calls, plan } = fixture({
    create_draft({ inputs }) {
      inputs.evidence.checklist[0] = 'tampered [1]';
      return toolSuccess('create_draft', { ...draft, checklist: inputs.evidence.checklist });
    },
  });
  const result = execute(plan);
  plan.steps[2].tool = 'approve';
  assert.equal((await result).status, 'waiting_reconciliation');
  assert.equal(calls.at(-1).tool, 'create_draft');
  const failed = fixture({ classify_receipt: () => toolFailure('classify_receipt', 'BUSY', '繁忙') });
  assert.equal((await failed.execute(failed.plan)).status, 'failed');
  await assert.rejects(failed.execute(failed.plan), { code: 'STEP_BUDGET_EXCEEDED' });
  assert.equal(failed.calls.length, 1);
});

test('an uncertain write or inconsistent preview cannot be retried or reported as a grounded draft', async () => {
  const invalid = [
    { status: 'delivered' }, { ticket_number: 'TRV-1' }, { digest: '' }, { draft_number: null },
    { checklist: ['different [1]'] }, { citations: [{ ...citations[0], ordinal: 3 }] },
  ];
  for (const create_draft of [
    () => { throw new Error('connection lost'); },
    () => toolFailure('create_draft', 'UNKNOWN_WRITE', '写入结果不明'),
    () => toolSuccess('create_draft', { status: 'draft' }),
    ...invalid.map(patch => () => toolSuccess('create_draft', { ...draft, ...patch })),
  ]) {
    const { execute, plan, calls } = fixture({ create_draft }, { maxSteps: 9 });
    const result = await execute(plan);
    assert.equal(result.status, 'waiting_reconciliation');
    assert.equal(result.draft, undefined);
    assert.deepEqual(await execute(plan), result);
    assert.equal(calls.filter(call => call.tool === 'create_draft').length, 1);
  }
});

test('a definitive write refusal or evidence revocation never reports a draft', async () => {
  for (const [response, expected] of [
    [toolFailure('create_draft', 'WRITE_NOT_APPLIED', '未写入'), 'failed'],
    [toolSuccess('create_draft', { status: 'insufficient_evidence' }), 'insufficient_evidence'],
  ]) {
    const { plan, execute, calls } = fixture({ create_draft: () => response });
    const outcome = await execute(plan);
    assert.equal(outcome.status, expected);
    assert.equal(outcome.draft, undefined);
    assert.equal(calls.filter(call => call.tool === 'create_draft').length, 1);
  }
});

test('a stale completion withholds the preview and blocks any second write', async () => {
  let version = 2;
  const { plan, execute, calls } = fixture({
    create_draft() {
      version++;
      return toolSuccess('create_draft', draft);
    },
  }, { currentVersion: () => version, maxSteps: 6 });
  await assert.rejects(execute(plan), { code: 'STALE_PLAN' });
  await assert.rejects(execute(travelPlan(task_id, 3)), { code: 'AWAITING_CONFIRMATION' });
  assert.equal(calls.filter(call => call.tool === 'create_draft').length, 1);
});

test('operation keys survive a new attempt while execution IDs and unrelated task keys differ', async () => {
  let unavailable = true;
  const read = () => unavailable ? toolFailure('resolve_policy', 'BUSY', '繁忙') : toolSuccess('resolve_policy', evidence);
  const { execute, plan, calls } = fixture({ resolve_policy: read }, { maxSteps: 5 });
  assert.equal((await execute(plan)).status, 'failed');
  unavailable = false;
  const result = await execute(plan);
  assert.equal(result.status, 'waiting_confirmation');
  assert.equal(calls[1].operation_key, calls[3].operation_key);
  assert.equal(new Set(calls.map(call => call.attempt_id)).size, 5);
  assert.match(result.operation_key, /^[a-f0-9]{32}$/);
  const next = fixture({}, { currentVersion: () => 3 });
  assert.equal((await next.execute(travelPlan(task_id, 3))).operation_key, result.operation_key);
  const other = fixture({}, { task_id: 'another' });
  assert.notEqual((await other.execute(travelPlan('another', 2))).operation_key, result.operation_key);
});

test('a version change, cancellation or concurrent submission cannot dispatch an ineligible step', async () => {
  let version = 2;
  const controller = new AbortController();
  const { execute, plan, calls } = fixture({
    resolve_policy() {
      version++;
      return toolSuccess('resolve_policy', evidence);
    },
  }, { currentVersion: () => version });
  const running = execute(plan);
  await assert.rejects(execute(plan), { code: 'TASK_RUNNING' });
  await assert.rejects(running, { code: 'STALE_PLAN' });
  assert.ok(!calls.some(call => call.tool === 'create_draft'));
  const cancelled = fixture({}, { signal: controller.signal });
  controller.abort();
  await assert.rejects(cancelled.execute(plan), { name: 'AbortError' });
  assert.deepEqual(cancelled.calls, []);
});
