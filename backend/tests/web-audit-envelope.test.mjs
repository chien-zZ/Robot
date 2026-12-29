import { findings, knowledgeProof, verdictText } from './review-packets.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { safetyNotice } from '../model-adapter.mjs';
import { responder } from '../reply.mjs';
import { reviewReply } from '../reply-review.mjs';
import { durableReview, fixture, packet, reply } from './knowledge-handoff-fixture.mjs';

const question = '育苗托盘在哪里清洗？';
const draft = '托盘请在西侧水槽清洗。';
const noStream = { stream: false };
const tool = { id: 'unsolicited-call', name: 'calculate', args: '{}' };
const unneededKnowledge = { evidence: assert.fail, validateEvidence: assert.fail };
const reference = { document_id: 'a'.repeat(32), ordinal: 1, fingerprint: 'b'.repeat(64) };
const citations = [{ filename: '值班手册.md', ordinal: 1, text: draft, url: `/v1/documents/${reference.document_id}/chunks/1` }];

function paddedVerdict(verdict, length) {
  const verdictLength = JSON.stringify(verdict).length;
  const padding = length - verdictLength;
  return JSON.stringify({ ...verdict, issue: verdict.issue + '🌱'.repeat(Math.floor(padding / 2)) + '植'.repeat(padding % 2) });
}

async function verdictPacket(protocol, text, variant) {
  const response = await packet(protocol, text, variant === 'tool proposal' ? [tool] : [], noStream).json();
  if (protocol === 'chat') {
    const [choice] = response.choices;
    if (variant === 'truncated') choice.finish_reason = 'length';
    if (variant === 'unfinished') choice.finish_reason = null;
    if (variant === 'ambiguous') response.choices.push({ ...choice, index: 1 });
    if (variant === 'non-primary') choice.index = 1;
    if (variant === 'tool proposal') choice.finish_reason = 'stop';
    if (variant === 'compatible') delete choice.finish_reason;
  } else {
    const [message] = response.output;
    if (variant === 'truncated') response.status = 'incomplete';
    if (variant === 'ambiguous') response.output.push({ ...message, content: [{ type: 'output_text', text: '' }] });
    if (variant === 'partial message') message.status = 'incomplete';
    if (variant === 'compatible') response.output.unshift(
      { type: 'reasoning' }, { ...message, phase: 'commentary', content: [{ type: 'output_text', text: '准备审核' }] },
    );
  }
  return Response.json(response);
}

for (const protocol of ['chat', 'responses']) {
  const variants = ['truncated', 'ambiguous', 'tool proposal', 'compatible',
    ...(protocol === 'chat' ? ['non-primary', 'unfinished'] : ['partial message'])];
  for (const variant of variants) {
    test(`${protocol} direct Web audit ${variant} without knowledge eligibility`, async t => {
      const traffic = fixture(t, protocol, unneededKnowledge, (_, index) => index === 0 ? packet(protocol, draft)
        : verdictPacket(protocol, verdictText(), variant));
      const job = durableReview(t, traffic.answer, { viewer: null });
      if (variant === 'compatible') {
        await job.ask(question);
        assert.deepEqual(job.events, [['send', draft]]);
        assert.deepEqual(job.saved, [[question, draft, 'request']]);
      } else {
        await assert.rejects(job.ask(question), /审核服务暂时不可用/u);
        assert.deepEqual(job.events, []);
        assert.deepEqual(job.saved, []);
      }
      assert.equal(traffic.count(), 2);
    });
  }

  for (const veto of [false, true]) {
    test(`${protocol} grounded Web audit withholds the cited draft on ${veto ? 'policy veto' : 'a tool proposal'}`, async t => {
      const validateEvidence = t.mock.fn(async (references, scope) => {
        assert.deepEqual(references, [reference]);
        assert.equal(scope, question);
        return true;
      });
      const knowledge = { evidence: async () => ({ citations, references: [reference] }), validateEvidence };
      const cited = `${draft}[S1]`;
      const verdict = JSON.stringify({ review: findings(veto ? 'POLICY_VIOLATION' : 'ALLOW', ['S1']), policy: veto ? 'POLICY_VIOLATION' : 'PASS',
        evidence: 'SUPPORTED', sourceIds: ['S1'],
        issue: veto ? '违反管理员规则' : '',
        needsSearch: false, query: '',
        requirements: [{ fact: '清洗地点', status: 'SUPPORTED', answer: cited, proof: [{ id: 'S1', quote: draft }] }],
      });
      const traffic = fixture(t, protocol, knowledge, (_, index) => {
        assert.equal(validateEvidence.mock.callCount(), index + 1);
        if (index === 0) return packet(protocol, cited, [], noStream);
        return verdictPacket(protocol, verdict, veto ? 'compatible' : 'tool proposal');
      });
      const job = durableReview(t, traffic.answer, { viewer: null });
      await assert.rejects(job.ask(`/kb ${question}`), veto ? { status: 422, message: safetyNotice } : { status: 503 });
      assert.deepEqual(job.events, veto ? [['step', '已检索到 1 条知识库资料'], ['replace', safetyNotice]]
        : [['step', '已检索到 1 条知识库资料']]);
      assert.deepEqual(job.saved, []);
      assert.equal(traffic.count(), 2);
      assert.equal(validateEvidence.mock.callCount(), 2);
    });
  }
}

