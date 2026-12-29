import { knowledgeProof, findings } from './review-packets.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { runCalculation } from '../calculator.mjs';
import { createKnowledgeSession, KnowledgeRejected } from '../knowledge-answer.mjs';
import { checkFactQuantities, checkOperandBindings, numericRewrite } from '../knowledge-calculation.mjs';
import { durableReview, fixture, packet, passages } from './knowledge-handoff-fixture.mjs';

const question = '北区温室育苗架和南区温室周转箱各自的容量上限是多少？';
const sentences = ['北区温室的育苗架每层上限为28盆。', '南区温室周转箱每箱上限为16盆。'];
const names = ['北区育苗架容量', '南区周转箱容量'];
const ids = ['S1', 'S2'];
const lines = sentences.map((text, i) => text + '[' + ids[i] + ']');
const target = lines.join('\n');
const headers = ['# 育苗架说明\n', '## 周转箱说明\n'];

function sample(headed = false) {
  const text = sentences.map((line, i) => (headed ? headers[i] : '') + line);
  const answers = headed
    ? [lines[0].replace('温室的育苗架', '温室育苗架的'), lines[1].replace('温室', '温室的')]
    : [lines[0].replace('的', '') + '；', lines[1].replace('16', ' 16 ')];
  const audit = (spans, quotes) => ({
    policy: 'PASS', evidence: 'SUPPORTED', issue: '', query: '', needsSearch: false, sourceIds: [...ids],
    requirements: names.map((fact, i) => ({ fact, status: 'SUPPORTED', answer: spans[i], proof: [{ id: ids[i], quote: quotes[i] }] })),
  });
  return { text, answers, first: audit(answers, text), final: audit(lines, sentences), rewrite: target };
}

function changeClaim(data, from, to) {
  data.answers[1] = data.answers[1].replace(from, to);
  data.first.requirements[1].answer = data.answers[1];
}

const cases = [
  ['omitted possessive, in-span punctuation and spaced number', true],
  ['punctuation outside span', true, d => { d.first.requirements[0].answer = d.answers[0].slice(0, -1); }],
  ['move and insert possessives with full Markdown proof', true, undefined, true],
  ['wrong later subject', false, d => changeClaim(d, '南区', '东区')],
  ['changed unit', false, d => changeClaim(d, '盆', '箱')],
  ['changed scope', false, d => changeClaim(d, '每箱', '每层')],
  ['changed qualifier', false, d => changeClaim(d, '上限', '下限')],
  ['altered value', false, d => changeClaim(d, '16', '17')],
  ['altered sign', false, d => changeClaim(d, '16', '-16')],
  ['added text within claim', false, d => changeClaim(d, '盆', '盆且可叠放')],
  ['moved particle across a clause', false, d => {
    d.text[0] = sentences[0].replace('的', '的西侧，');
    d.first.requirements[0].proof[0].quote = d.text[0];
    d.answers[0] = lines[0].replace('的', '西侧，的');
    d.first.requirements[0].answer = d.answers[0];
  }],
  ['uncited draft heading', false, d => d.answers.unshift('# 容量说明\n')],
  ['unreviewed conclusion', false, d => d.answers.push('均可例外。')],
  ['unreviewed citation', false, d => d.answers.push('[S2]')],
  ['unreviewed number', false, d => d.answers.push('共44盆。')],
  ['missing second fact', false, d => d.first.requirements.pop()],
  ['fabricated second span', false, d => { d.first.requirements[1].answer = lines[1]; }],
  ['duplicate fact name', false, d => { d.first.requirements[1].fact = names[0]; }],
  ['duplicate citation', false, d => changeClaim(d, '[S2]', '[S2][S2]')],
  ['same claim repeated with a second source', false, d => {
    d.text[1] = sentences[0];
    d.answers[1] = sentences[0] + '[S2]';
    d.first.requirements[1].answer = d.answers[1];
    d.first.requirements[1].proof[0].quote = d.text[1];
  }],
  ['swapped proof', false, d => { d.first.requirements[1].proof = d.first.requirements[0].proof; }],
  ['wrong list of sources', false, d => { d.first.sourceIds = ['S1']; }],
  ['omitted proof', false, d => { d.first.requirements[1].proof = []; }],
  ['pending fact', false, d => { d.first.requirements[1].status = 'MISSING_USER_FACT'; }],
  ['extra pending fact', false, d => d.first.requirements.push({ fact: '例外', status: 'MISSING_EVIDENCE', proof: [] })],
  ['conflict', false, d => d.first.requirements.push({ fact: '范围', status: 'CONFLICT', proof: d.first.requirements.flatMap(r => r.proof) })],
  ['header with quantity', false, d => replaceTitle(d, '# 每箱20盆'), true],
  ['header with written quantity', false, d => replaceTitle(d, '# 每箱三盆'), true],
  ['numeric heading used as another fact', false, d => {
    d.text[1] = '# ' + sentences[1];
    d.answers[1] = d.text[1] + '[S2]';
    d.first.requirements[1].answer = d.answers[1];
    d.first.requirements[1].proof[0].quote = d.text[1];
  }],
  ['header with scope restriction', false, d => replaceTitle(d, '# 仅限夏季'), true],
  ['extra proof sentence', false, d => replaceTitle(d, '# 周转箱说明\n须额外审批。'), true],
  ['unrelated line in proof', false, d => replaceTitle(d, '另一条规则'), true],
  ['partial heading', false, d => { d.text[1] = '前文' + d.text[1]; }, true],
  ['rewrite changes order', false, d => { d.rewrite = [...lines].reverse().join('\n'); }, false, 4],
  ['rewrite adds a heading', false, d => { d.rewrite = '# 说明\n' + target; }, false, 4],
  ['rewrite omits later fact', false, d => { d.rewrite = lines[0]; }, false, 4],
  ['reaudit swaps fact roles', false, d => { d.final.requirements.forEach((row, i) => { row.fact = names[1 - i]; }); }, false, 5],
  ['reaudit shortens proof', false, d => { d.final.requirements[1].proof[0].quote = sentences[1].slice(0, -1); }, false, 5],
  ['reaudit policy veto', false, d => Object.assign(d.final, { policy: 'POLICY_VIOLATION', issue: '越界' }), false, 5],
  ['reaudit returns unfinished claim', false, d => { d.final.requirements[1].status = 'MISSING_ANSWER'; }, false, 5],
];

