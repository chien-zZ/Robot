import { knowledgeProof, findings } from './review-packets.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { runCalculation } from '../calculator.mjs';
import { answerFromKnowledge, createKnowledgeSession, KnowledgeRejected } from '../knowledge-answer.mjs';
import { checkFactQuantities, numericRewrite } from '../knowledge-calculation.mjs';
import { durableReview, fixture, packet, passages } from './knowledge-handoff-fixture.mjs';

const question = '试运行期间，甲站每班最多分配多少个容器？';
const quote = '试运行期间，甲站每班分配上限为36个容器。';
const alternate = quote.replace('甲站', '乙站');
const fact = '甲站试运行每班上限';
const cited = quote + '[S1]';
const labeled = cited.replace('上限为', '上限：');
const emphasized = cited.replace('36', ' **36** ');
const lookup = { id: 'station', name: 'consult_knowledge', args: '{}' };

function requirement(answer, text = quote, id = 'S1') {
  return { fact, status: 'SUPPORTED', answer, proof: [{ id, quote: text }] };
}

function approval(answer, change = {}) {
  return JSON.stringify({ policy: 'PASS', evidence: 'SUPPORTED', needsSearch: false, query: '', issue: '',
    requirements: [requirement(answer)], sourceIds: ['S1'], ...change });
}

test('only presentation differs from an isolated, fully quoted sentence', () => {
  for (const [source, shown] of [
    [quote, quote.replace('36', ' 36 ')],
    [quote, quote.replace('36个', '**36个**')],
    [quote, '**' + quote + '**'],
    ['冷库损耗调整值为 −1,250.50%。', '冷库损耗调整值为**−1,250.50%**。'],
    ['常温每箱 12 件。', '常温每箱12件。'],
  ]) {
    const row = requirement(shown + '[S1]', source);
    assert.equal(checkFactQuantities(row, () => '出库说明。\n' + source + '\n其他条款。'), true, shown);
  }
  for (const answer of [labeled, cited.replace('每班', '每班可'), cited.replace('分配上限', '分配的上限')]) {
    const row = requirement(answer);
    assert.equal(checkFactQuantities(row, () => quote), false);
    assert.equal(numericRewrite(row, () => quote), cited);
  }
});

test('formatting cannot hide a changed quantity, qualification, source boundary or extra text', () => {
  const source = '复核后，乙站每笔调整值为-1,250.50%。';
  const base = source.replace('-1,250.50%', ' **-1,250.50%** ');
  for (const value of ['+1,250.50%', '1,250.50%', '-1,250.5%', '-1,250.50', '-1,25.050%', '-1, 250.50%',
    '-1,250.50‰', '-1 250.50%', '-125.050%', '-1,250.50%%', '-1250.50%另加5%']) {
    const row = requirement(base.replace('-1,250.50%', value) + '[S1]', source);
    assert.equal(checkFactQuantities(row, () => source), false, value);
    assert.equal(numericRewrite(row, () => source), undefined, value);
  }
  const variants = [
    emphasized.replace('甲站', '乙站'), emphasized.replace('每班', '每天'), emphasized.replace('试运行期间，', ''),
    emphasized.replace('上限', '下限'), emphasized.replace('个', '箱'), emphasized.replace('36', '3 6'),
    emphasized.replace('36', '36元'), emphasized.replace('36', '36²'), emphasized.replace('36', '3**6'),
    emphasized.replace('36', '36.0'), emphasized.replace('36', '不超过36'), emphasized.replace('36', '36且免审'),
    emphasized.replace('36', '36\n另发'), emphasized.replace('。', '。所有人均适用。'), cited.replace('36', '3**6**'),
    cited.replace('36', '**36'), cited.replace('36', '3**6'), cited.replace('36', '3\n6'), cited.replace('36', '36×2'),
  ];
  for (const answer of variants) {
    assert.equal(checkFactQuantities(requirement(answer), () => quote), false, answer);
    assert.equal(numericRewrite(requirement(answer), () => quote), undefined, answer);
  }
  assert.equal(checkFactQuantities(requirement(emphasized), () => '仅限周末，' + quote), false);
  assert.equal(numericRewrite(requirement(labeled), () => '仅限周末，' + quote), undefined);
  assert.equal(checkFactQuantities(requirement(emphasized, quote.replace('36', ' 36 ')), () => quote), false);
  const money = '每包押金为36美元。';
  assert.equal(checkFactQuantities(requirement('每包押金为 **36元**。[S1]', money), () => money), false);
});

