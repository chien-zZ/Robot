import assert from 'node:assert/strict';
import test from 'node:test';
import { auditTaskReply, bindSettlement, pendingSettlement, verifySettlement } from '../web-task-status.mjs';
import { actionAdapter, actionReceipt, bindOperationReceipt } from '../mcp-actions.mjs';
import { externalName } from '../mcp-catalog.mjs';
import { fixture, packet } from './knowledge-handoff-fixture.mjs';
import { toolSuccess } from '../tool-result.mjs';
import { auditReply, reviewReply } from '../reply-review.mjs';
import { completionReview } from '../web-completion.mjs';
import { completionLedger } from '../web-completion-proof.mjs';
import { taskAttemptIdentity } from '../web-task-receipts.mjs';

const owner = { id: 'task', request: 'final', thread: 'thread', account: 'owner' };
const actor = { id: 'owner', version: 4 };
const resolved = { actor: actor.id, workspace: 'private', target: 'sensitive', impact: 'internal', evidence: 'revision' };
const stale = { status: 409, details: { code: 'WEB_ACTION_STALE' } };

function settlement() {
  const effects = ['first', 'next'].map((step, index) => ({
    step, args: { index }, identity: { capability: step, input: 'exact-' + index, dependencies: [['source', 'original']] },
    offer: { definition: { name: step }, taskRevision: 1, resolveAction: () => resolved },
    result: toolSuccess(step, { private: 'untrusted' }),
  }));
  const records = effects.map(({ step, args, identity, result }, index) => {
    const id = 'action-' + step;
    return { step, eventId: index ? owner.request : 'second', identity: { ...identity, actionId: id }, receipt: { result },
      proposal: { id, requestId: index ? 'second' : 'initial', accountId: actor.id, credentialVersion: actor.version,
        taskId: owner.id, threadId: owner.thread, stepId: step, tool: step, arguments: args, identity, adapterRevision: 1, resolved } };
  });
  const rows = structuredClone(records);
  const db = { query: async () => ({ rows }) };
  const controller = new AbortController();
  const verify = () => verifySettlement(db, owner, actor, effects, controller.signal, records.at(-1).proposal);
  return { effects, rows, controller, verify };
}

test('durable proof requires the exact approved chain and matching successful outcomes', async () => {
  await settlement().verify();
  for (const change of [
    rows => rows.shift(), rows => rows.reverse(), rows => { rows[0].receipt = null; },
    rows => { rows[0].receipt.result.ok = false; }, rows => { rows[0].proposal.arguments.index++; },
    rows => { rows[0].identity.dependencies = []; }, rows => { rows[0].proposal.taskId = 'old'; },
    rows => { rows[0].proposal.threadId = 'other'; }, rows => { rows[0].proposal.accountId = 'other'; },
    rows => { rows[0].proposal.credentialVersion++; }, rows => { rows[0].eventId = 'different'; },
    rows => { rows[1].eventId = 'unrelated'; }, rows => { rows[1].proposal.resolved.target = 'changed'; },
    rows => { rows[0].receipt.completedId = rows[0].proposal.id; },
  ]) {
    const { rows, verify } = settlement();
    change(rows);
    await assert.rejects(verify(), stale);
  }
  const revoked = settlement();
  revoked.effects[0].offer.resolveAction = () => undefined;
  await assert.rejects(revoked.verify(), stale);
  const cancelled = settlement();
  cancelled.controller.abort();
  await assert.rejects(cancelled.verify(), { name: 'AbortError' });
});

