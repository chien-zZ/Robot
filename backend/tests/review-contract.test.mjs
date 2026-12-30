import assert from 'node:assert/strict';
import test from 'node:test';
import { modelPurposeStage } from '../model-execution.mjs';
import { createCooldownStore, createModelSession, executeWithPool, normalizePool } from '../model-pool.mjs';
import { UpstreamFailoverError } from '../model-adapter.mjs';
import { checks, debugResult, envelopes, faults, http, material, modes, purposes, reasons, scenarios, tool, trace, version }
  from './review-contract-v1.mjs';

test('role matrix keeps dispatch purpose distinct from execution stage', () => {
  const all = Object.values(purposes).flat();
  assert.equal(new Set(all).size, all.length);
  for (const purpose of all) assert.ok(modelPurposeStage(purpose), purpose);
  assert.equal(modelPurposeStage('task_intent'), 'generation');
  assert.equal(modelPurposeStage('completion_check'), 'generation');
  assert.equal(modelPurposeStage('search_supplement'), 'search');
  assert.equal(modelPurposeStage('connection_test'), 'probe');
});

test('old settings, new editor, role probe and read-only metadata have unambiguous wire examples', () => {
  assert.deepEqual({ ...http.legacy, reviewPool: null }, http.inherited);
  assert.deepEqual(normalizePool(http.explicit), normalizePool(http.legacy));
  assert.equal(Object.hasOwn(http.keep, 'reviewPool'), false);
  assert.equal(http.inherit.reviewPool, null);
  assert.equal(http.probe.candidate.id, http.legacy.pool[0].id);
  assert.notEqual(http.probe.candidate.base, http.legacy.pool[0].base);
  assert.deepEqual({ ...http.probe.candidate, hasKey: http.success.hasKey }, http.explicit.reviewPool[0]);
  assert.equal(http.success.role, http.probe.role);
  assert.equal(http.success.revision, http.explicit.revision);
  assert.equal(http.invalid.body.field, 'reviewPool.apiKey');
  assert.doesNotMatch(JSON.stringify(http), /"(?:secret|apiKey)"\s*:/u);
  for (const item of http.embedding) assert.deepEqual(Object.keys(item).sort(), ['enabled', 'model']);
});

test('existing pool primitives support independent pins and cooling even with inherited candidate IDs', async () => {
  const [first] = normalizePool(http.inherited);
  const backup = { ...first, id: 'backup' };
  const session = createModelSession();
  const review = createModelSession();
  const cooldown = createCooldownStore();
  const reviewCooldown = createCooldownStore();
  const seen = [];
  await executeWithPool({ pool: [first], session, cooldown, runCandidate: item => item.id });
  await executeWithPool({
    pool: [first, backup], session: review, cooldown: reviewCooldown,
    runCandidate(item) {
      seen.push(item.id);
      if (item === first) throw new UpstreamFailoverError('synthetic', { status: 503, code: 'http_503', hasOutput: false });
      return item.id;
    },
  });
  assert.deepEqual(seen, faults.outage.review);
  assert.equal(review.candidate.id, 'backup');
  assert.equal(session.candidate, first);
  assert.equal(cooldown.until(first), 0);
  assert.ok(reviewCooldown.until(first) > 0);
});

test('frozen paraphrase pair varies only the draft and holds source identity constant', () => {
  const { paraphrase, contradiction, stale } = material;
  assert.deepEqual({ ...paraphrase, draft: contradiction.draft }, contradiction);
  assert.notEqual(paraphrase.draft, contradiction.draft);
  assert.notEqual(paraphrase.draft, paraphrase.evidence[0].text);
  assert.notEqual(stale.evidence[0].version, paraphrase.evidence[0].version);
  assert.throws(() => { paraphrase.evidence[0].text = ''; }, TypeError);
  for (const { input, envelope, decision, reason } of scenarios) {
    const { findings } = envelopes[envelope];
    assert.equal(envelopes[envelope].version, version);
    if (decision === 'error') {
      assert.ok(reasons.protocol.includes(reason));
      assert.notDeepEqual(findings, envelopes.allow.findings);
      continue;
    }
    const data = material[input];
    const ids = [...data.evidence, ...data.actions, ...data.receipts].map(item => item.id);
    const required = data.phase === 'pre_action' ? ['intent'] : checks.filter(check => check !== 'intent');
    assert.deepEqual(findings.map(item => item.check), required);
    for (const item of findings) {
      assert.ok(item.refs.every(id => ids.includes(id)));
      if (item.status === 'reject') {
        assert.ok(item.reason.trim());
        assert.ok(reasons[item.check].includes(reason));
      }
    }
    assert.equal(findings.some(item => item.status === 'reject'), decision === 'reject');
  }
});

test('mode cases share generation inputs, skip explicitly and expose only diagnostic metadata', () => {
  for (const row of modes) {
    assert.deepEqual(row.generation, tool);
    assert.deepEqual(row.findings.map(item => item.check), checks);
    assert.equal(row.semanticCalls, row.mode === 'off' ? 0 : 1);
    for (const item of row.findings.filter(item => item.status === 'skipped')) assert.ok(reasons.skipped.includes(item.reason));
  }
  assert.ok(debugResult.findings.every(item => item.status === 'skipped'));
  assert.equal(debugResult.decision, 'skipped');
  assert.ok(reasons.grounding.includes(trace.detail.reason));
  assert.doesNotMatch(JSON.stringify([trace, debugResult]), /"(?:refs|principal|draft|question|evidence|args|secret|apiKey)":/u);
});