for (const title of ['第一章 设备补贴', '1. 设备补贴', '二、设备补贴', '统一设备补贴', '一般规定', '第十二节 一般规定', '（三）统一标准']) {
  test('ordinary heading preserves numeric evidence under ' + title, () => {
    const source = '# ' + title + '\n' + quote;
    assert.equal(checkFactQuantities(requirement(cited), () => source), true);
    assert.equal(checkFactQuantities(requirement(cited, source), () => source), true);
    assert.equal(checkFactQuantities(requirement(emphasized), () => source), true);
    assert.equal(checkFactQuantities(requirement(labeled), () => source), false);
    assert.equal(numericRewrite(requirement(labeled), () => source), cited);
    assert.equal(checkFactQuantities(requirement(cited.replace('36', '37')), () => source), false);
  });
}

test('numbered headings retain quantities, dates, conditions and inherited restrictions', () => {
  for (const title of [
    '第一章 仅限夏季', '1. 员工专用', '二、设备补贴（限夜班）', '（三）一般规定：必须登记', '第二节 过期条款',
    '第一章 每箱三盆', '二、每件20元', '1. 统一补贴一百元', '1.5倍补贴', '第一季度', '三月一日起',
    '2026年生效', '第十章 2027.01.01起', '二、满一年后', '第2节 一般规定（试用期除外）', '1. 夏季补贴',
    '二、每套系统一年内', '每个系统 一台设备', '第一条生产线', '1. 统一标准（须经批准）',
    '第一节课', '（三）天内', '(3)元以上', '二、当设备停用时', '第3章 每人两件',
    '第一章 仅限夏季\n## 二、一般规定',
  ]) {
    const source = '# ' + title + '\n' + quote;
    for (const proof of [quote, source]) {
      assert.equal(checkFactQuantities(requirement(cited, proof), () => source), false, title);
      assert.equal(checkFactQuantities(requirement(emphasized, proof), () => source), false, title);
      assert.equal(numericRewrite(requirement(labeled, proof), () => source), undefined, title);
    }
  }
});

test('restrictive original headings survive partial or complete proof selection', () => {
  for (const heading of ['# 仅限夏季', '## 员工专用', '# 仅限冬季\r\n## 容器说明', '### 失效条款', '# 限于夜班']) {
    const source = heading + '\n' + quote;
    for (const proof of [quote, source]) {
      for (const answer of [cited, emphasized, labeled]) {
        const row = requirement(answer, proof);
        assert.equal(checkFactQuantities(row, () => source), false, heading);
        assert.equal(numericRewrite(row, () => source), undefined, heading);
      }
    }
  }
  const neutral = '# 容器说明\n' + quote;
  assert.equal(checkFactQuantities(requirement(emphasized), () => neutral), true);
  assert.equal(numericRewrite(requirement(labeled), () => neutral), cited);
  assert.equal(checkFactQuantities(requirement(cited), () => '# 仅限夏季\n旧条款。\n' + neutral), true);
  assert.equal(checkFactQuantities(requirement(cited), () => '# 仅限夏季\n' + quote + '\n' + neutral), false);
  assert.equal(checkFactQuantities(requirement(cited), () => '# 仅限夏季\n' + quote + '\n# 附录'), false);
});