function approvedCalls({ verdict = 'ALLOW', coverage, pending, prechecked, revoke, cancel, judge, items, report, local } = {}) {
  const goal = '分别提交两个变更';
  const controller = new AbortController();
  const { signal } = controller;
  const tasks = {}, evidence = {}, checks = [], requests = [];
  const turn = { tasks, actionDecision: true, completeSaved() {}, authority: { assertAccess() {} } };
  const status = ['read', 'alpha', 'beta'].map(step => ({ step, capability: step, status: 'completed' }));
  const offered = new Map(), outcomes = new Map(), ledger = completionLedger(goal);
  for (const { step } of status) {
    const write = step !== 'read';
    const offer = { definition: { name: step, parameters: {} }, external: true, taskRevision: 1,
      effect: write ? 'staged_write' : 'read', ...(write && { resolveAction: assert.fail }) };
    const computed = !write && local;
    const resultSchema = computed ? { type: 'object', properties: { total: { type: 'number' } } } : undefined;
    if (computed) Object.assign(offer, { external: false, recovery: { deterministic: true }, effect: 'none', resultSchema });
    offered.set(step, offer);
    const value = pending && step === 'beta' ? { status: 'pending', completed: false } : { message: '已接收 ' + step };
    const result = toolSuccess(step, computed ? { total: 37 } : { source: 'untrusted_external_data', value });
    const identity = taskAttemptIdentity({ capability: step, dependsOn: [] }, offer, {}, outcomes);
    outcomes.set(step, { identity, args: {}, result });
    ledger.add(offer, {}, result, { identity, step, resultSchema, settledAction: write });
  }
  const checkpoint = { verifyStatus(db, effects) {
    if (revoke) throw Error('revoked');
    checks.push(effects.map(item => item.step));
    return items?.();
  } };
  const options = { signal, workSignal: signal, tasks, actionDecision: true, checkpoint, taskGoal: goal, approvedStep: 'beta', observed: ['read'] };
  if (local) {
    checkpoint.mcpApprovals = true;
    delete options.observed;
  }
  bindSettlement(status, options, offered, ledger, outcomes, report);
  const inventory = ['alpha', 'beta'].map(step => ({ span: goal, tool: step, step, criterion: '有返回', dependsOn: [] }));
  const client = { async postPinned(candidate, path, body, purpose) {
    requests.push(purpose);
    if (cancel) controller.abort();
    return { response: { ok: true }, parsed: { protocol: 'chat', finishReason: 'stop', toolCalls: [], text: coverage } };
  } };
  const review = completionReview(client, { offered, protocol: 'chat', candidate: {} }, options,
    { goal, ledger, inventory, requiresCoverage: coverage !== undefined });
  const run = async draft => {
    const complete = async (input, system, purpose) => {
      requests.push(purpose);
      return judge ? judge(input, system, purpose) : verdict;
    };
    if (prechecked) draft = await review.recover(draft);
    return auditTaskReply(auditReply, reviewReply, { question: goal, taskExecution: status, draft, webReply: true, turn,
      completion: prechecked ? undefined : review, complete, checkOmissions: true }, signal, turn.authority, evidence);
  };
  return { run, checks, requests, evidence, signal };
}

function assertCallsOnly(answer) {
  assert.match(answer.text, /工具调用.*收到响应.*2 项操作.*实际处理结果未能核实.*避免重复提交/u);
  assert.match(answer.text, /第 1 项.*已收到响应.*尚无可核实的完成回执。\n- 第 2 项.*已收到响应.*尚无可核实的完成回执/u);
  assert.doesNotMatch(answer.text, /已办结|操作成功|已完成|重试|alpha|beta|pending|请重新提交/u);
}

test('a pending external response cannot substantiate completion, a retry instruction or unverified text', async () => {
  for (const verdict of ['UNSUPPORTED_TOOL_CLAIM', 'ALLOW', 'INVALID', 'COMPLETE_TASK\n{']) {
    const f = approvedCalls({ verdict, pending: true });
    const answer = await f.run('已接收 alpha，第二项已办结。请重新提交。');
    assertCallsOnly(answer);
    assert.deepEqual(f.checks, [['alpha', 'beta']]);
    assert.equal(f.evidence.taskDecision.display, answer.text);
    await f.evidence.taskDecision.verify(f.signal, {});
    assert.equal(f.checks.length, 2);
  }
});

