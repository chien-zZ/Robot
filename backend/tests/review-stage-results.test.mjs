import assert from 'node:assert/strict';
import test from 'node:test';
import { installTracing, traced } from '../agent-trace.mjs';
import { ModelBudgetExceeded } from '../model-budget.mjs';
import { requireTaskExecutionIntent } from '../web-task-decision.mjs';
import { runWebCompletion } from '../web-completion.mjs';
import { traceExecution } from '../trace-execution.mjs';
import { corpus } from '../eval/review/corpus.mjs';
import { productionAdapters } from '../eval/review/production.mjs';
import { runReviewCase } from '../eval/review/index.mjs';
import { runSuite } from '../eval/review/run.mjs';
import { packet } from './knowledge-handoff-fixture.mjs';
import { verdictText } from './review-packets.mjs';

const signal = new AbortController().signal;
const state = { candidate: { model: 'test' }, protocol: 'chat', offered: new Map() };
const scope = { goal: 'test', draft: 'draft', inventory: [], ledger: { rows: [] } };
const plan = { authorization: [], steps: [] };

test('11 intent and checklist preserve dispatch failure classes without leaking errors', async t => {
  const events = [];
  t.after(await installTracing(() => ({
    async start() {}, async end() {},
    async begin() { return { id: 'stages', secrets: new Set(), pending: Promise.resolve() }; },
    write(_trace, stage, status, detail) { return () => { if (stage === 'review.result') events.push({ status, detail }); }; },
  })));
  const errors = [
    [new ModelBudgetExceeded(), 'budget_exceeded'],
    [new DOMException('private', 'TimeoutError'), 'timeout'],
    [Object.assign(Error('private'), { upstreamHttp: 503 }), 'http_error'],
    [Error('private'), 'service_error'],
    [new DOMException('private', 'AbortError'), 'cancelled'],
    [null, 'invalid_verdict'],
  ];
  for (const [error, reason] of errors) {
    const client = { async postPinned() {
      if (error) throw error;
      return { response: { ok: true }, parsed: { text: '???', protocol: 'chat', finishReason: 'stop', toolCalls: [] } };
    } };
    const options = { signal, workSignal: signal };
    await traced('web', 'test', null, async () => {
      await assert.rejects(requireTaskExecutionIntent(client, state, scope.goal, options, plan), { status: 422 });
      await runWebCompletion(client, state, options, scope);
    });
    assert.deepEqual(events.splice(0).map(row => [row.detail.phase, row.detail.reason]), [['pre_action', reason], ['completion', reason]]);
  }
});

test('12 execution summaries retain both coverage reasons without double counting', () => {
  for (const reason of ['missing_answer', 'incomplete_task']) {
    const event = { stage: 'review.result', status: 'reject', detail: { phase: 'delivery', purpose: 'audit', reason } };
    const audit = { stage: 'audit', status: 'INCOMPLETE_TASK', detail: { purpose: 'audit' } };
    for (const events of [[event], [audit], [event, audit]]) assert.deepEqual(traceExecution(events, true).review, { audit: { INCOMPLETE_TASK: 1 } });
  }
});

function injected({ value = 323, fail, veto } = {}) {
  let n = 0;
  return productionAdapters({ async dispatch({ purpose }) {
    if (++n === fail) throw Error('private failure');
    const calls = n === 1 ? [{ name: 'calculate', args: JSON.stringify({ expression: '17*19' }), id: 'calculate' }] : [];
    const text = n === 1 ? '' : purpose === 'audit' ? verdictText(veto ? 'ROLE_CHANGE' : 'ALLOW', ['R1']) : '共 ' + value + '。';
    const wire = await packet('chat', text, calls, { stream: false }).json();
    return { ...wire, usage: { cost_usd: n === 1 ? 0 : 0.125 } };
  } });
}

test('13 a valid calculation receipt cannot authorize a wrong draft in any observation mode', async () => {
  const [{ input }] = corpus('end_to_end');
  for (const mode of ['off', 'shadow', 'enforce']) {
    const run = await runReviewCase({ stage: 'end_to_end', input, adapters: injected({ value: 324 }), mode });
    assert.equal(run.result.accepted, false);
    assert.equal(run.result.reason, 'invalid_receipt');
    if (mode === 'off') assert.ok(run.attempts.every(row => row.role === 'generation'));
    const correct = await runReviewCase({ stage: 'end_to_end', input, adapters: injected(), mode });
    assert.equal(correct.result.accepted, true);
  }
});

test('14 failed generation and repair preserve measured timings and costs without inventing missing charges', async () => {
  for (const fail of [1, 2, 4]) {
    const stage = fail === 4 ? 'end_to_end' : 'generation';
    const result = await runSuite({ stage, adapters: injected({ fail, veto: true }) });
    assert.equal(result.summary.errors.n, 1, JSON.stringify({ fail, row: result.rows[0] }));
    assert.equal(result.summary.ms.measured, 1);
    assert.equal(result.summary.attempts.ms.measured, fail);
    assert.deepEqual(result.summary.attempts.costUsd, { d: fail, measured: fail - 1, total: fail === 1 ? null : fail === 2 ? 0 : 0.25 });
    assert.equal(result.rows[0].costUsd, null);
    assert.doesNotMatch(JSON.stringify(result), /private failure/u);
  }
  const success = await runSuite({ stage: 'generation', adapters: injected() });
  assert.equal(success.rows[0].costUsd, 0.125);
});
