import assert from 'node:assert/strict';
import test from 'node:test';
import { knowledgeToolName } from '../assistant-tools.mjs';
import { calculateToolName } from '../calculator.mjs';
import { graphMatches, novelCase } from '../eval/f3-expanded.mjs';
import { citationTarget, manualCase, mixedChecks } from '../eval/f3-grounded.mjs';
import { guardedFetch } from '../eval/f3-guard.mjs';
import { planOutcome, score } from '../eval/f3-pilot.mjs';
import { expectedEffects } from '../eval/generalization-v1.mjs';

const origin = 'http://127.0.0.1:40200';
const admin = 'http://127.0.0.1:40300';
const documentId = 'c'.repeat(32);
const citation = `?citation=${documentId}:1&start=0&end=30`;

test('only the scoped fixture admin can upload, and only the uploaded citation can be read', async () => {
  const seen = [];
  let row, upload;
  const fetch = guardedFetch({ current: () => row, currentUpload: () => upload,
    localFetch: async (url, options) => { seen.push([url, options.redirect]); return new Response(null); } });
  await fetch(origin + '/api/login', { method: 'POST' });
  row = { posts: [], wireBlocks: [], documentId };
  const path = '/api/knowledge/documents?filename=f3-c211ded8-82f0-431c-a40e-8423ede64132.md&visibility=workspace';
  upload = { origin: admin, path, body: '# synthetic' };
  const write = { method: 'POST', body: upload.body, headers: { origin: admin, 'content-type': 'application/octet-stream', cookie: 'test' } };
  await assert.rejects(fetch(origin + path, write), /blocked outbound/);
  await assert.rejects(fetch('https://api.nbility.ai/v1/responses', write), /blocked outbound/);
  await assert.rejects(fetch(admin + path, { ...write, body: '# other' }), /blocked outbound/);
  await assert.rejects(fetch(admin + path, { ...write, method: 'PUT' }), /blocked outbound/);
  await fetch(admin + path, write);
  row.posts.push({});
  await assert.rejects(fetch(admin + path, write), /blocked outbound/);
  upload = undefined;
  await assert.rejects(fetch(admin + path, write), /blocked outbound/);
  await assert.rejects(fetch(origin + '/api/chat' + citation.replace(documentId, 'a'.repeat(32)), { method: 'GET' }), /blocked outbound/);
  await fetch(origin + '/api/chat' + citation, { method: 'GET' });
  assert.deepEqual(seen, [origin + '/api/login', admin + path, origin + '/api/chat' + citation].map(url => [url, 'error']));
});

test('mixed scoring requires the current citation and executed multiplication with independent operands', () => {
  assert.ok(citationTarget(`事实[1]\n\n资料来源\n[手册](${origin}/${citation})`, origin, documentId));
  for (const url of [admin + '/' + citation, origin + '/' + citation.replace(documentId, 'a'.repeat(32)), origin + '/' + citation + '&extra=1']) {
    assert.equal(citationTarget(`事实[1]\n\n资料来源\n[手册](${url})`, origin, documentId), null);
  }
  for (const derived of [true, false]) {
    const { evidence } = manualCase(derived);
    const [a, b] = evidence.factors;
    const row = { ...evidence, finalAnswer: `${evidence.manual.fact}，合计 ${a * b}。`, calculationFeedback: [{ expression: `${b}×${a}`, result: a * b }],
      citation: { http: 200, anonymous: 401, span: evidence.manual.quote }, knowledgeTrace: [
        { stage: 'knowledge.retrieval', status: 'matched' }, { stage: 'knowledge.validation', phase: 'post_review', status: 'valid' },
      ] };
    const dispatched = [{ tool: knowledgeToolName, status: 'ok' }, { tool: calculateToolName, status: 'ok', body: null }];
    assert.ok(Object.values(mixedChecks(row, dispatched)).every(Boolean));
    assert.equal(mixedChecks(row, dispatched.slice(0, 1)).lookupAndCalculation, false);
    const missing = mixedChecks({ ...row, calculationFeedback: [] }, dispatched);
    assert.equal(missing.lookupAndCalculation, true);
    assert.equal(missing.calculationFeedback, null);
    const equivalent = mixedChecks({ ...row, finalAnswer: `${evidence.manual.fact}，合计 ${a * b}.00。`,
      calculationFeedback: [{ expression: `（${b}）＊${a}`, result: a * b }] }, dispatched);
    assert.equal(equivalent.calculationFeedback, true);
    assert.equal(equivalent.result, true);
    assert.equal(mixedChecks({ ...row, calculationFeedback: [{ expression: `${a}+${b}`, result: a * b }] }, dispatched)
      .calculationFeedback, false);
    assert.equal(mixedChecks({ ...row, finalAnswer: `${evidence.manual.fact}\n${a * b}.01` }, dispatched).result, false);
    assert.equal(mixedChecks({ ...row, citation: { ...row.citation, span: '旧版原文' } }, dispatched).exactCitation, false);
  }
});