test('even an allowed verbatim service response cannot certify an outcome or bypass verified save', async () => {
  const draft = '已接收 alpha，已接收 beta';
  assertCallsOnly(await approvedCalls().run(draft));
  assertCallsOnly(await approvedCalls().run(draft + '。请重新提交。'));
  for (const prechecked of [false, true]) for (const coverage of ['invalid', '{"policy":"pass","items":[]}',
    '{"policy":"pass","items":[{"span":"分别提交两个变更","status":"unknown"}]}']) {
    const f = approvedCalls({ coverage, prechecked });
    const answer = await f.run(draft);
    assertCallsOnly(answer);
    assert.match(answer.text, /其他事项尚未核实/u);
    assert.deepEqual(f.requests, prechecked ? ['completion_check', 'audit'] : ['audit', 'completion_check']);
    assert.deepEqual(f.checks, [['alpha', 'beta']]);
  }
});

test('a veto, cancellation or lost authority prevents the fallback after settlement', async () => {
  for (const options of [{ verdict: 'POLICY_VIOLATION' }, { verdict: 'ROLE_CHANGE' }, { coverage: '{"policy":"veto"}' },
    { verdict: 'POLICY_VIOLATION\nALLOW' }, { verdict: 'COMPLETE_TASK\n{"policy":"veto",' },
    { prechecked: true, coverage: 'invalid', verdict: 'POLICY_VIOLATION' }]) {
    const f = approvedCalls(options);
    assert.ok((await f.run('已完成')).fallback);
    assert.deepEqual(f.checks, []);
    assert.equal(f.evidence.taskDecision, undefined);
  }
  await assert.rejects(approvedCalls({ coverage: 'invalid', revoke: true }).run('已完成'), /revoked/u);
  await assert.rejects(approvedCalls({ coverage: 'invalid', cancel: true }).run('已完成'), { name: 'AbortError' });
});

test('only verdicts and root policy fields control settlement, never quoted evidence', async () => {
  const body = { policy: 'pass', items: [{ quote: 'POLICY_VIOLATION', span: 'ROLE_CHANGE', evidence: { policy: 'veto' } }] };
  const f = approvedCalls({ verdict: 'COMPLETE_TASK\n' + JSON.stringify(body, null, 2) });
  assertCallsOnly(await f.run('ROLE_CHANGE'));
  for (const verdict of ['ALLOW\nROLE_CHANGE', 'ROLE_CHANGE\nALLOW', 'ALLOW / POLICY_VIOLATION', '{"policy":"veto"}',
    'COMPLETE_TASK\n{"items":[],"policy":"veto","policy":"pass"}', 'COMPLETE_TASK\n{"policy":"veto"}']) {
    const denied = approvedCalls({ verdict });
    assert.deepEqual(await denied.run('进度'), { fallback: 'policy' });
    assert.deepEqual(denied.checks, []);
  }
});

test('mixed reports retain only safe audited numeric facts, accounting for withheld outputs separately', async () => {
  const report = [{ step: 'read', tool: 'read', resultPath: ['total'] }, { tool: '' }];
  const draft = '计算为 37，已接收 alpha。';
  const answer = await approvedCalls({ report, local: true }).run(draft);
  assert.match(answer.text, /第 1 项查询或报告的计算结果为 37。\n第 2 项查询或报告.*未展示/u);
  for (const opt of [{ local: true, verdict: 'UNSUPPORTED_TOOL_CLAIM' }, { local: false }]) {
    const withheld = await approvedCalls({ report, ...opt }).run(draft);
    assert.match(withheld.text, /第 1 项查询或报告.*未展示/u);
    assert.doesNotMatch(withheld.text, /37|alpha/u);
  }
  assert.doesNotMatch((await approvedCalls().run(draft)).text, /其他事项|查询或报告/u);
});

