import assert from 'node:assert/strict';
import test from 'node:test';
import { matchesReview } from '../audit-tasks.mjs';
import { createKnowledgeSession, KnowledgeRejected } from '../knowledge-answer.mjs';
import { auditReply, reviewReply } from '../reply-review.mjs';
import { toolFailure, toolSuccess } from '../tool-result.mjs';
import { webCalendar } from '../web-calendar.mjs';
import { envelopes, material } from './review-contract-v1.mjs';
import { passages } from './knowledge-handoff-fixture.mjs';

const { channel, workspace, principal, attempt, requestId, question, draft, evidence } = material.paraphrase;
const independentReview = { channel, workspace, principal, attempt, requestId, binding: { revision: 2 } };
const url = 'https://library.example.test/hours';
const excerpts = [{ url, excerpt: evidence[0].text }];
const signal = new AbortController().signal;
const options = { question, draft, independentReview, signal };
const verdict = (refs, envelope = envelopes.allow) => JSON.stringify({
  version: 1, findings: envelope.findings.map(item => item.check === 'grounding' ? { ...item, refs } : item),
});

test('ordinary review on both channels binds the original draft, private state and reviewer signal', async () => {
  for (const channel of ['web', 'wechat']) {
    const body = '周一请改期。';
    let bound;
    const calls = [];
    const checked = await auditReply(reviewReply, {
      question, draft: body, independentReview: { ...independentReview, channel, onResult(result, input) { bound = { result, input }; } },
      async complete(content, instructions, purpose, extra) {
        calls.push([JSON.parse(content).draft, purpose, extra.signal === signal]);
        assert.match(instructions, /含义一致的转述/u);
        return verdict([]);
      },
    }, signal);
    assert.deepEqual(checked, { text: body, rewritten: false });
    assert.deepEqual(calls, [[body, 'audit', true]]);
    assert.equal(matchesReview(bound.result, bound.input), true);
    assert.equal(matchesReview(bound.result, { ...bound.input, draft: body + '！' }), false);
    assert.equal(matchesReview(bound.result, { ...bound.input, binding: {} }), false);
  }
});

test('legacy ALLOW remains scoped to the old adapter and a v1 rejection never asks for another verdict', async () => {
  const old = { question, draft: '我来说明。', complete: async () => 'ALLOW' };
  assert.deepEqual(await reviewReply(old), { text: old.draft, rewritten: false });
  assert.deepEqual(await reviewReply({ ...old, independentReview }), { fallback: 'service' });
  const calls = [];
  const checked = await reviewReply({ ...old, independentReview, complete: async (_, __, purpose) => {
    calls.push(purpose);
    return verdict([], envelopes.reject);
  } });
  assert.deepEqual(checked, { fallback: 'facts' });
  assert.deepEqual(calls, ['audit']);
});

test('search keeps source identity private, binds excerpt versions, rebuilds links and rejects stale dates', async () => {
  let reviewed;
  const search = {
    ...options, excerpts,
    independentReview: { ...independentReview, onResult(result, input) { reviewed = { result, input }; } },
    complete: async content => {
      assert.doesNotMatch(content, /library\.example|synthetic-user|revision/u);
      assert.equal(JSON.parse(content).evidence[0].text, evidence[0].text);
      return verdict(['S1']);
    },
  };
  const approved = await reviewReply(search);
  assert.equal(approved.text, draft.replace('S1', '1') + '\n\n搜索来源\n[1] ' + url);
  const { result, input } = reviewed;
  assert.equal(matchesReview(result, input), true);
  assert.equal(input.evidence[0].identity, url);
  const changed = { ...input.evidence[0], identity: 'https://other.example.test' };
  assert.equal(matchesReview(result, { ...input, evidence: [changed] }), false);
  assert.ok((await reviewReply({ ...search, draft: material.badCitation.draft })).fallback);
  assert.ok((await reviewReply({ ...search, excerpts: [{ ...excerpts[0], url: 'javascript:alert(1)' }] })).fallback);
  const calendar = webCalendar('明天', Date.parse('2031-01-03T03:00:00Z'));
  const stale = { ...search, calendar, excerpts: [{ url, excerpt: '2030-01-04 没有开放。' }], complete: async () => verdict(['S1']) };
  assert.deepEqual(await reviewReply(stale), { fallback: 'date' });
});

