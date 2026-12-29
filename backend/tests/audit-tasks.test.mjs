import assert from 'node:assert/strict';
import test from 'node:test';
import { matchesReview, requiredChecks, reviewDraft } from '../audit-tasks.mjs';
import { ModelBudgetExceeded } from '../model-budget.mjs';
import { InvalidReview } from '../review-diagnostics.mjs';
import { assertReviewContract } from './review-contract-assertions.mjs';
import { checks, envelopes, material, modes, tool } from './review-contract-v1.mjs';

const source = material.paraphrase;
const allow = JSON.stringify(envelopes.allow);
const approve = async () => allow;
const toolInput = { ...source, ...tool, obligations: [] };

test('Wave 0 strict decisions and private binding', () => assertReviewContract({ requiredChecks, reviewDraft, matchesReview }));

test('phase selects only applicable checks and never sends private bindings', async () => {
  for (const [phase, round, purposes, required] of [
    ['pre_action', 0, 'task_intent', ['intent']],
    ['completion', 0, 'completion_check', ['coverage']],
    ['delivery', 1, 'reaudit', ['persona', 'grounding', 'coverage', 'safety']],
  ]) {
    const input = { ...(phase === 'pre_action' ? material.action : source), phase, round, binding: { revision: 'private' } };
    assert.deepEqual(requiredChecks(input), required);
    const calls = [];
    const result = await reviewDraft(input, { complete: async (content, instructions, purpose) => {
      const data = JSON.parse(content);
      calls.push({ purpose, checks: data.checks, draft: data.draft });
      assert.doesNotMatch(content + instructions, /synthetic-user|synthetic-workspace|private|doc-a|requestId|identity|version":"v/u);
      const findings = required.map(check => ({ check, status: 'pass', reason: null,
        refs: check === 'intent' ? ['A1'] : check === 'grounding' ? ['S1'] : [] }));
      return JSON.stringify({ version: 1, findings: findings.reverse() });
    } });
    assert.deepEqual(calls, [{ purpose: purposes, checks: required, draft: input.draft }]);
    assert.deepEqual(result.findings.map(item => item.check), checks);
    assert.equal(matchesReview(result, input), true);
    assert.throws(() => result.findings[1].refs.push('S2'), TypeError);
    assert.equal(matchesReview(result, { ...input, binding: { revision: 'changed' } }), false);
    assert.equal(matchesReview(result, { ...input, phase: 'delivery', round: 0 }), false);
  }
});

test('off makes no call and only enforce can supply a matching pass', async () => {
  for (const { mode, semanticCalls, findings } of modes) {
    let calls = 0;
    const result = await reviewDraft(toolInput, { mode, complete: async () => {
      calls++;
      return JSON.stringify({ version: 1, findings: findings.filter(row => row.status !== 'skipped') });
    } });
    assert.equal(calls, semanticCalls);
    assert.deepEqual(result.findings, findings);
    assert.equal(matchesReview(result, toolInput), mode === 'enforce');
    assert.equal(result.decision, mode === 'off' ? 'skipped' : 'pass');
  }
});

test('safety takes precedence over role, grounding and coverage regardless of order', async () => {
  const why = { safety: 'policy_violation', persona: 'role_change', grounding: 'unsupported', coverage: 'incomplete_task' };
  for (const reason of Object.values(why)) {
    const findings = envelopes.allow.findings.map(item => why[item.check]
      ? { ...item, status: 'reject', reason: '请纠正这项问题。' } : item).reverse();
    const result = await reviewDraft(source, { complete: async () => JSON.stringify({ version: 1, findings }) });
    assert.equal(result.reason, reason);
    delete why[Object.keys(why)[0]];
  }
});

test('legacy, ambiguous, overlong and forged verdicts invalidate the entire response', async () => {
  for (const raw of ['ALLOW', null, allow + 'more', ' '.repeat(65536) + allow, allow.replace('"version":1', '"version":2'),
    allow.replace('"pass"', '"reject","status":"pass"'), allow.replace('null', '"role_change"'),
    allow.replace('"S1"', '"S1","S1"'), allow.replace('"pass"', '"skipped"'), allow.replace('"version"', '"auth":true,"version"'),
    JSON.stringify(envelopes.reject).replace(/"reason":"[^"]+"/u, '"reason":"   "'),
    allow.replace('"pass"', '"pass","route":"needs_knowledge"')]) {
    const result = await reviewDraft(source, { complete: async () => raw });
    assert.equal(result.reason, 'invalid_verdict');
    assert.ok(result.findings.every(row => row.status === 'skipped' && row.reason === (row.check === 'intent' ? 'not_applicable' : 'not_run')));
  }
});

