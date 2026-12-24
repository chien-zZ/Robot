import assert from 'node:assert/strict';
import test from 'node:test';
import { responder } from '../reply.mjs';
import { KnowledgeRejected } from '../knowledge-answer.mjs';

const question = '我们公司的通行凭证损坏了，该怎么处理？';
const query = '本公司损坏门禁工牌处理流程';
const first = { filename: '访客制度.md', text: '访客入内需领取临时通行凭证。' };
const second = { filename: '设备手册.md', text: '门禁工牌损坏后须交回前台。' };
const third = { filename: '设施说明.md', text: '接待台统一回收损坏的门禁工牌。' };
const receipt = { filename: '差旅制度.md', text: '住宿发票遗失时，须提交情况说明，复印件要求见票据补办细则。' };
const replacement = { filename: '票据补办细则.md', text: '遗失的住宿发票复印件须加盖开票方发票专用章。' };
const competing = { filename: '住宿报销规定.md', text: '住宿发票遗失时，只接受未加盖发票专用章的复印件。' };
const candidate = { id: 'pinned', base: 'https://pinned.example.test', model: 'test-model', protocol: 'responses', webSearch: true };

function ranked(...items) {
  const citations = items.map(item => {
    const index = [first, second, third, receipt, replacement, competing].indexOf(item);
    const documentId = 'abcdef'.charAt(index).repeat(32);
    return { ...item, ordinal: 1, url: `/v1/documents/${documentId}/chunks/1` };
  });
  return { citations, references: citations.map(({ url }) => ({
    document_id: url.split('/')[3], ordinal: 1, fingerprint: 'c'.repeat(64),
  })) };
}

const proof = (id, { text }) => ({ id, quote: text });
const covered = (fact, answer, ...proof) => ({ fact, status: 'SUPPORTED', answer, proof });
const gap = fact => ({ fact, status: 'MISSING_EVIDENCE', proof: [] });
const returnBadge = '损坏的工牌须交回前台。[S2]';
const badgeFact = '损坏工牌的处理方式';
const badgeProof = proof('S2', second);
const badgeCovered = covered(badgeFact, returnBadge, badgeProof);

function audit(evidence, sourceIds, requirements, nextQuery = '') {
  return JSON.stringify({
    policy: 'PASS', evidence, sourceIds, issue: evidence === 'SUPPORTED' ? '' : '请核实适用条件与原文。',
    needsSearch: Boolean(nextQuery), query: nextQuery, requirements,
  });
}

function fixture(t, answers, {
  results = [ranked(first, second)], visible = true, mode = 'knowledge', originalQuestion = question,
} = {}) {
  const lookups = [];
  const calls = [];
  const checks = [];
  const progress = [];
  const knowledge = {
    async evidence(text, original, signal) {
      assert.equal(original, originalQuestion);
      assert.ok(!signal.aborted);
      lookups.push(text);
      assert.ok(results.length, 'unexpected extra retrieval');
      return results.shift();
    },
    async validateEvidence(refs, original) {
      assert.equal(original, originalQuestion);
      checks.push(refs);
      return typeof visible === 'function' ? visible(refs, checks.length) : visible;
    },
  };
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    assert.equal(url, candidate.base + '/responses');
    const body = JSON.parse(request.body);
    assert.equal(body.model, candidate.model);
    assert.equal(body.tools, undefined);
    assert.equal(body.stream, undefined);
    const data = JSON.parse(body.input.at(-1).content);
    assert.equal(data.question, originalQuestion);
    calls.push(data);
    assert.ok(answers.length, 'unexpected extra model call');
    const answer = answers.shift();
    const text = typeof answer === 'function' ? answer(data, body.instructions) : answer;
    return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }] });
  });
  const citationOrigin = 'https://echo.example.test';
  const run = responder({ reply: { mode, citationOrigin } }, { pool: [candidate], knowledge });
  const ask = () => run(mode === 'model' ? '查知识库：' + originalQuestion : originalQuestion, [], undefined, {
    includeKnowledge: true, webSearch: true, outputFormat: 'markdown',
    turn: { step: text => progress.push(text), correct: () => progress.push('更正'), delta: () => assert.fail('unreviewed draft') },
  });
  return { ask, calls, checks, lookups, progress };
}