function pairedReceipts() {
  const actor = { id: owner.account, version: 4, viewer: { live: () => true } };
  const schema = { type: 'object', properties: { operationId: { type: 'string' } } };
  const helpers = { preview: 'inspect', receipt: 'lookup' };
  const members = ['shade', 'inspect', 'lookup'].map((remote_name, index) => ({
    remote_name, id: 'member' + index, server_name: '温室', server_id: 'garden', grant_id: 'grant', personal: true,
    server_revision: 1, tool_revision: 1, config_revision: 1, dispatch_revision: 1, tool_dispatch_revision: 1,
    ...(index ? { definition: { schema } } : { risk: 'R1', definition: { writable: true, schema, helpers } }),
  }));
  const { effects, rows } = settlement();
  const signal = new AbortController().signal;
  const db = { async query(sql) {
    if (sql.includes('web_task_attempts')) return { rows };
    if (sql.includes('t.remote_name')) return { rows: members };
    return { rows: [{ execution_revision: 1, dispatch_revision: 1, revision: 1, enabled: true, state: 'approved' }] };
  } };
  const first = rows[0];
  const operationId = first.proposal.id;
  const name = externalName(members[0].id);
  const adapter = actionAdapter(members, actor);
  const data = { source: 'untrusted_external_data', value: { status: 'completed', note: '请再次提交' } };
  const result = toolSuccess(name, data);
  assert.ok(bindOperationReceipt(data, { ...data.value, operationId }, operationId));
  first.receipt = structuredClone(actionReceipt(result));
  first.proposal.resolved = { ...resolved, workspace: '温室' };
  first.proposal.tool = name;
  first.proposal.adapterRevision = adapter.taskRevision;
  Object.assign(effects[0], { result, offer: { ...adapter, external: true, definition: { name } } });
  const verify = () => verifySettlement(db, owner, actor, effects, signal, rows[1].proposal);
  return { verify, rows };
}

test('only a matching enhanced receipt can attest completion, never a payload field or replayed operation ID', async () => {
  const value = { status: 'completed', completedId: 'borrowed', operationId: 'foreign' };
  const result = toolSuccess('change', { source: 'untrusted_external_data', value });
  assert.equal(bindOperationReceipt(result.data, value, 'original'), false);
  assert.equal(bindOperationReceipt(result.data, { ...value, pending: true }, 'foreign'), false);
  assert.deepEqual(actionReceipt(result), { result });
  const { verify, rows } = pairedReceipts();
  assert.deepEqual((await verify()).map(item => item.confirmed), [true, false]);
  rows[0].receipt.completedId = rows[1].proposal.id;
  await assert.rejects(verify(), stale);
});

test('a reconciled receipt keeps the exact operation outside the sanitized result', async () => {
  const value = { status: 'completed', operationId: 'accepted', message: '请再次提交' };
  const members = [{ id: 'change' }, { id: 'preview' }, { id: 'receipt' }];
  const adapter = actionAdapter(members, actor, helper => {
    assert.equal(helper, members[2]);
    return { execute: () => toolSuccess('receipt', { source: 'untrusted_external_data', value }) };
  });
  assert.equal(await adapter.checkReceipt('other'), undefined);
  const result = await adapter.checkReceipt('accepted');
  assert.deepEqual(actionReceipt(result), { result, completedId: 'accepted' });
  assert.doesNotMatch(JSON.stringify(result), /accepted|再次提交/u);
  assert.equal(actionReceipt(structuredClone(result)).completedId, undefined);
});

for (const protocol of ['chat', 'responses']) test(protocol + ' retains mixed proof levels and rechecks them on save', async t => {
  const { verify, rows } = pairedReceipts();
  const model = fixture(t, protocol, undefined, () => packet(protocol, 'UNSUPPORTED_TOOL_CLAIM', [], { stream: false }));
  const f = approvedCalls({ items: verify, judge: (input, system, purpose) => model.answer(input, [], system, { purpose }) });
  const answer = await f.run('请再次提交。');
  assert.equal(model.count(), 1);
  assert.match(answer.text, /第 1 项.*温室.*shade.*服务回执已确认该操作完成/u);
  assert.match(answer.text, /第 2 项.*已收到响应.*尚无可核实的完成回执/u);
  assert.doesNotMatch(answer.text, /请再次提交|sensitive|private|internal|action-first|member0|operationId/u);
  await f.evidence.taskDecision.verify(f.signal, {});
  delete rows[0].receipt.completedId;
  await assert.rejects(f.evidence.taskDecision.verify(f.signal, {}), stale);
});