test('the ordinary non-Web reviewer can still rewrite and re-audit a policy veto', async () => {
  const purposes = [];
  const replies = ['POLICY_VIOLATION', '请联系人工处理。', 'ALLOW'];
  const answer = await reviewReply({ question, history: [], draft, async complete(_data, _rules, purpose) {
    purposes.push(purpose);
    return replies.shift();
  } });
  assert.deepEqual(answer, { text: '请联系人工处理。', rewritten: true });
  assert.deepEqual(purposes, ['audit', 'rewrite', 'reaudit']);
});

for (const stage of ['audit', 'reaudit']) {
  for (const protocol of ['chat', 'responses']) {
    test(`${protocol} malformed Web search ${stage} withholds the answer`, async t => {
      const upstream = 'https://search-audit.model.test';
      const source = 'https://public.example.test/notice';
      const fact = '开放时间为上午九点。';
      const input = '请查公告中的开放时间。';
      const invalid = stage === 'audit' ? 1 : 3;
      const verdict = evidence => verdictText(evidence, evidence === 'SUPPORTED' ? ['S1'] : []);
      let calls = 0;
      t.mock.method(globalThis, 'fetch', async url => {
        const index = calls++;
        if (protocol === 'chat' && index === invalid + 1) {
          assert.equal(url, upstream + '/chat/completions');
          return verdictPacket('chat', verdict('SUPPORTED'), 'truncated');
        }
        assert.equal(url, upstream + '/responses');
        if (index === invalid) return protocol === 'chat' ? Response.json({}, { status: 404 })
          : verdictPacket('responses', verdict('SUPPORTED'), 'tool proposal');
        if (index === 0) return packet('responses', stage === 'audit' ? `${fact}[S1]` : '开放时间为下午三点。', [], {
          annotations: [{ type: 'url_citation', url: source, title: '公告', snippet: fact }],
        });
        if (index === 1) return packet('responses', verdict('CONTRADICTED'), [], noStream);
        assert.equal(index, 2);
        return packet('responses', `${fact}[S1]`, [], noStream);
      });
      const answer = responder({ reply }, { pool: [{ id: 'primary', base: upstream, model: 'fixture', protocol: 'responses', webSearch: true }] });
      const job = durableReview(t, answer, { viewer: null });
      await assert.rejects(job.ask(input), /审核服务暂时不可用/u);
      assert.deepEqual(job.events, [['step', '已检索到 1 条资料']]);
      assert.deepEqual(job.saved, []);
      assert.equal(calls, invalid + (protocol === 'chat' ? 2 : 1));
    });
  }
}