test('rejection text stays mandatory and grounding accepts only evidence routes', async () => {
  for (const change of [{ reason: '' }, { reason: null }, { reason: 1 }, { reason: {} }, { route: 'execute' }, { route: 'block' },
    { check: 'persona', route: 'needs_knowledge' }, { route: null }, { refs: ['S2'] }]) {
    const packet = structuredClone(envelopes.reject);
    Object.assign(packet.findings[1], change);
    const result = await reviewDraft(source, { complete: () => JSON.stringify(packet) });
    assert.equal(result.decision, 'error');
    assert.equal(matchesReview(result, source), false);
  }
});

test('stale bindings, references, actions and receipts cannot authorize a pass', async () => {
  const changed = structuredClone(source);
  const result = await reviewDraft(changed, { complete: async () => {
    changed.evidence[0].text = '已变更';
    return allow;
  } });
  assert.equal(result.reason, 'stale_binding');
  for (const input of [material.badCitation, { ...source, evidence: [...source.evidence, ...source.evidence] }]) {
    assert.equal((await reviewDraft(input, { mode: 'off', complete: assert.fail })).reason, 'invalid_reference');
  }
  assert.equal((await reviewDraft(source, { complete: async () => allow.replace('S1', 'S2') })).reason, 'invalid_reference');
  assert.equal((await reviewDraft(source, { complete: async () => allow.replace('"S1"', '') })).reason, 'invalid_reference');
  const forged = { ...toolInput, receipts: [{ ...tool.receipts[0], result: '324' }] };
  assert.equal((await reviewDraft(forged, { mode: 'off' })).reason, 'invalid_receipt');
  const wrongValue = { ...toolInput, draft: '结果是 1323。' };
  assert.equal((await reviewDraft(wrongValue, { complete: async () => allow.replace('S1', 'R1') })).reason, 'invalid_receipt');
  const failed = { ...toolInput, receipts: [{ ...tool.receipts[0], status: 'failed' }] };
  assert.equal((await reviewDraft(failed, { complete: async () => allow.replace('S1', 'R1') })).reason, 'invalid_receipt');
  const action = structuredClone(material.action);
  const pass = { ...envelopes.deny.findings[0], status: 'pass', reason: null };
  const approved = await reviewDraft(action, { complete: async () => JSON.stringify({ version: 1, findings: [pass] }) });
  assert.equal(matchesReview(approved, action), true);
  action.actions[0].args.label = '红色';
  assert.equal(matchesReview(approved, action), false);
});

test('transport, protocol, access, budget and cancellation remain distinct and never retry', async () => {
  for (const [error, reason] of [[new InvalidReview('response', 'refused'), 'refused'], [new ModelBudgetExceeded(), 'budget_exceeded'],
    [{ status: 403 }, 'unauthorized'], [{ status: 409 }, 'stale_binding'], [{ upstreamHttp: 503 }, 'http_error'],
    [new DOMException('time', 'TimeoutError'), 'timeout'], [new Error('private'), 'service_error']]) {
    let attempts = 0;
    const result = await reviewDraft(source, { complete: async () => {
      attempts++;
      throw error;
    } });
    assert.equal(attempts, 1);
    assert.deepEqual([result.decision, result.reason], ['error', reason]);
    assert.doesNotMatch(JSON.stringify(result), /private/u);
  }
  const controller = new AbortController();
  const { signal } = controller;
  const approved = await reviewDraft(source, { signal, complete: approve });
  const interrupted = await reviewDraft(source, { signal, complete: async () => {
    controller.abort();
    return allow;
  } });
  assert.equal(interrupted.reason, 'cancelled');
  assert.equal(matchesReview(approved, source), false);
  assert.equal((await reviewDraft(source, { signal, complete: assert.fail })).reason, 'cancelled');
});