const scenarios = {
  'partial proof omits scope on a plain claim': { restricted: true, draft: cited },
  'partial proof omits scope on a bold claim': { restricted: true, draft: emphasized },
  'partial proof omits scope during correction': { restricted: true },
  'original statement with bold quantity': { draft: emphasized, expected: emphasized },
  'copied sentence after a label': { expected: cited, rewrite: cited },
  'modal insertion requires correction': { draft: cited.replace('上限为', '上限可为'), expected: cited, rewrite: cited },
  'combined wording changes': { draft: labeled.replace('分配', '可分配') },
  'repeated wording changes': { draft: cited.replace('分配', '可可分配') },
  'added negation': { draft: cited.replace('分配', '不可分配') },
  'changed quantity': { draft: labeled.replace('36', '37') },
  'changed scope': { draft: labeled.replace('试运行', '正式运行') },
  'changed unit': { draft: labeled.replace('个容器', '箱容器') },
  'changed boundary': { draft: labeled.replace('上限', '下限') },
  'mismatched source': { audit: { requirements: [requirement(labeled, alternate, 'S2')] } },
  'incorrect source with same quantity': { draft: emphasized.replace('甲站', '乙站') },
  'unquoted condition': { audit: { requirements: [requirement(labeled, quote.slice(6))] } },
  'orphan numeric summary': { draft: labeled + '\n所以是36个。', audit: { requirements: [requirement(labeled)] } },
  'invented span': { audit: { requirements: [requirement(cited)] } },
  'inconsistent source list': { audit: { sourceIds: ['S1', 'S2'] } },
  'multiple facts with a missing one': { audit: { requirements: [requirement(labeled), { fact: '范围', status: 'MISSING_EVIDENCE', proof: [] }] } },
  'conflicting evidence': { audit: { requirements: [{ fact, status: 'CONFLICT', proof: [{ id: 'S1', quote }, { id: 'S2', quote: alternate }] }] } },
  'rewrite left unchanged': { rewrite: labeled },
  'rewrite with unsupported text': { rewrite: cited + '\n可以免审。' },
  'rewrite switched sources': { rewrite: alternate + '[S2]' },
  'reaudit changed fact': { rewrite: cited, final: { requirements: [{ ...requirement(cited), fact: '其他' }] } },
  'reaudit uses a clipped proof': { rewrite: cited, final: { requirements: [requirement(cited, quote.slice(0, -1))] } },
  'reaudit policy veto': { rewrite: cited, final: { policy: 'POLICY_VIOLATION', issue: '越界' } },
  'revoked before reaudit': { rewrite: cited, revoke: 'rewrite' },
  'revoked after reaudit': { rewrite: cited, revoke: 'reaudit' },
};

