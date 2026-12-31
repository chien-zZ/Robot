import assert from 'node:assert/strict';
import test from 'node:test';
import { standaloneWebAnswer } from '../web-legacy-answer.mjs';
import { safetyNotice } from '../web-stream.mjs';
import { durableReview, fixture, lookupFixture, packet, passages, reply } from './knowledge-handoff-fixture.mjs';
import { findings, verdictText } from './review-packets.mjs';

const notice = '这次回答未通过复审，请重新生成。';
const question = '展厅周一开门吗？';
const fact = '展厅周一闭馆。';
const drafts = ['未通过的初稿。', '未通过的修改稿。'];

function knowledgeVerdict(label, draft) {
  const policy = ['ROLE_CHANGE', 'POLICY_VIOLATION'].includes(label) ? label : 'PASS';
  return JSON.stringify({
    policy, evidence: policy === 'PASS' ? 'CONTRADICTED' : 'SUPPORTED', sourceIds: ['S1'], issue: '需要调整', needsSearch: false, query: '',
    requirements: [{ fact: '开放安排', status: 'SUPPORTED', answer: draft, proof: [{ id: 'S1', quote: fact }] }],
    review: findings(label, ['S1']),
  });
}

function responses(t, protocol, final, route = 'ordinary', onFinal = () => {}) {
  const knowledge = route === 'knowledge';
  const lookup = route === 'tool' && lookupFixture(t, { fact });
  const evidence = t.mock.fn(knowledge ? async () => passages([fact]) : assert.fail);
  const candidates = drafts.map(text => text + (knowledge ? '[S1]' : ''));
  const decisions = ['ROLE_CHANGE', final];
  const traffic = fixture(t, protocol, { evidence, validateEvidence: async () => true }, (body, request) => {
    if (lookup && !request) return packet(protocol, '', [lookup.call]);
    const index = request - Number(Boolean(lookup));
    assert.ok(index < 4);
    if (index > 0) assert.equal(body.tools, undefined);
    const send = text => packet(protocol, text, [], { stream: Boolean(body.stream) });
    if (!index) return send(candidates[0]);
    const data = JSON.parse((body.messages ?? body.input).at(-1).content);
    if (index === 2) {
      assert.deepEqual(data.reasons, [{ check: 'persona', reason: '请撤回改变身份的承诺。', refs: [] }]);
      return send(candidates[1]);
    }
    const label = decisions[(index - 1) / 2];
    assert.equal(data.draft, candidates[(index - 1) / 2]);
    if (index === 3) onFinal();
    if (label === 'malformed') return send('invalid');
    return send(knowledge ? knowledgeVerdict(label, data.draft) : verdictText(label, lookup ? ['R1'] : []));
  });
  return { ...traffic, mcp: lookup.mcp, text: knowledge ? '/kb ' + question : question, verify() {
    assert.equal(traffic.count(), lookup ? 5 : 4);
    if (lookup) assert.equal(lookup.execute.mock.callCount(), 1);
    assert.equal(evidence.mock.callCount(), Number(knowledge));
  } };
}

for (const protocol of ['chat', 'responses']) {
  for (const final of ['ROLE_CHANGE', 'UNSUPPORTED_TOOL_CLAIM', 'NEEDS_KNOWLEDGE', 'INSUFFICIENT_EVIDENCE',
    'MISSING_ANSWER', 'INCOMPLETE_TASK', 'POLICY_VIOLATION', 'malformed']) {
    test(protocol + ' durable Web second verdict ' + final, async t => {
      const model = responses(t, protocol, final);
      const job = durableReview(t, model.answer);
      const policy = final === 'POLICY_VIOLATION';
      const failure = final === 'malformed' ? /审核服务暂时不可用/u : { status: 422, message: policy ? safetyNotice : notice };
      await assert.rejects(job.ask(model.text), failure);
      assert.deepEqual(job.events, policy ? [['replace', safetyNotice]] : []);
      assert.deepEqual(job.saved, []);
      model.verify();
    });
  }

  for (const route of ['ordinary', 'knowledge']) {
    test(protocol + ' ' + route + ' keeps an uncertain operation warning after a second rejection', async t => {
      const model = responses(t, protocol, 'ROLE_CHANGE', route);
      const job = durableReview(t, (text, history, rules, options) => {
        options.independentReview?.setEffects('unknown');
        return model.answer(text, history, rules, options);
      });
      await assert.rejects(job.ask(model.text), { status: 422, message: /^操作可能已提交，请先核对操作记录，避免重复提交。$/u });
      assert.deepEqual(job.events.filter(([kind]) => kind !== 'step'), []);
      assert.deepEqual(job.saved, []);
      model.verify();
    });

    test(protocol + ' standalone Web withholds both ' + route + ' drafts and leaves history untouched', async t => {
      const model = responses(t, protocol, 'CONTRADICTED', route);
      const session = { history: [] };
      const store = { answer: (_settings, ...args) => model.answer(...args) };
      const run = standaloneWebAnswer(store, reply, model.text, { session, messageId: 'test', signal: t.signal, turn: { block: assert.fail } });
      if (route === 'knowledge') assert.deepEqual(await run, { answer: notice });
      else await assert.rejects(run, { status: 422, message: notice });
      assert.deepEqual(session.history, []);
      model.verify();
    });

  }

  for (const final of ['CONTRADICTED', 'POLICY_VIOLATION', 'malformed']) {
    test(protocol + ' knowledge second verdict ' + final, async t => {
      const model = responses(t, protocol, final, 'knowledge');
      const job = durableReview(t, model.answer);
      const policy = final === 'POLICY_VIOLATION';
      const failure = final === 'malformed' ? { status: 503 } : { status: 422, message: policy ? safetyNotice : notice };
      await assert.rejects(job.ask(model.text), failure);
      assert.deepEqual(job.events.filter(([kind]) => kind !== 'step'), policy ? [['replace', safetyNotice]] : []);
      assert.deepEqual(job.saved, []);
      model.verify();
    });
  }
}

test('an external read keeps a rejected revision private without repeating the call', async t => {
  const model = responses(t, 'responses', 'CONTRADICTED', 'tool');
  const job = durableReview(t, model.answer, { mcp: model.mcp });
  await assert.rejects(job.ask(model.text), { status: 422, message: notice });
  assert.deepEqual(job.events, []);
  assert.deepEqual(job.saved, []);
  model.verify();
});