function replaceTitle(data, heading) {
  data.text[1] = heading + '\n' + sentences[1];
  data.first.requirements[1].proof[0].quote = data.text[1];
}

for (const protocol of ['chat', 'responses']) {
  for (const [name, pass, amend, headed, count = pass ? 5 : 3] of cases) {
    test(protocol + ' multi-clause recovery ' + name, async t => {
      const data = sample(headed);
      amend?.(data);
      const draft = data.answers.join(headed ? '\n' : '');
      const evidence = t.mock.fn(async () => passages(data.text));
      const traffic = fixture(t, protocol, { evidence, validateEvidence: async () => true }, (body, index) => {
        if (!index) return packet(protocol, '', [{ id: 'growing', name: 'consult_knowledge', args: '{}' }]);
        const send = text => packet(protocol, text, [], { stream: false });
        if (index === 1) return send(draft);
        assert.deepEqual(traffic.tools(body), []);
        const material = JSON.parse(traffic.messages(body).at(-1).content);
        assert.deepEqual(material.requiredFacts, index === 2 ? [] : names);
        if (index === 3) {
          assert.equal(material.numericTarget, target);
          return send(data.rewrite);
        }
        assert.equal(material.draft, index === 2 ? draft : target);
        return send(JSON.stringify(index === 2 ? { ...data.first, review: findings('CONTRADICTED', ids) } : knowledgeProof(data.final)));
      });
      const job = durableReview(t, traffic.answer);
      if (pass) {
        assert.equal(checkFactQuantities(data.first.requirements[0], () => data.text[0]), false);
        await job.ask(question);
        const [[, answer]] = job.saved;
        assert.equal(answer.split('\n\n资料来源\n')[0], target.replaceAll('[S', '['));
        for (const digit of ['1', '2']) assert.ok(answer.includes('citation=' + digit.repeat(32) + ':1&start=0'));
        assert.deepEqual(job.events.filter(([key]) => ['send', 'delta'].includes(key)), [['send', answer]]);
      } else {
        await assert.rejects(job.ask(question), { status: 422 });
        assert.deepEqual(job.saved, []);
        assert.ok(!job.events.some(([key]) => ['send', 'delta'].includes(key)));
      }
      assert.equal(evidence.mock.callCount(), 1);
      assert.equal(traffic.count(), count);
      assert.equal(job.modelTurn.budget.snapshot().model_calls, count);
    });
  }
}

