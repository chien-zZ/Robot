import { knowledgeProof, findings } from './review-packets.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { knowledgeToolName } from '../assistant-tools.mjs';
import { answerFromKnowledge, KnowledgeRejected } from '../knowledge-answer.mjs';
import { durableReview, fixture, packet, pairedKnowledgeEvidence, passages } from './knowledge-handoff-fixture.mjs';

const question = '查展品细则的发布信息、样品存放位置与装箱数量。';
const lookup = { id: 'exhibit-rules', name: knowledgeToolName, args: '{}' };
const facts = [
  ['标题及发布机关', '《展品保管细则》由纸鹤档案室发布', ['S1'], '。'],
  ['文号', '文号为纸档〔2031〕17号', ['S1'], '；'],
  ['发布日期', '发布日期为2031年5月17日', ['S1'], '.'],
  ['存放位置', '样品须存放在北柜', ['S1', 'S2'], ','],
  ['装箱数量', '每箱存放 120 件样品', ['S1'], '，'],
  ['领用方式', '领用前须登记', ['S1'], '!'],
];
const texts = [facts.map(([, body]) => `${body}。`).join('\n'), '样品须存放在北柜。'];

function composition({ uncited = 0, includePunctuation = false, omitFact, amend, tail }) {
  const lines = [], requirements = [];
  const used = new Set();
  for (const [index, [fact, body, ids, punctuation]] of facts.entries()) {
    if (fact === omitFact) continue;
    const markers = index < uncited ? [] : ids;
    markers.forEach(id => used.add(id));
    const span = body + markers.map(id => `[${id}]`).join('');
    const line = span + punctuation;
    const row = { fact, status: 'SUPPORTED', answer: includePunctuation ? line : span,
      proof: ids.map(id => ({ id, quote: `${body}。` })) };
    lines.push(amend?.(row, line, index) ?? line);
    requirements.push(row);
  }
  return { draft: [...lines, ...(tail ? [tail] : [])].join('\n'), verdict: { policy: 'PASS', evidence: 'SUPPORTED', issue: '',
    needsSearch: false, query: '', sourceIds: [...used], requirements } };
}

const cases = {
  'punctuation outside reviewer spans': { pass: true },
  'punctuation inside reviewer spans': { pass: true, first: { includePunctuation: true } },
  'mixed omissions in introductory metadata': { first: { uncited: 3 }, repair: true, pass: true, contradict: true },
  'fully uncited draft with verified proof and punctuation in numeric spans': {
    first: { uncited: facts.length, includePunctuation: true }, repair: true, pass: true,
  },
  'omission and uncovered wording share one repair': { first: { uncited: 3, tail: '所有展品均可外借。' }, repair: true, pass: true },
  'omission cannot repair uncovered numbers': { first: { uncited: 3, tail: '最多可外借 10 件。' } },
  'correction leaves uncovered wording': {
    first: { uncited: 3, tail: '所有展品均可外借。' }, repair: true, last: { tail: '所有展品均可外借。' },
  },
  'another omission in the correction': { first: { uncited: 3 }, repair: true, last: { uncited: 1 } },
  'fully uncited correction': { first: { uncited: facts.length }, repair: true, last: { uncited: facts.length } },
  'correction that drops a required fact': { first: { uncited: 3 }, repair: true, last: { omitFact: '发布日期' } },
  'invented proof in the final review': { first: { uncited: 3 }, repair: true, last: { amend(row, _line, index) {
    if (index === 0) row.proof[0].id = 'S9';
  } } },
  'source IDs that disagree with final citations': { first: { uncited: 3 }, repair: true, lastIds: ['S1'] },
  'evidence revoked before reaudit': { first: { uncited: 3 }, repair: true, revoke: true },
  'inexact proof after an earlier omission': { first: { uncited: 3, amend(row, _line, index) {
    if (index === 4) row.proof[0].quote = '每箱存放 130 件样品。';
  } } },
  'clipped numeric proof in an uncited row': { first: { uncited: 3, amend(row, _line, index) {
    if (index === 1) row.proof[0].quote = '文号为纸档〔2031〕1';
  } } },
  'changed number in an uncited row': { first: { uncited: 3, amend(row, line, index) {
    if (index !== 1) return;
    row.answer = row.answer.replace('17号', '18号');
    return line.replace('17号', '18号');
  } } },
  'claim after citation punctuation': { first: { amend(row, line, index) {
    if (index !== 0) return;
    row.answer = `${line}所有展品均可外借。`;
    return row.answer;
  } } },
};