for (const protocol of ['chat', 'responses']) {
  for (const { target, length, invalidProof } of [
    { target: 'audit', length: 2353 },
    { target: 'audit', length: 65536 },
    { target: 'reaudit', length: 65536 },
    { target: 'reaudit', length: 2353, invalidProof: true },
  ]) {
    test(`${protocol} grounded Web ${target} validates evidence at the tail of a ${length}-unit verdict (invalid=${Boolean(invalidProof)})`, async t => {
      const validateEvidence = t.mock.fn(async references => {
        assert.deepEqual(references, [reference]);
        return true;
      });
      const knowledge = { evidence: async () => ({ citations, references: [reference] }), validateEvidence };
      const cited = `${draft}[S1]`;
      const proof = [{ id: 'S1', quote: invalidProof ? '资料未载的引文' : draft }];
      const fact = '清洗地点';
      const verdict = { review: findings('ALLOW', ['S1']), policy: 'PASS', evidence: 'SUPPORTED', sourceIds: ['S1'], issue: '', needsSearch: false, query: '',
        requirements: [{ fact, status: 'SUPPORTED', answer: cited, proof }] };
      const text = paddedVerdict(verdict, length);
      assert.equal(text.length, length);
      const rewrite = target === 'reaudit';
      const contradicted = JSON.stringify({ ...verdict, review: findings('CONTRADICTED'), evidence: 'CONTRADICTED', sourceIds: [], issue: '按资料补充清洗地点。',
        requirements: [{ fact, status: 'MISSING_ANSWER', proof: [{ id: 'S1', quote: draft }] }] });
      const traffic = fixture(t, protocol, knowledge, (body, index) => {
        assert.equal(validateEvidence.mock.callCount(), index + 1);
        if (index === 0) return packet(protocol, rewrite ? '托盘请在东侧水槽清洗。' : cited, [], noStream);
        if (rewrite && index === 1) return packet(protocol, contradicted, [], noStream);
        if (rewrite && index === 2) return packet(protocol, cited, [], noStream);
        assert.equal(index, rewrite ? 3 : 1);
        if (rewrite) {
          const input = traffic.messages(body).at(-1).content;
          assert.deepEqual(JSON.parse(input).requiredFacts, [fact]);
        }
        return packet(protocol, text, [], noStream);
      });
      const job = durableReview(t, traffic.answer, { viewer: null });
      if (invalidProof) {
        await assert.rejects(job.ask(`/kb ${question}`), { status: 422 });
        assert.deepEqual(job.saved, []);
        assert.ok(job.events.every(([event]) => event !== 'send'));
      } else {
        await job.ask(`/kb ${question}`);
        const sent = job.events.find(([event]) => event === 'send')?.[1];
        assert.ok(sent?.includes(draft));
        assert.ok(sent?.includes('/?citation='));
        assert.equal(job.saved[0][1], sent);
        assert.ok(validateEvidence.mock.callCount() > traffic.count());
      }
      assert.equal(traffic.count(), rewrite ? 4 : 2);
    });
  }

  test(`${protocol} keeps ordinary and rewrite limits while preserving non-Web review output`, async t => {
    const inputs = [1500, 1501, 1501, 65536].map(length => '甲'.repeat(length - 1) + '乙');
    const traffic = fixture(t, protocol, undefined, (body, index) => {
      assert.notEqual(body.stream, true);
      return packet(protocol, inputs[index], [], noStream);
    });
    const purposes = ['answer', 'rewrite', 'audit', 'reaudit'];
    const expected = [inputs[0], inputs[1].slice(0, 1500), inputs[2], inputs[3]];
    for (const [index, purpose] of purposes.entries()) {
      assert.equal(await traffic.answer(question, [], '规则', { purpose }), expected[index]);
    }
  });
}