test('知识库纠正误拒，只显示支持结论的引用', async t => {
  const absent = { fact: badgeFact, status: 'MISSING_ANSWER', proof: [badgeProof] };
  const run = fixture(t, ['未找到依据。', audit('MISSING_ANSWER', ['S2'], [absent]),
    returnBadge, audit('SUPPORTED', ['S2'], [badgeCovered])]);
  const answer = await run.ask();
  assert.match(answer, /^更正：损坏的工牌须交回前台。\[1\]/u);
  assert.match(answer, new RegExp(`citation=${'b'.repeat(32)}:1&start=0&end=${second.text.length}`));
  assert.doesNotMatch(answer, /访客制度|\[S2\]/u);
  assert.deepEqual(run.lookups, [question]);
  assert.deepEqual(run.calls.map(call => call.evidence.map(source => source.id)), [['S1', 'S2'], [], ['S1', 'S2'], ['S2']]);
  assert.deepEqual(run.calls[1].uncitedCandidates.map(source => source.id), ['S1', 'S2']);
  assert.deepEqual(run.checks.map(refs => refs.length), [2, 2, 2, 2, 2]);
  assert.deepEqual(run.progress, ['已检索到 2 条知识库资料', '更正']);
});

test('单轮知识库查询只在原范围补查一次，新证据使用稳定编号', async t => {
  const run = fixture(t, ['凭证可以自行丢弃。[S1]', audit('INSUFFICIENT_EVIDENCE', [], [gap(badgeFact)], query),
    returnBadge, audit('SUPPORTED', ['S2'], [badgeCovered])],
  { mode: 'model', results: [ranked(first), ranked(first, second)] });
  assert.match(await run.ask(), /交回前台。\[1\]/u);
  assert.deepEqual(run.lookups, [question, query]);
  assert.deepEqual(run.calls.at(-1).evidence.map(item => item.id), ['S2']);
  assert.deepEqual(run.calls.at(-1).uncitedCandidates.map(item => item.id), ['S1']);
  const initial = ranked(first).references;
  const combined = ranked(first, second).references;
  assert.deepEqual(run.checks, [initial, initial, combined, combined, combined]);
});

test('复审仍然缺少证据时拒绝再次查询', async t => {
  const run = fixture(t, [audit('INSUFFICIENT_EVIDENCE', [], [gap(badgeFact)], query),
    '声称需要付费。[S1]', audit('INSUFFICIENT_EVIDENCE', [], [gap(badgeFact)], '再次补查')],
  { results: [ranked(), ranked(second)] });
  await assert.rejects(run.ask, KnowledgeRejected);
  assert.deepEqual(run.lookups, [question, query]);
  assert.equal(run.calls.length, 3);
  const supplemental = ranked(second).references;
  assert.deepEqual(run.checks, [supplemental, supplemental]);
});

test('首次有证据和审核通过时，引用失效会阻止发送已审核内容', async t => {
  const run = fixture(t, [returnBadge, audit('SUPPORTED', ['S2'], [badgeCovered])], { visible: (_, count) => count < 3 });
  await assert.rejects(run.ask, KnowledgeRejected);
  assert.equal(run.calls.length, 2);
  assert.deepEqual(run.checks.map(refs => refs.length), [2, 2, 2]);
});

test('补查资料的权限撤销时，改写请求不发送任何摘录', async t => {
  const run = fixture(t, ['未找到依据。', audit('INSUFFICIENT_EVIDENCE', [], [gap(badgeFact)], query)],
    { results: [ranked(first), ranked(second)], visible: refs => refs.length === 1 });
  await assert.rejects(run.ask, KnowledgeRejected);
  assert.deepEqual(run.lookups, [question, query]);
  assert.equal(run.calls.length, 2);
  assert.deepEqual(run.checks, [ranked(first).references, ranked(first).references, ranked(first, second).references]);
});

test('正文附带说明只得到未引用候选支持时，纠正后才能发送', async t => {
  const run = fixture(t, [
    '损坏的门禁工牌须交回前台。访客须领取临时通行凭证。[S2]',
    (material, instruction) => {
      assert.match(instruction, /所有事实，包括附带说明/u);
      assert.match(instruction, /不能用.*未引用候选补足证据/u);
      assert.deepEqual(material.evidence.map(item => item.excerpt), [second.text]);
      assert.deepEqual(material.uncitedCandidates.map(item => item.excerpt), [first.text]);
      return audit('CONTRADICTED', ['S2'], [{ fact: badgeFact, status: 'MISSING_ANSWER', proof: [badgeProof] }]);
    },
    (_material, instruction) => {
      assert.match(instruction, /没有直接依据的补充说明请删去/u);
      return returnBadge;
    },
    audit('SUPPORTED', ['S2'], [badgeCovered]),
  ]);
  const answer = await run.ask();
  assert.match(answer, /^更正：损坏的工牌须交回前台。\[1\]/u);
  assert.doesNotMatch(answer, /访客|临时通行凭证/u);
  assert.deepEqual(run.lookups, [question]);
});