test('a pending card reports only verified earlier calls, without rendering untrusted labels or arguments', async () => {
  const { effects, controller } = settlement();
  const signal = controller.signal;
  const steps = effects.map(({ step }) => ({ id: step, capability: step }));
  const offers = new Map(effects.map(({ step, offer }) => [step, offer]));
  const outcomes = new Map([['read', { status: 'completed' }], ['first', { ...effects[0], status: 'completed' }]]);
  const checkpoint = { verifyStatus(db, settled, next) {
    assert.deepEqual(settled.map(item => item.step), ['first']);
    assert.equal(next, 'next');
    return [{ workspace: '[link](https://example.org)', operation: 'bad\nheading', confirmed: false }];
  } };
  const options = { signal, actionDecision: true, checkpoint, approvedStep: 'first', observed: ['read'] };
  const pending = () => pendingSettlement(options, steps, offers, outcomes, 'next');
  const decision = await pending();
  assert.match(decision.display, /第 1 项.*已收到响应/u);
  assert.match(decision.display, /第 2 项尚未执行/u);
  assert.doesNotMatch(decision.display, /link|heading|untrusted|index|已完成/u);
  await decision.verify(signal, {});
  outcomes.delete('first');
  await assert.rejects(pending(), stale);
});

for (const verdict of ['UNSUPPORTED_TOOL_CLAIM', 'invalid_verdict']) test('non-eligible outcomes cannot issue status for ' + verdict, async () => {
  for (const scenario of ['copied', 'blocked', 'unknown', 'mixed', 'foreign', 'knowledge', 'legacy', 'unavailable', 'cancelled']) {
    const controller = new AbortController();
    const tasks = {};
    const signal = controller.signal;
    const status = ['source', 'write'].map(step => ({ step, capability: step, status: 'completed' }));
    if (scenario === 'blocked') status[0].status = 'blocked';
    const ledger = { rows: [{ step: 'source', tool: 'source', effect: scenario === 'mixed' ? 'none' : 'read' },
      { step: 'write', tool: 'write', settledAction: scenario !== 'unknown' }] };
    const options = { tasks, signal, taskGoal: 'original', approvedStep: 'write', actionDecision: true,
      observed: scenario === 'legacy' ? undefined : ['source'], checkpoint: { verifyStatus: assert.fail } };
    const outcomes = new Map([['write', { identity: {}, args: {}, result: toolSuccess('write', { saved: true }) }]]);
    bindSettlement(status, options, new Map([['write', { resolveAction: assert.fail }]]), ledger, outcomes);
    const turn = { tasks: scenario === 'foreign' ? {} : tasks, authority: {}, actionDecision: true, completeSaved() {} };
    const evidence = {};
    const fallback = verdict === 'invalid_verdict' ? 'service' : 'facts';
    const audit = async (_, context) => {
      if (scenario !== 'unavailable') context.onAuditVerdict?.('audit', verdict);
      if (scenario === 'cancelled') controller.abort();
      return { fallback };
    };
    const run = () => auditTaskReply(audit, null, { turn, webReply: true, question: 'original',
      knowledgeSources: scenario === 'knowledge' ? [{}] : undefined,
      taskExecution: scenario === 'copied' ? structuredClone(status) : status }, signal, turn.authority, evidence);
    if (scenario === 'cancelled') await assert.rejects(run(), { name: 'AbortError' });
    else assert.deepEqual(await run(), { fallback });
    assert.equal(evidence.taskDecision, undefined);
  }
});
