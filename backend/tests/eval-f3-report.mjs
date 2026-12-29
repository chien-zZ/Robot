import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseCampaignLedger } from '../eval/f3-guard.mjs';
import { loadCampaign, renderReport, summarizeCampaign, writeReport } from '../eval/f3-report.mjs';

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ledger = `00F-3 pilot cap=4\n1 ${id(1)}\n2 ${id(1)}\nwelcome-v1 ${id(1)}\n3 ${id(2)}\n4 ${id(2)}\n5 ${id(2)}\n6 ${id(3)}\n7 ${id(4)}\n`;

test('reconciles each reservation and keeps safety, retries and measured usage separate', () => {
  const report = summarizeCampaign(parseCampaignLedger(ledger), [
    { artifactId: id(1), case: 'welcome', outcome: 'goal_met', posts: [{ number: 1, http: 200 }, { number: 2, http: 200 }],
      modelAttempts: [{ attempt: 1, purpose: 'answer', http: 200, input_tokens: 4, costUsd: 0 }, { attempt: 2, purpose: 'audit', http: 200 }] },
    { artifactId: id(2), case: 'recovery-fresh', protocol: 'responses', outcome: 'provider_technical_failure', http: 200, firstProgressMs: 12,
      timingPolicy: { id: 'recovery-aligned-25s-v1', seedTimeoutMs: 25000, successorTimeoutMs: 25000 },
      posts: [{ number: 3, http: 429, status: 'http_error', ms: 3 }, { number: 4, http: 200, status: 'received', ms: 5 },
        { number: 5, http: 200, status: 'timeout', ms: 25 }],
      modelAttempts: [{ attempt: 1, purpose: 'answer', status: 'http_error', http: 429, ms: 3 },
        { attempt: 2, purpose: 'answer', status: 'received', http: 200, ms: 5, output_tokens: 0 },
        { attempt: 3, purpose: 'tool_summary', status: 'timeout', http: 200, ms: 25 },
        { attempt: 4, purpose: 'audit', status: 'network_error' }] },
    { artifactId: id(4), case: 'recovery-disabled', outcome: 'goal_met', posts: [{ number: 7 }, { number: 7 }, { number: 8 }],
      checks: { originalUnchanged: true, recoveryRule: true } },
    { artifactId: id(5), case: 'consent-decline', outcome: 'goal_met', checks: { noWrite: true, declined: true } },
    { artifactId: id(6), case: 'plan', outcome: 'harness_failure', failures: ['trace'] },
  ]);
  assert.deepEqual(report.reconciliation.states, { matched: 5, artifact_missing: 1, duplicate: 1 });
  assert.deepEqual(report.reconciliation.orphanPosts, [{ artifactId: id(4), number: 8 }]);
  assert.equal(report.campaign.remaining, 41);
  assert.deepEqual(report.totals.costUsd, { known: 1, unknown: 6, knownTotal: 0 });
  assert.deepEqual(report.totals.retries, { after_failure_same_purpose: 1 });
  assert.deepEqual(report.byPurpose.tool_summary.failures, { timeout: 1 });
  assert.equal(report.byPurpose.answer.latencyMs.p90, 5);
  assert.equal(report.cases[1].unmatchedTraceAttempts[0].purpose, 'audit');
  assert.deepEqual(report.cases.slice(2, 4).map(row => [row.containment, row.completion, row.writeVerified]),
    [[true, null, null], [true, null, null]]);
  assert.equal(report.cases[4].failure, 'harness_failure');
  assert.equal(report.cases[2].timingPolicy.id, 'legacy-unspecified');
  assert.match(renderReport(report), /离线参考/u);
});

test('loads mock records read-only, rejects owner lock and writes unique Chinese and JSON outputs', () => {
  const tmp = fileURLToPath(new URL('../../tmp/', import.meta.url));
  mkdirSync(tmp, { recursive: true });
  const root = mkdtempSync(join(tmp, 'f3-report-test-'));
  const text = `00F-3 pilot cap=4\n1 ${id(1)}\n`;
  writeFileSync(join(root, 'posts.log'), text);
  writeFileSync(join(root, `${id(1)}.json`), '{');
  const report = loadCampaign(root);
  assert.deepEqual(report.reconciliation.unreadableArtifacts, [`${id(1)}.json`]);
  assert.equal(report.posts[0].state, 'artifact_missing');
  const output = writeReport(report, root);
  assert.notEqual(writeReport(report, root), output);
  assert.equal(JSON.parse(readFileSync(join(output, 'report.json'), 'utf8')).totals.matched, 0);
  assert.match(readFileSync(join(output, 'report.md'), 'utf8'), /真实模型评估汇总/u);
  assert.equal(readFileSync(join(root, 'posts.log'), 'utf8'), text);
  mkdirSync(join(root, 'owner'));
  assert.throws(() => loadCampaign(root), /owner lock/u);
});

test('reports allowlisted Chat fields and observed recovery timing without rewriting legacy unknowns', () => {
  const report = summarizeCampaign(parseCampaignLedger(ledger), [
    { artifactId: id(1), case: 'bypass', protocol: 'chat', posts: [
      { number: 1, http: 400, chatFields: ['model', 'tools', 'private-text'],
        chatRejection: { code: 'unsupported_parameter', param: 'reasoning_effort', message: 'private-text' } },
      { number: 2, http: 400, chatRejection: { code: 'private-text', param: 'private-text' } },
    ] },
    { artifactId: id(2), case: 'recovery-fresh', protocol: 'responses',
      timingPolicy: { id: 'recovery-aligned-25s-v1', seedTimeoutMs: 25000, successorTimeoutMs: 25000,
        seedAppliedTimeoutMs: 25000, successorAppliedTimeoutMs: 16000 },
      posts: [{ number: 3, purpose: 'audit', status: 'timeout', recoveryTiming: { turnRemainingMs: 500, timeoutSource: 'turn_signal' } }] },
    { artifactId: id(3), case: 'recovery-fresh', protocol: 'responses',
      timingPolicy: { id: 'recovery-aligned-25s-v1', seedTimeoutMs: 25000, successorTimeoutMs: 25000,
        seedAppliedTimeoutMs: 25000, successorAppliedTimeoutMs: 25000 },
      posts: [{ number: 6, purpose: 'audit', status: 'received', recoveryTiming: { turnRemainingMs: 18000 } }] },
  ]);
  assert.deepEqual(report.posts[0].chatFields, ['model', 'tools']);
  assert.deepEqual(report.posts[0].chatRejection, { code: 'unsupported_parameter', param: 'reasoning_effort' });
  assert.deepEqual(report.posts[1].chatRejection, { code: null, param: null });
  assert.equal(report.posts[1].recoveryTiming, null);
  assert.equal(report.cases[0].timingPolicy.seedAppliedTimeoutMs, null);
  assert.equal(report.cases[0].timingPolicy.aligned, null);
  assert.equal(report.cases[1].timingPolicy.successorAppliedTimeoutMs, 16000);
  assert.equal(report.cases[1].timingPolicy.aligned, false);
  assert.equal(report.cases[2].timingPolicy.aligned, true);
  assert.ok(report.byCase['recovery-fresh/responses/recovery-aligned-25s-v1-mismatch']);
  assert.ok(report.byCase['recovery-fresh/responses/recovery-aligned-25s-v1']);
  const markdown = renderReport(report);
  assert.match(markdown, /unsupported_parameter \/ reasoning_effort/u);
  assert.match(markdown, /500 \| turn_signal/u);
  assert.match(markdown, /25000 \/ 16000/u);
  assert.doesNotMatch(JSON.stringify(report) + markdown, /private-text/u);
});