test('相邻引用一起支持正文，审核提到其他候选时只保留附上的引用', async t => {
  const draft = '访客入内须领取临时通行凭证，损坏的门禁工牌须交回前台。[S1][S2]';
  const run = fixture(t, [
    draft,
    (material, instruction) => {
      assert.match(instruction, /紧邻的引用可以共同支持/u);
      assert.match(instruction, /sourceIds 填草稿实际引用/u);
      assert.deepEqual(material.evidence.map(item => item.id), ['S1', 'S2']);
      assert.deepEqual(material.uncitedCandidates.map(item => item.id), ['S3']);
      return audit('SUPPORTED', ['S2', 'S3', 'S1'], [covered('访客与工牌的处理条件', draft, proof('S1', first), badgeProof)]);
    },
  ], { results: [ranked(first, second, third)] });
  const answer = await run.ask();
  assert.match(answer, /交回前台。\[1\]\[2\]/u);
  assert.match(answer, /访客制度[\s\S]+设备手册/u);
  assert.doesNotMatch(answer, /设施说明|更正/u);
  assert.equal(run.calls.length, 2);
});

const hotelQuestion = '上周去北京出差，酒店发票丢了。报销要提交什么，复印件要盖章吗？';
const stampQuery = '住宿发票遗失 复印件 发票专用章';
const statementFact = '遗失住宿发票所需说明';
const stampFact = '复印件盖章要求';
const statement = '报销须提交情况说明。[S1]';
const jointAnswer = '住宿发票遗失须提交情况说明，以及加盖开票方发票专用章的复印件。[S1][S2]';
const initialCoverage = [covered(statementFact, statement, proof('S1', receipt)), gap(stampFact)];

for (const outcome of ['supported', 'conflicting', 'omitted']) {
  test(`差旅制度两跳检索验证附属条件（${outcome}）`, async t => {
    const sources = outcome === 'conflicting' ? ranked(receipt, replacement, competing) : ranked(receipt, replacement);
    const accepted = [
      covered(statementFact, jointAnswer, proof('S1', receipt), proof('S2', replacement)),
      covered(stampFact, jointAnswer, proof('S1', receipt), proof('S2', replacement)),
    ];
    const requirements = outcome === 'omitted' ? [accepted[0]] : accepted;
    if (outcome === 'conflicting') requirements[1] = {
      fact: stampFact, status: 'CONFLICT', proof: [proof('S2', replacement), proof('S3', competing)],
    };
    const run = fixture(t, [statement, audit('INSUFFICIENT_EVIDENCE', ['S1'], initialCoverage, stampQuery),
      jointAnswer, audit('SUPPORTED', ['S1', 'S2'], requirements)],
    { originalQuestion: hotelQuestion, results: [ranked(receipt), sources] });
    if (outcome === 'supported') {
      assert.match(await run.ask(), /情况说明，以及加盖开票方发票专用章的复印件。\[1\]\[2\]/u);
    } else {
      await assert.rejects(run.ask, { name: 'Error', message: outcome === 'conflicting' ? /资料存在冲突/u : /未找到依据/u });
    }
    assert.deepEqual(run.lookups, [hotelQuestion, stampQuery]);
    assert.deepEqual(run.calls[3].requiredFacts, [statementFact, stampFact]);
    assert.equal(run.progress.filter(item => item === '更正').length, 1);
    assert.deepEqual(run.checks.map(refs => refs.length), {
      supported: [1, 1, 2, 2, 2], conflicting: [1, 1, 3, 3, 3], omitted: [1, 1, 2, 2],
    }[outcome]);
  });
}

test('缺少用户才能提供的适用条件时询问该条件', async t => {
  const missing = { fact: '遗失的是住宿发票还是交通票据', status: 'MISSING_USER_FACT', proof: [] };
  const run = fixture(t, [statement, audit('SUPPORTED', ['S1'], [initialCoverage[0], missing])],
    { originalQuestion: '北京出差的票据丢了，怎么报销？', results: [ranked(receipt)] });
  assert.match(await run.ask(), /^请补充以下信息后再查询：遗失的是住宿发票还是交通票据。$/u);
  assert.equal(run.lookups.length, 1);
  assert.deepEqual(run.checks.map(refs => refs.length), [1, 1, 1]);
});

for (const [label, nextQuery, lookups] of [['规范化重复', `　${question.replace('？', '?')}  `, 1], ['无新增资料', query, 2]]) {
  test(`补查在${label}时终止`, async t => {
    const run = fixture(t, ['未找到依据。', audit('INSUFFICIENT_EVIDENCE', [], [gap(badgeFact)], nextQuery)],
      { results: [ranked(first), ranked(first)] });
    await assert.rejects(run.ask, KnowledgeRejected);
    assert.equal(run.lookups.length, lookups);
    assert.equal(run.calls.length, 2);
  });
}