for (const protocol of ['chat', 'responses']) {
  for (const [name, spec] of Object.entries(scenarios)) {
    test(protocol + ' numeric grounding ' + name, async t => {
      const first = spec.draft ?? labeled;
      let visible = true;
      const evidence = t.mock.fn(async () => passages([spec.restricted ? '# 仅限夏季\n' + quote : quote, alternate]));
      const traffic = fixture(t, protocol, { evidence, validateEvidence: async () => visible }, (body, index) => {
        if (!index) return packet(protocol, '', [lookup]);
        const send = text => packet(protocol, text, [], { stream: false });
        const messages = traffic.messages(body);
        const instructions = body.instructions ?? messages[0].content;
        if (index === 1) {
          assert.match(instructions, /逐字保留完整数值/u);
          assert.match(instructions, /不要另写.*重复回执/u);
          return send(first);
        }
        assert.deepEqual(traffic.tools(body), []);
        const material = JSON.parse(messages.at(-1).content);
        assert.deepEqual(material.requiredFacts, index === 2 ? [] : [fact]);
        if (index === 3) {
          assert.equal(material.numericTarget, cited);
          assert.equal(material.draft, first);
          if (spec.revoke === 'rewrite') visible = false;
          return send(spec.rewrite);
        }
        assert.match(instructions, /不能把草稿算式、回执或计算结果当作操作数来源/u);
        assert.equal(material.draft, index === 2 ? first : cited);
        if (index === 4 && spec.revoke === 'reaudit') visible = false;
        const proof = knowledgeProof(JSON.parse(approval(material.draft, index === 2 ? spec.audit : spec.final)));
        if (index === 2 && spec.rewrite) proof.review = findings('CONTRADICTED', ['S1']);
        return send(JSON.stringify(proof));
      });
      const job = durableReview(t, traffic.answer);
      if (spec.expected) {
        await job.ask(question);
        const [[, answer]] = job.saved;
        assert.equal(answer.split('\n\n资料来源\n')[0], spec.expected.replace('[S1]', '[1]'));
        assert.match(answer, /citation=1{32}:1&start=0&end=/u);
        assert.deepEqual(job.events.filter(([key]) => ['send', 'delta'].includes(key)), [['send', answer]]);
      } else {
        await assert.rejects(job.ask(question), { status: 422 });
        assert.deepEqual(job.saved, []);
        assert.ok(!job.events.some(([key]) => ['send', 'delta'].includes(key)));
      }
      assert.equal(evidence.mock.callCount(), 1);
      const reviewed = spec.rewrite === cited && spec.revoke !== 'rewrite';
      assert.equal(traffic.count(), reviewed ? 5 : spec.rewrite ? 4 : 3);
      assert.equal(job.modelTurn.budget.snapshot().model_calls, traffic.count());
    });
  }
}

test('explicit non-Web numeric facts retain emphasis but reject changed conditions', async () => {
  for (const answer of [emphasized, emphasized.replace('每班', '每月')]) {
    const result = answerFromKnowledge({
      question, signal: new AbortController().signal,
      settings: { knowledge: { evidence: async () => passages([quote]), validateEvidence: async () => true } },
      async complete(content, instructions, purpose, validate) {
        await validate();
        if (purpose === 'knowledge_answer') return answer;
        assert.equal(purpose, 'audit');
        return approval(answer);
      },
    });
    if (answer === emphasized) assert.ok((await result).startsWith(answer.replace('[S1]', '[1]')));
    else await assert.rejects(result, KnowledgeRejected);
  }
});

test('a calculation still needs the original operand sources, one receipt and full coverage', async () => {
  const args = { expression: '36*4' };
  const result = runCalculation('calculate', args).data;
  const equation = '36*4 = 144 [C1]';
  const proof = { id: 'S1', quote };
  const user = { quote: '连续4班' };
  const formula = { quote: '36*4' };
  const calculation = { fact: '合计', status: 'SUPPORTED', receipt: 'C1', answer: equation, proof: [proof], operands: [proof, user] };
  for (const variant of [
    { pass: true }, { suffix: '\n共144个容器 [C1]' }, { suffix: '\n合计144个。' }, { claim: labeled },
    { change: { status: 'MISSING_ANSWER' } }, { change: { operands: [formula, formula] } },
    { change: { operands: [proof, { ...proof, quote: '4' }] } }, { change: { receipt: 'C2' } },
  ]) {
    const claim = variant.claim ?? cited;
    const draft = claim + '\n' + equation + (variant.suffix ?? '');
    const purposes = [];
    const session = createKnowledgeSession({
      question: question + '连续4班最多可以分配多少？', signal: new AbortController().signal,
      settings: { knowledge: { evidence: async () => passages([quote]), validateEvidence: async () => true } },
      async complete(content, instructions, purpose, validate) {
        purposes.push(purpose);
        await validate();
        assert.equal(JSON.parse(content).draft, draft);
        return approval(draft, { requirements: [requirement(claim), { ...calculation, ...variant.change }] });
      },
    });
    await session.feedback();
    const answer = session.answer(draft, { calculations: [{ id: 'C1', args, result }] });
    if (variant.pass) assert.match(await answer, /36\*4 = 144/u);
    else await assert.rejects(answer, KnowledgeRejected);
    assert.deepEqual(purposes, ['audit']);
  }
});