for (const protocol of ['chat', 'responses']) {
  for (const [name, spec] of Object.entries(cases)) {
    test(`${protocol} knowledge citations: ${name}`, async t => {
      const original = composition(spec.first ?? {});
      const revised = composition(spec.last ?? {});
      if (spec.lastIds) revised.verdict.sourceIds = spec.lastIds;
      if (spec.contradict) Object.assign(original.verdict, { evidence: 'CONTRADICTED', issue: '导语缺少引用。' });
      const evidence = t.mock.fn(async () => passages(texts));
      let visible = true;
      const seen = [];
      const traffic = fixture(t, protocol, { evidence, validateEvidence: async () => visible }, (body, index) => {
        const items = body.messages ?? body.input;
        if (index === 0) {
          seen.push('answer');
          return packet(protocol, '', [lookup]);
        }
        if (index === 1) {
          seen.push('knowledge_answer');
          pairedKnowledgeEvidence(items, protocol, lookup.id);
          return packet(protocol, original.draft, [], { stream: false });
        }
        assert.deepEqual(body.tools ?? [], []);
        const material = JSON.parse(items.at(-1).content);
        if (index === 3) {
          seen.push('rewrite');
          assert.equal(material.draft, original.draft);
          assert.deepEqual(material.requiredFacts, facts.map(([fact]) => fact));
          assert.deepEqual(material.uncitedFacts, facts.slice(0, spec.first.uncited).map(([fact]) => fact));
          assert.deepEqual(material.evidence.map(({ excerpt }) => excerpt), texts);
          if (spec.first.tail) assert.match(material.issue, /未在审核条目中核对/u);
          if (spec.revoke) visible = false;
          return packet(protocol, revised.draft, [], { stream: false });
        }
        assert.ok(index === 2 || index === 4);
        const candidate = index === 2 ? original : revised;
        seen.push(index === 2 ? 'audit' : 'reaudit');
        assert.equal(material.draft, candidate.draft);
        assert.deepEqual(material.requiredFacts, index === 2 ? [] : facts.map(([fact]) => fact));
        return packet(protocol, JSON.stringify({ ...knowledgeProof(candidate.verdict),
          ...(index === 2 && spec.first?.uncited && { review: findings('CONTRADICTED', candidate.verdict.sourceIds) }) }), [], { stream: false });
      });
      const job = durableReview(t, traffic.answer, { policy: { generationRequests: 4 } });
      if (spec.pass) {
        await job.ask(question);
        const draft = spec.repair ? revised.draft : original.draft;
        const rendered = draft.replace(/\[S(\d+)\]/gu, '[$1]');
        assert.equal(job.saved.length, 1);
        const [[savedQuestion, answer]] = job.saved;
        assert.equal(savedQuestion, question);
        assert.equal(answer.split('\n\n资料来源\n')[0], rendered);
        assert.match(answer, /\[1\] \[.*\]\(https:\/\/chat\.example\.test\/\?citation=1{32}:1&start=0&end=\d+\)/u);
        assert.deepEqual(job.events.filter(([event]) => ['delta', 'send'].includes(event)), [['send', answer]]);
      } else {
        await assert.rejects(job.ask(question), { status: 422, message: /知识库中未找到依据/u });
        assert.deepEqual(job.saved, []);
        assert.deepEqual(job.events.filter(([event]) => ['delta', 'send'].includes(event)), []);
      }
      assert.deepEqual(seen, ['answer', 'knowledge_answer', 'audit', ...(spec.repair ? ['rewrite'] : []),
        ...(spec.repair && !spec.revoke ? ['reaudit'] : [])]);
      assert.equal(evidence.mock.callCount(), 1);
      assert.equal(job.modelTurn.budget.snapshot().model_calls, seen.length);
    });
  }
}

const numericLine = '温控调整值为 -1,234 单位';
const quotedLine = numericLine + '。';
const citedLine = numericLine + '[S1]，';
const firstPass = ['knowledge_answer', 'audit'];
const fullRepair = [...firstPass, 'rewrite', 'reaudit'];

const nonWebCases = [
  { name: 'renders prior Markdown formatting', span: '温控调整值为 **-1,234 单位**。[S1]', pass: true },
  { name: 'accepts checked punctuation', span: citedLine, pass: true },
  { name: 'rejects a changed sign', span: citedLine.replace('-1', '+1') },
  { name: 'rejects a clipped quote', span: citedLine, quote: '温控调整值为 -1,23' },
  { name: 'rejects additional verdict source IDs', span: citedLine, sourceIds: ['S1', 'S2'] },
  { name: 'repairs a signed and grouped quantity ending in a comma', span: numericLine + ',', revised: citedLine, pass: true },
  { name: 'withholds unchecked text after punctuation', span: citedLine, revised: citedLine, tail: '适用于全部设备。' },
  { name: 'fully checks a repaired draft with the marker at the end', span: numericLine + ',', revised: quotedLine + '[S1]',
    revisedTail: '适用于全部设备。' },
];

for (const { name, span, tail = '', revised, revisedTail = tail, quote = quotedLine, sourceIds, pass } of nonWebCases) {
  test(`non-Web knowledge ${name}`, async () => {
    const purposes = [];
    const draft = (answer, extra) => extra ? `${answer}\n${extra}` : answer;
    const result = answerFromKnowledge({
      question: '温控调整值是多少？', signal: new AbortController().signal,
      settings: { knowledge: { evidence: async () => passages([quotedLine, '温控器由档案室保管。']), validateEvidence: async () => true } },
      async complete(content, _instructions, purpose, validate) {
        purposes.push(purpose);
        await validate();
        if (purpose === 'knowledge_answer') return draft(span, tail);
        if (purpose === 'rewrite') return draft(revised, revisedTail);
        const answer = purpose === 'audit' ? span : revised;
        assert.equal(JSON.parse(content).draft, draft(answer, purpose === 'audit' ? tail : revisedTail));
        return JSON.stringify({ policy: 'PASS', evidence: 'SUPPORTED', issue: '', needsSearch: false, query: '',
          sourceIds: sourceIds ?? (answer.includes('[S1]') ? ['S1'] : []),
          requirements: [{ fact: '温控调整值', status: 'SUPPORTED', answer, proof: [{ id: 'S1', quote }] }] });
      },
    });
    if (pass) assert.equal((await result).split('\n\n资料来源\n')[0], (revised ?? span).replace('[S1]', '[1]'));
    else await assert.rejects(result, KnowledgeRejected);
    assert.deepEqual(purposes, revised ? fullRepair : firstPass);
  });
}
