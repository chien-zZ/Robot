import { knowledgeProof } from './review-packets.mjs';
import assert from 'node:assert/strict';
import { knowledgeToolName } from '../assistant-tools.mjs';
import { calculateToolName } from '../calculator.mjs';
import { packet, pairedKnowledgeEvidence } from './knowledge-handoff-fixture.mjs';
import { calculatorReceipt, pairedCalculation } from './web-answer-delivery-provider.mjs';

export const question = '查霁湾净化器低温档滤芯规则和停机收纳流程。现有 3 台，按 −12.5% 调整，滤芯需求增减多少个？';
export const rate = '霁湾净化器低温档每台发放 １，２３４ 个滤芯。';
export const otherRate = rate.replace('低温档', '高温档');
export const otherFact = '霁湾净化器高温档备件由仓库保管。';
export const conflictingRate = rate.replace('１，２３４', '１，２５０');
export const procedure = '霁湾净化器停机后须将滤芯锁入备件柜。';
export const paraphrase = '停机后，把滤芯放进备件柜并上锁。';
export const scratch = '待联合审核的候选答案';
export const extraClaim = '滤芯需求上限由当班人员决定。';
const lookup = { id: 'filter-manual', name: knowledgeToolName, args: '{}' };
const expression = '3*1234*-12.5%';
const calculation = { id: 'filter-delta', name: calculateToolName, args: JSON.stringify({ expression, decimalPlaces: 3 }) };
const value = -462.75;
const display = { formattedResult: '-462.750' };
export const shownEquation = `${expression} = ${display.formattedResult}`;
export const clarify = '请补充以下信息后再查询：净化器实际使用的档位。';
export function jointQuestion(spec) {
  if (spec.procedureOnly) return '霁湾净化器停机后怎么收纳滤芯？';
  return spec.ambiguous ? question.replace('低温档', '') : question;
}
export const jointCases = {
  supported: { delivered: true },
  'punctuation follows cited calculation operands': { delivered: true, punctuation: true },
  'receipt replayed from the previous turn': { noDispatch: true },
  'natural language answer without a calculation': { noDispatch: true, delivered: true, procedureOnly: true },
  'wrong source with the same quantity': { useOtherProof: true },
  'unrelated additional source with the same quantity': { extraCitation: true },
  'wrong condition with the same quantity': { statedRate: rate.replace('低温档', '常温档') },
  'wrong unit with the same quantity': { statedRate: rate.replace('个滤芯', '盒滤芯') },
  'same result from an undispatched expression': { equation: shownEquation.replace(expression, '3*(1234*-12.5%)') },
  'wrong displayed precision': { equation: shownEquation.replace('-462.750', '-462.75') },
  'quoted operand attributed to the user': { userOperand: true },
  'operand proof taken from an unreported fact': { useOtherOperand: true },
  'unmatched user operand': { wrongUserSpan: true },
  'forged receipt identifier': { receipt: 'C2' },
  'missing receipt binding': { omitReceipt: true },
  'unreviewed extra claim': { extra: extraClaim },
  'extra claim bundled with a quantity': { statedRate: rate + extraClaim },
  'conflicting evidence veto': { conflict: true },
  'ambiguity asks for a condition': { ambiguous: true, delivered: true },
};

function proofOf(evidence, quote) {
  const passage = evidence.find(item => item.excerpt.includes(quote));
  assert.ok(passage, `Expected retrieved evidence for ${quote}`);
  return { id: passage.id, quote };
}

function approval(requirements, sourceIds) {
  return JSON.stringify({ review: knowledgeProof({ policy: 'PASS', evidence: 'SUPPORTED', sourceIds, requirements }).review,
    policy: 'PASS', evidence: 'SUPPORTED', sourceIds: [...new Set(sourceIds)],
    issue: '', needsSearch: false, query: '', requirements });
}

