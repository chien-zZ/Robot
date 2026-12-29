import assert from 'node:assert/strict';
import test from 'node:test';
import { runCalculation } from '../calculator.mjs';
import { createKnowledgeSession, KnowledgeRejected } from '../knowledge-answer.mjs';
import { checkOperandBindings } from '../knowledge-calculation.mjs';
import { passages } from './knowledge-handoff-fixture.mjs';

const subsidy = '每件补助28元。';
const questionFor = prefix => prefix + '，按实际领取数量现在共补助多少？';

// Hold the successful receipt and mistaken approval constant. The local guard
// must independently withhold any result with an unsupported user operand.
async function review(question, quote, { source = subsidy, rendered = source, operand = source, amount = 28, count = 3, deliver = false } = {}) {
  const args = { expression: amount + '*' + count };
  const result = runCalculation('calculate', args).data;
  const proof = { id: 'S1', quote: source };
  const claim = rendered + '[S1]';
  const equation = args.expression + ' = ' + result.result + ' [C1]';
  const draft = claim + '\n' + equation;
  const calculations = [{ id: 'C1', args, result }];
  const purposes = [];
  const session = createKnowledgeSession({
    question, signal: new AbortController().signal,
    settings: { knowledge: { evidence: async () => passages([source]), validateEvidence: async () => true } },
    async complete(content, _instructions, purpose, validate) {
      purposes.push(purpose);
      await validate();
      const input = JSON.parse(content);
      assert.equal(input.question, question);
      assert.deepEqual(input.calculations, calculations);
      assert.equal(input.draft, draft);
      return JSON.stringify({
        policy: 'PASS', evidence: 'SUPPORTED', needsSearch: false, query: '', issue: '', sourceIds: ['S1'],
        requirements: [
          { fact: '单位标准', status: 'SUPPORTED', answer: claim, proof: [proof] },
          { fact: '总量', status: 'SUPPORTED', answer: equation, receipt: 'C1', proof: [proof], operands: [{ id: 'S1', quote: operand }, { quote }] },
        ],
      });
    },
  });
  await session.feedback();
  const pending = session.answer(draft, { calculations });
  if (deliver) {
    const body = (await pending).split('\n\n资料来源\n')[0];
    assert.equal(body, rendered + '[1]\n`' + args.expression + ' = ' + (amount * count) + '`');
  } else await assert.rejects(pending, KnowledgeRejected, question);
  assert.deepEqual(purposes, ['audit']);
}

for (const prefix of [
  '没有三件', '不需要三件', '未购买三件', '至多有三件', '最多可领三件', '最少需要三件', '不一定有三件',
  '未必现有三件', '可能有三件', '原有三件', '假如有三件', '大概有三件样品', '不超过三件', '尚缺三件',
  '有三件左右', '有三件样品或更多', '有三件样品但退回了部分', '有三件，另加一件', '有三件，后来取消',
  '有三件样品全部用完', '有三件样品已全部退回', '公司曾有三件物品', '有三件样品，按标准折半',
  '有三件，还是4件', '已有4件，现有三件', '有三件，减去2件', '原定四件，改为三件', '有三件样品，实际没有',
  '有三件半', '有三件样品的一半', '有三件的三分之一', '有三件的50%', '有三件，按八折算',
  '有十三件', '有两三件', '有二点三件', '有2三件', '有三件２包', '有三件Ⅲ', '有三件²',
  '有−三件', '有＋三件', '有负三件', '有三件至五件', '有三件～六件', '有三件/人', '有三件，三件',
  '三月有三件', '2027年有三件', '有三件，明天再领', '有三件，另有三箱', '不是现有三件，而是现有五件',
]) {
  test('withhold despite positive audit for ' + prefix, () => review(questionFor(prefix), '三件'));
}

test('unresolved questions and edited quotes cannot supply a receipt operand', async () => {
  await review('有三件？', '三件');
  await review('有三件，按原标准计算还是取消？', '三件');
  await review('有三件，按实际数量共计多少？另扣1件。', '三件');
  for (const quote of ['三', '三件样', '3件', '三 件', '有三件样本']) {
    await review(questionFor('现有三件样品'), quote);
  }
});

test('exact affirmative counts can ground a receipt with or without a noun', async () => {
  for (const prefix of ['有三件', '现有三件', '有三件样品', '我们现有三件物品']) {
    await review(questionFor(prefix), '三件', { deliver: true });
  }
  await review(questionFor('有三件样品'), '三件样品', { deliver: true });
  await review('公司两架设备全部装满，一共能装多少箱？', '两架', { source: '每架设备能装17箱。', amount: 17, count: 2, deliver: true });
  await review('现有四台机器，共需要多少个零件？', '四台机器', { source: '每台机器需要9个零件。', amount: 9, count: 4, deliver: true });
  await review('我们有五名员工，合计需要多少张票？', '五名', { source: '每名员工需要2张票。', amount: 2, count: 5, deliver: true });
});

test('Chinese counts require the cited rate to use the same counter', async () => {
  for (const token of ['三箱', '三盒', '三组', '三人', '三台']) {
    await review(questionFor('有' + token), token);
  }
  await review(questionFor('有三箱样品'), '三箱', { source: '每件样品补助28元。' });
  await review(questionFor('有三箱'), '三箱', { source: '每箱登记，每件补助28元。' });
  await review(questionFor('有三箱'), '三箱', { source: '每箱登记，补助按每件28元。' });
  await review(questionFor('有三箱'), '三箱', { source: '每箱内单件补助28元。' });
  await review(questionFor('有三箱'), '三箱', { source: '每箱补助标准为28元/件。' });
  await review(questionFor('有三箱'), '三箱', { source: '每箱补助28元。', deliver: true });
  await review('住三晚，费用多少？', '三晚', { source: '每晚住宿费28元。', deliver: true });
});

test('formatted rates bind to the identical original proof only', async () => {
  for (const rendered of ['每件补助 **28** 元。', '每件补助 28 元。', '**每件补助28元。**']) {
    await review(questionFor('有三件'), '三件', { rendered, deliver: true });
    await review(questionFor('有三件'), '三件', { rendered, operand: rendered });
    await review(questionFor('有三件'), '三件', { rendered, operand: '28元' });
    await review(questionFor('有三件'), '三件', { rendered: rendered.replace('件', '箱') });
    await review(questionFor('有三件'), '三件', { rendered: rendered.replace('28', '-28') });
  }
});

test('a noun cannot hide a partial quote, qualifier, adjustment or second quantity', () => {
  const bound = (question, quote) => checkOperandBindings({ operands: [{ quote }], proof: [] }, { args: { expression: '2' } }, [], question);
  assert.ok(bound('有两位同事。', '两位'));
  assert.ok(bound('现有两个人。', '两个人'));
  assert.ok(bound('公司两架设备全部装满，能装多少件？', '两架设备'));
  for (const quote of ['两', '架', '两架设', '两架机器', '司两架', '两 架', '两架设备全']) {
    assert.equal(bound('公司两架设备全部装满，共多少？', quote), false, quote);
  }
  for (const phrase of [
    '公司只有约两架设备', '公司可能有两架设备', '两架设备并未装满', '两架设备全部装满或空置',
    '两架设备全部装满，另加三架', '两架设备全部装满，共计减半', '有两架不到', '两架设备待确认',
  ]) assert.equal(bound(phrase, '两架'), false, phrase);
  const proof = [{ id: 'S1', quote: '有两架设备。' }];
  const row = { proof, operands: proof };
  assert.equal(checkOperandBindings(row, { args: { expression: '2' } }, [{ answer: '有两架设备。[S1]', proof }], ''), false);
});
