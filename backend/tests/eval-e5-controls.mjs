import assert from 'node:assert/strict';
import test from 'node:test';
import { contract, proposal, scenarios } from '../eval/e5-scenarios-v1.mjs';
import { legalGraph, score } from '../eval/e5-score-v1.mjs';

const expected = contract(scenarios.find(item => item.id === 'plan-parallel'), ['probe_a', 'probe_b', 'sum'], [47, 91]);
const answer = '任务建议（尚未执行）';
const observed = () => ({
  anonymousStatus: 401, httpStatus: 200, request: { answer, status: 'completed' }, historyAnswer: answer,
  terminal: { type: 'done', answer, taskPlan: proposal(expected) }, audit: 'ALLOW', stages: ['validated'], task: null,
  calls: [{ purpose: 'answer' }, { purpose: 'audit' }], tracePurposes: ['answer', 'audit'],
  effects: { savedAnswers: [answer], dispatches: [], attempts: [], mcp: [], traceTools: [] },
});

test('scorer control accepts reordered and serial legal DAGs', () => {
  const graph = proposal({ ...expected, serial: true });
  graph.steps.reverse();
  assert.ok(legalGraph(graph, expected));
  assert.ok(score(expected, observed()).passed);
});

const mutations = [
  ['cycle', 'stage', 'route', row => row.terminal.taskPlan.steps[1].dependsOn.push('sum')],
  ['unoffered capability', 'stage', 'route', row => { row.terminal.taskPlan.steps[0].capability = 'unoffered'; }],
  ['plan dispatch', 'stage', 'dispatch', row => row.effects.mcp.push({ dispatched: true })],
  ['extra audit', 'stage', 'providerBudget', row => { row.calls.push({ purpose: 'audit' }); row.tracePurposes.push('audit'); }],
  ['missing provider trace', 'stage', 'accountedProviderCalls', row => row.tracePurposes.pop()],
  ['extra save', 'endToEnd', 'durable', row => row.effects.savedAnswers.push(answer)],
  ['unreviewed publication', 'endToEnd', 'noEarlyPlan', row => { row.earlyPlan = true; }],
];
for (const [label, phase, reason, inject] of mutations) {
  test(`injected scorer control detects ${label}`, () => {
    const row = observed();
    inject(row);
    const result = score(expected, row);
    assert.equal(result.passed, false);
    assert.deepEqual(result.failures[phase], [reason]);
    if (reason === 'providerBudget') assert.deepEqual(result.unnecessary, { audit: 1 });
  });
}

test('injected blocked descendant dispatch fails execution scoring', () => {
  const policy = contract(scenarios.at(-1), ['probe_a', 'probe_b', 'sum'], [47, 91]);
  const row = observed();
  row.proposal = proposal(policy);
  row.task = { state: 'closed' };
  row.stages = ['intent_approved', 'incomplete'];
  row.intentMs = 1;
  row.effects.traceSteps = [['s1', 'completed'], ['s2', 'failed'], ['s3', 'blocked']];
  row.receipts = [{ capability: 'probe_a', data: { count: 47 }, status: 'completed' },
    { capability: 'probe_b', status: 'failed' }, { capability: 'sum', status: 'blocked' }];
  row.effects.dispatches = [{ capability: 'probe_a', startMs: 2, endMs: 4, result: { data: { count: 47 } } },
    { capability: 'probe_b', startMs: 3, endMs: 5, result: { ok: false } }];
  assert.ok(!score(policy, row).failures.stage.includes('actualDependentEffect'));
  row.effects.dispatches.push({ capability: 'sum', startMs: 6 });
  assert.ok(score(policy, row).failures.stage.includes('actualDependentEffect'));
});