test('补查遇到同一片段的不同指纹时终止，即使同时找到新资料', async t => {
  const changed = ranked(first, second);
  changed.references[0].fingerprint = 'd'.repeat(64);
  const run = fixture(t, ['未找到依据。', audit('INSUFFICIENT_EVIDENCE', [], [gap(badgeFact)], query)],
    { results: [ranked(first), changed] });
  await assert.rejects(run.ask, KnowledgeRejected);
  assert.deepEqual(run.lookups, [question, query]);
  assert.equal(run.calls.length, 2);
  assert.deepEqual(run.checks, [ranked(first).references, ranked(first).references]);
});

test('future-03-evidence-conflict-and-bounded-retries', async t => {
  const missing = query => audit('INSUFFICIENT_EVIDENCE', ['S1'], initialCoverage, query);
  const competingSources = ranked(receipt, replacement, competing);
  const conflict = audit('SUPPORTED', ['S1', 'S2'], [
    covered(statementFact, jointAnswer, proof('S1', receipt), proof('S2', replacement)),
    { fact: stampFact, status: 'CONFLICT', proof: [proof('S2', replacement), proof('S3', competing)] },
  ]);
  const cases = [
    {
      name: 'applicable clauses conflict', nextQuery: stampQuery, followUp: competingSources,
      correction: [jointAnswer, conflict], error: /资料存在冲突/u, validated: [competingSources.references],
    },
    {
      name: 'final review still lacks evidence', nextQuery: stampQuery, followUp: ranked(receipt, first),
      correction: [statement, missing('住宿发票复印件补办要求')], error: /未找到依据/u,
    },
    {
      name: 'normalized query repeats the original',
      nextQuery: `　${hotelQuestion.replace('，', ',').replace('？', '?')}  `,
      correction: [], error: /未找到依据/u,
    },
    {
      name: 'follow-up repeats the original passage', nextQuery: stampQuery, followUp: ranked(receipt),
      correction: [], error: /未找到依据/u,
    },
  ];
  for (const { name, nextQuery, followUp, correction, error, validated = [] } of cases) {
    const run = fixture(t, [statement, missing(nextQuery), ...correction], {
      originalQuestion: hotelQuestion, results: [ranked(receipt), ...(followUp ? [followUp] : [])],
    });
    await assert.rejects(run.ask, { status: 422, message: error }, name);
    assert.deepEqual(run.lookups, [hotelQuestion, ...(followUp ? [stampQuery] : [])], name);
    assert.equal(run.calls.length, 2 + correction.length, name);
    assert.equal(run.progress.filter(item => item === '更正').length, correction.length / 2, name);
    const initial = ranked(receipt).references;
    const beforeCorrection = correction.length ? [followUp.references, followUp.references] : [];
    assert.deepEqual(run.checks, [initial, initial, ...beforeCorrection, ...validated], name);
    t.mock.restoreAll();
  }
});

test('两轮各取十条时，末条证据保持编号且发送前复核全部二十条', async t => {
  const batch = item => {
    const { citations: [source], references: [reference] } = ranked(item);
    const ordinals = Array.from({ length: 10 }, (_, index) => index + 1);
    return {
      citations: ordinals.map(ordinal => ({ ...source, ordinal, url: source.url.replace(/1$/u, String(ordinal)) })),
      references: ordinals.map(ordinal => ({ ...reference, ordinal })),
    };
  };
  const answer = '损坏的工牌须交回前台。[S20]';
  const requirements = [covered(badgeFact, answer, proof('S20', second))];
  const run = fixture(t, ['未找到依据。', audit('INSUFFICIENT_EVIDENCE', [], [gap(badgeFact)], query),
    answer, audit('SUPPORTED', ['S20'], requirements)], { results: [batch(first), batch(second)] });
  assert.match(await run.ask(), /交回前台。\[1\][\s\S]*:10&start=/u);
  assert.deepEqual(run.lookups, [question, query]);
  assert.deepEqual(run.checks.map(refs => refs.length), [10, 10, 20, 20, 20]);
  assert.equal(run.calls.at(-1).uncitedCandidates.length, 19);
});

for (const [label, badProof] of [
  ['伪造原文', { id: 'S2', quote: '损坏的工牌可自行丢弃' }],
  ['未紧邻引用', proof('S1', first)],
]) {
  test(`审核报告支持但证据为${label}时拒绝发送`, async t => {
    const run = fixture(t, [returnBadge, audit('SUPPORTED', ['S2'], [covered(badgeFact, returnBadge, badProof)])]);
    await assert.rejects(run.ask, KnowledgeRejected);
    assert.deepEqual(run.checks, [ranked(first, second).references, ranked(first, second).references]);
  });
}