function composition(spec, evidence, alternate) {
  const process = proofOf(evidence, procedure);
  const explanation = paraphrase + `[${process.id}]`;
  const processClaim = { fact: '停机收纳', status: 'SUPPORTED', answer: explanation, proof: [process] };
  if (spec.procedureOnly) return { draft: explanation, verdict: approval([processClaim], [process.id]) };
  const source = proofOf(evidence, rate);
  const other = proofOf(evidence, alternate);
  const quantityProof = spec.useOtherProof ? other : source;
  const quantityProofs = spec.extraCitation ? [quantityProof, other] : [quantityProof];
  const quantity = (spec.statedRate ?? rate) + quantityProofs.map(({ id }) => `[${id}]`).join('');
  const receipt = spec.receipt ?? 'C1';
  const answer = (spec.equation ?? shownEquation) + ` [${receipt}]`;
  const operand = spec.useOtherOperand ? other : quantityProof;
  const requirements = [
    { fact: '每台滤芯配额', status: 'SUPPORTED', answer: quantity, proof: quantityProofs },
    processClaim,
    { fact: '滤芯需求变化', status: 'SUPPORTED', answer, ...(spec.omitReceipt ? {} : { receipt }),
      proof: spec.userOperand ? [] : [operand], operands: [
        { quote: spec.wrongUserSpan ? '现有 3 组' : '现有 3 台' },
        spec.userOperand ? { quote: operand.quote } : operand, { quote: '按 −12.5% 调整' },
      ] },
  ];
  const ids = [...quantityProofs.map(({ id }) => id), process.id];
  let otherAnswer;
  if (spec.useOtherOperand) {
    const proof = proofOf(evidence, otherFact);
    otherAnswer = `${proof.quote}[${proof.id}]`;
    ids.push(proof.id);
    requirements.push({ fact: '高温档备件保管', status: 'SUPPORTED', answer: otherAnswer, proof: [proof] });
  }
  if (spec.conflict) {
    const conflict = { fact: '低温档配额', status: 'CONFLICT', proof: [source, other] };
    const verdict = knowledgeProof({ policy: 'PASS', evidence: 'INSUFFICIENT_EVIDENCE', needsSearch: false, query: '',
      issue: '适用资料的数量互相冲突。', sourceIds: [source.id, other.id], requirements: [conflict] });
    return { draft: [quantity, explanation, answer].join('\n'), verdict: JSON.stringify(verdict) };
  }
  const verdict = spec.ambiguous ? approval([{ fact: '净化器实际使用的档位', status: 'MISSING_USER_FACT', proof: [] }], ids)
    : approval(requirements, ids);
  const quantityLine = spec.punctuation ? quantity + '，' : quantity;
  if (spec.ambiguous) return { draft: clarify, verdict };
  return { draft: [quantityLine, explanation, otherAnswer, answer, spec.extra].filter(Boolean).join('\n'), verdict };
}

export function jointProgram(protocol, spec, beforeAudit = () => {}, alternate = otherRate) {
  const purposes = [];
  let composed;
  const send = (content, calls = []) => packet(protocol, content, calls, { stream: false });
  return { purposes, async respond(body) {
    const items = body.messages ?? body.input;
    const tools = (body.tools ?? []).map(tool => (tool.function ?? tool).name);
    if (!purposes.length) {
      purposes.push('answer');
      assert.equal(items.at(-1).content, jointQuestion(spec));
      assert.ok(tools.includes(knowledgeToolName));
      return packet(protocol, scratch, [lookup]);
    }
    if (!composed) {
      purposes.push('knowledge_answer');
      assert.deepEqual(tools, [calculateToolName]);
      composed = composition(spec, pairedKnowledgeEvidence(items, protocol, lookup.id), alternate);
      return spec.noDispatch ? send(composed.draft) : send(scratch, [calculation]);
    }
    assert.deepEqual(tools, []);
    if (!spec.noDispatch && purposes.length === 2) {
      purposes.push('knowledge_answer');
      pairedCalculation(items, calculation, value, display);
      return send(composed.draft);
    }
    purposes.push('audit');
    const material = JSON.parse(items.at(-1).content);
    assert.equal(material.draft, composed.draft);
    assert.deepEqual(material.calculations, spec.noDispatch ? undefined : [calculatorReceipt(calculation, value, display)]);
    await beforeAudit();
    return send(composed.verdict);
  } };
}