test('a paraphrased, independently supported tool result cannot be attributed to a failed lookup', async () => {
  const tool = 'status';
  const success = toolSuccess(tool, { message: '暂停接待' });
  const failure = toolFailure(tool, 'NO_DATA', '暂无资料');
  const body = '周一无法到访。';
  const mixed = { ...options, excerpts, draft: body, mcpEvidence: [{ tool, result: success }, { tool, result: failure }] };
  assert.deepEqual(await reviewReply({ ...mixed, complete: async () => verdict(['R1']) }), { text: body, rewritten: false });
  assert.ok((await reviewReply({ ...mixed, complete: async () => verdict(['R2']) })).fallback);
  assert.ok((await reviewReply({ ...mixed, complete: async () => verdict([]) })).fallback);
  const numeric = { ...mixed, mcpEvidence: [{ tool, result: toolSuccess(tool, { count: 27 }) }], complete: async () => verdict(['R1']) };
  assert.equal((await reviewReply({ ...numeric, draft: '有27件。' })).text, '有27件。');
  for (const draft of ['有127件。', '有7件。', '调整比例为27%。']) assert.ok((await reviewReply({ ...numeric, draft })).fallback);
});

function knowledgeCase({ quote = evidence[0].text, proof = quote, body = draft, decision = envelopes.allow, revoke = false } = {}) {
  let visible = true;
  const calls = [];
  const data = passages([quote]);
  const session = createKnowledgeSession({
    ...options, settings: { knowledge: { evidence: async () => data, validateEvidence: async () => visible } },
    async complete(content, instructions, purpose, validate) {
      await validate(signal);
      const payload = JSON.parse(content);
      calls.push([purpose, Boolean(payload.checks)]);
      assert.equal(payload.draft, body);
      assert.ok(payload.checks);
      assert.doesNotMatch(content, /fingerprint|document_id|sourceText|revision|\.md/u);
      assert.equal(payload.evidence[0].excerpt, quote);
      visible = !revoke;
      return JSON.stringify({ review: decision, policy: 'PASS', evidence: 'SUPPORTED', sourceIds: ['S1'], issue: '', needsSearch: false, query: '',
        requirements: [{ fact: '开放安排', status: 'SUPPORTED', answer: body, proof: [{ id: 'S1', quote: proof }] }] });
    },
  });
  return { calls, answer: () => session.answer(body) };
}

test('knowledge accepts a supported paraphrase only with exact original proof, semantic approval and live access', async () => {
  const positive = knowledgeCase();
  assert.ok((await positive.answer()).startsWith(draft.replace('S1', '1')));
  assert.deepEqual(positive.calls, [['audit', true]]);
  for (const change of [{ proof: '不存在的引文' }, { body: material.contradiction.draft, decision: envelopes.reject }, { revoke: true }]) {
    const negative = knowledgeCase(change);
    await assert.rejects(negative.answer(), KnowledgeRejected);
    assert.equal(negative.calls.length, 1);
  }
});

test('numeric paraphrases retain the source sentence, sign, precision, units and citation scope', async () => {
  const quote = '每次可借12本书。';
  const body = '单次借阅上限为12本书。[S1]';
  const positive = knowledgeCase({ quote, body });
  assert.ok((await positive.answer()).startsWith(body.replace('S1', '1')));
  for (const value of ['2本书', '12.0本书', '12箱书', '-12本书', '12本书。还可免登记']) {
    const negative = knowledgeCase({ quote, body: body.replace('12本书', value) });
    await assert.rejects(negative.answer(), KnowledgeRejected);
    assert.equal(negative.calls.length, 1);
  }
  for (const change of [{ proof: '次可借12本书。' }, { proof: '每次可借1' }, { quote: '# 仅限会员\n' + quote, proof: quote }]) {
    await assert.rejects(knowledgeCase({ quote, body, ...change }).answer(), KnowledgeRejected);
  }
});
