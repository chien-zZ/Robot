import assert from 'node:assert/strict';
import { checks, envelopes, material, modes, scenarios, tool, version } from './review-contract-v1.mjs';

// Lane B and integration call this with the real audit-tasks exports and a synthetic transport.
export async function assertReviewContract({ requiredChecks, reviewDraft, matchesReview }) {
  for (const row of modes) {
    const input = { ...material.paraphrase, ...tool, obligations: [tool.question] };
    const signal = new AbortController().signal;
    let calls = 0;
    const complete = async () => {
      calls++;
      return JSON.stringify({ version, findings: row.findings.filter(item => item.status !== 'skipped') });
    };
    const result = await reviewDraft(input, { complete, mode: row.mode, signal });
    assert.equal(calls, row.semanticCalls);
    assert.deepEqual(result.findings, row.findings);
    assert.equal(result.decision, row.mode === 'off' ? 'skipped' : 'pass');
    assert.equal(matchesReview(result, input), row.mode === 'enforce');
  }
  for (const { input, envelope, decision, reason } of scenarios) {
    const source = material[input];
    assert.deepEqual(requiredChecks(source), source.phase === 'pre_action' ? ['intent'] : checks.filter(check => check !== 'intent'));
    const signal = new AbortController().signal;
    const calls = [];
    const complete = async (content, instructions, purpose, extra) => {
      assert.equal(typeof instructions, 'string');
      assert.equal(JSON.parse(content).question, source.question);
      assert.equal(extra.signal, signal);
      calls.push(purpose);
      return JSON.stringify(envelopes[envelope]);
    };
    const result = await reviewDraft(source, { complete, mode: 'enforce', signal });
    assert.deepEqual(calls, [source.phase === 'pre_action' ? 'task_intent' : 'audit']);
    assert.equal(result.version, version);
    assert.equal(result.decision, decision, envelope);
    assert.equal(result.reason, reason);
    assert.deepEqual(result.findings.map(item => item.check), checks);
    assert.equal(matchesReview(result, source), decision === 'pass');
    if (decision !== 'pass') continue;
    for (const changed of [material.contradiction, material.stale, { ...source, principal: 'other' },
      { ...source, requestId: 'another-request' }, { ...source, attempt: 2 }, { ...source, round: 1 }]) {
      assert.equal(matchesReview(result, changed), false);
    }
    assert.equal(matchesReview(structuredClone(result), source), false);
  }
}