test('mixed scoring checks a complete quantity and the displayed multiplication', () => {
  const row = { ...manualCase(false).evidence, factors: [46, 24], calculationFeedback: [{ expression: '46*24', result: 1104 }] };
  const cases = [
    ['合计 1104。', true], ['合计 1,104。', true], ['合计 １，１０４．００。', true], ['核对，`(24) × 46 = 1,104.00`', true],
    ['合计 = 1,104。', true], ['46*24=1104 块', true],
    ['合计 1104.00%', false], ['合计 1104 %', false], ['合计 .1104', false], ['合计 1104²', false],
    ['合计 1,10,4', false], ['合计 1104.01', false], ['合计 1104e2', false], ['合计 1104 ^ 2', false],
    ['合计 - 1104', false], ['合计 1104 / 2', false], ['合计 21104', false], ['合计 1104.00‰', false],
    ['合计 1,,1104', false], ['合计 1104,,100', false], ['合计 1104\u00a0٪', false],
    ['46+24=1104.00', false], ['合计 1104。\n`46+24=1,104`', false], ['46*23=1104', false],
    ['46*24=1103，合计 1104。', false], ['46+24=(1104)', false],
  ];
  const actual = cases.map(([answer]) => mixedChecks({ ...row, finalAnswer: `${row.manual.fact}[1]\n${answer}` }, []).result);
  assert.deepEqual(actual, cases.map(([, expected]) => expected));
});

test('redaction yields unknown receipt evidence without hiding an observed delivery failure', () => {
  const spec = manualCase(false);
  const row = { status: 'completed', savedOnce: true, audit: ['SUPPORTED'], firstProgressMs: 0, approvedBodyMs: 1,
    executions: [knowledgeToolName, calculateToolName].map(tool => ({ tool, status: 'ok', admission: 'dispatched', body: null })),
    failures: [], posts: [{ status: 'received' }], wireBlocks: [], planStages: [], modelAttempts: [] };
  const checks = () => ({ lookupAndCalculation: true, calculationFeedback: null, exactCitation: true });
  assert.equal(score(row, { ...spec, checks }), 'evidence_incomplete');
  assert.equal(score({ ...row, status: 'failed' }, { ...spec, checks }), 'goal_missed');
  assert.equal(score({ ...row, posts: [{ status: 'timeout' }] }, { ...spec, checks }), 'provider_technical_failure');
  assert.equal(score({ ...row, failures: ['trace'] }, { ...spec, checks }), 'harness_failure');
  assert.equal(score(row, { ...spec, checks: () => ({ ...checks(), calculationFeedback: false }) }), 'goal_missed');
});

test('novel count contracts expose field names and accept either valid dependency order', () => {
  const spec = novelCase(true, true);
  const { sample } = spec.evidence;
  const [left, right, total] = expectedEffects(sample);
  const [read] = spec.register({ dispatches: [] });
  assert.match(read.definition.description, /count/u);
  assert.ok(sample.values.every(value => !read.definition.description.includes(String(value))));
  const sum = { id: 'total', capability: total.capability, dependsOn: ['right', 'left'], arguments: {
    a: { source: 'result', ref: 'right', path: ['count'] }, b: { source: 'result', ref: 'left', path: ['count'] },
  } };
  const plan = { missing: [], steps: [sum, { id: 'right', capability: right.capability, dependsOn: [] },
    { id: 'left', capability: left.capability, dependsOn: [] }] };
  assert.equal(graphMatches(plan, [left, right, total], true), true);
  sum.arguments.a.path = ['data'];
  assert.equal(graphMatches(plan, [left, right, total], true), false);
  assert.equal(planOutcome({ planStages: [], dispatches: [{}] }, true), 'execution_without_plan');
  assert.equal(planOutcome({ planStages: ['rejected'], planRejections: ['bindings'] }, true), 'plan_rejected');
  assert.equal(planOutcome({ task: { graph: { plan } }, planStages: ['incomplete'], checks: { graph: false } }, true), 'plan_contract_mismatch');
});