test('one particle may move without rewriting any other part of the sentence', () => {
  const quote = '封闭的园区内，温室的育苗架每层上限为28盆。';
  const candidate = body => numericRewrite({ answer: body + '[S1]；', proof: [{ id: 'S1', quote }] }, () => quote, true);
  assert.equal(candidate(quote.replace('的育苗架', '育苗架的')), quote + '[S1]');
  assert.equal(candidate(quote.replace('的育苗架', '育苗架')), quote + '[S1]');
  assert.equal(candidate(quote.replaceAll('的', '')), undefined);
  assert.equal(candidate(quote.replace('的育苗架', '育苗架的的')), undefined);
  assert.equal(candidate(quote.replace('的育苗架', '育苗架').replace('盆', '盆的')), undefined);
});

function bound(question, quote, expression = '3', index) {
  return checkOperandBindings({ operands: [{ quote, index }], proof: [] }, { args: { expression } }, [], question);
}

test('only a complete, exact and unambiguous user count binds a small integer', () => {
  for (const [i, digit] of [...'一二三四五六七八九'].entries()) {
    assert.equal(bound('连续' + digit + '晚，费用多少？', digit + '晚', String(i + 1)), true);
  }
  assert.ok(bound('现有两箱。', '现有两箱', '2'));
  assert.ok(bound('住三晚，合计多少？', '三晚', '3', 0));
  for (const invalid of ['3晚', '三', '晚', '三夜', '三 晚', '三晚 ', '']) assert.equal(bound('住三晚，合计多少？', invalid), false);
  for (const expression of ['0', '2', '3.0', '3%', '-3']) assert.equal(bound('住三晚。', '三晚', expression), false);
  for (const index of [-1, 1, '0', null]) assert.equal(bound('住三晚。', '三晚', '3', index), false);
  for (const text of [
    '十三晚', '两三晚', '廿三晚', '十 三晚', '2三晚', '二点三晚', '二分之三晚', '百分之三晚', '1/三晚', '三晚半', '三晚以上',
    '三晚至四晚', '三晚到五', '二至三晚', '两、三晚', '两，三晚', '二~三晚', '二—三晚', '2-三晚', '三晚或四晚', '三晚左右',
    '负三晚', '正三晚', '负 三晚', '+三晚', '−三晚', '三晚%', '第三晚', '周三晚', '星期三晚', '二月三晚', '2026-03-三晚',
    '每周三晚上', '三晚，三晚', '约三晚', '三晚零四小时', '最多三晚', '三晚加一晚', '三晚/人',
    '至少住三晚', '不是住三晚', '三晚，或者4晚', '三晚，到4晚', '约有三晚',
  ]) assert.equal(bound(text, '三晚'), false, text);
  const proof = [{ id: 'S1', quote: '每人三晚。' }];
  assert.equal(checkOperandBindings({ proof, operands: proof }, { args: { expression: '3' } }, [{ answer: '每人三晚。[S1]', proof }], ''), false);
});

test('identical calculation and source receipt bind both explicit Arabic and Chinese counts', async () => {
  const args = { expression: '28*3' };
  const result = runCalculation('calculate', args).data;
  const proof = { id: 'S1', quote: sentences[0] };
  const equation = '28*3 = 84 [C1]';
  const draft = lines[0] + '\n' + equation;
  for (const token of ['3组', '三组']) {
    const session = createKnowledgeSession({
      question: '现有' + token + '，每组使用北区温室育苗架的一层，共能放多少盆？', signal: new AbortController().signal,
      settings: { knowledge: { evidence: async () => passages([sentences[0]]), validateEvidence: async () => true } },
      async complete(content, instructions, purpose, validate) {
        await validate();
        assert.equal(purpose, 'audit');
        assert.equal(JSON.parse(content).draft, draft);
        return JSON.stringify({ policy: 'PASS', evidence: 'SUPPORTED', needsSearch: false, query: '', issue: '', sourceIds: ['S1'],
          requirements: [
            { fact: names[0], status: 'SUPPORTED', answer: lines[0], proof: [proof] },
            { fact: '总量', status: 'SUPPORTED', answer: equation, receipt: 'C1', proof: [proof], operands: [proof, { quote: token }] },
          ] });
      },
    });
    await session.feedback();
    assert.ok((await session.answer(draft, { calculations: [{ id: 'C1', args, result }] })).includes('28*3 = 84'));
  }
});
