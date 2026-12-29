import { knowledgeProof } from './review-packets.mjs';
import assert from 'node:assert/strict';
import { knowledgeToolName } from '../assistant-tools.mjs';
import { calculateToolName } from '../calculator.mjs';
import { packet, pairedKnowledgeEvidence } from './knowledge-handoff-fixture.mjs';
import { calculatorReceipt } from './web-answer-delivery-provider.mjs';

export const transferDraft = '待审混合答复';
const lookup = { id: 'transfer-lookup', name: knowledgeToolName, args: '{}' };
const derived = {
  title: '北汀录音档案保存规程',
  quote: '北汀录音档案每批分配 ２．７５ GB 空间。',
  question: '请查北汀录音档案保存规程，引用每批分配的空间，并用计算工具算 46 批需用多少 GB。',
  arithmetic: [{ expression: '(２．７５) × 46', result: 126.5, formattedResult: '126.50', operands: [null, '46 批'] }],
};
const independent = {
  title: '砚溪陶艺工作室窑具收纳手册',
  quote: '砚溪陶艺工作室的窑具存放在釉料间外的下层柜。',
  question: '请查砚溪陶艺工作室窑具收纳手册并引用存放位置。再独立用计算工具核对 58*24 以及 93-17。',
  arithmetic: [
    { expression: '24*58', result: 1392, operands: ['24', '58'] },
    { expression: '93-17', result: 76, operands: ['93', '17'] },
  ],
};
export const transferCases = { derived, independent };

function prepareCalls(arithmetic) {
  return arithmetic.map(({ expression, formattedResult }, index) => ({
    id: `transfer-math-${index}`, name: calculateToolName,
    args: JSON.stringify({ expression, ...(formattedResult && { decimalPlaces: 2 }) }),
  }));
}

function mathProof(items, calls, arithmetic, proof) {
  return calls.map((call, index) => {
    const { expression, result, formattedResult, operands } = arithmetic[index];
    const math = items.find(item => (item.tool_call_id ?? item.call_id) === call.id &&
      (item.role === 'tool' || item.type === 'function_call_output'));
    assert.ok(math, 'Current calculator response must be paired with its call');
    const wire = JSON.parse(math.output ?? math.content);
    const receipt = `C${index + 1}`;
    const trusted = { ...calculatorReceipt(call, result, formattedResult ? { formattedResult } : {}), id: receipt };
    assert.deepEqual(wire, { tool: calculateToolName, ok: true, data: trusted.result, error: null, receipt });
    const answer = `${expression} = ${formattedResult ?? result} [${wire.receipt}]`;
    const requirement = { fact: `运算结果 ${index + 1}`, status: 'SUPPORTED', answer, receipt: wire.receipt,
      operands: operands.map(quote => quote ? { quote } : proof), proof: operands.includes(null) ? [proof] : [] };
    return { trusted, requirement };
  });
}

export function transferProgram(protocol, spec, options = {}) {
  const { omitted, noEvidence, beforeAudit } = options;
  const calls = prepareCalls(spec.arithmetic);
  const purposes = [];
  const send = (content, tools = [], stream = false) => packet(protocol, content, tools, { stream });
  let proof, excerpts, draft, requirements, calculations;
  return { purposes, excerpt: () => excerpts?.find(item => item.id === proof.id)?.excerpt, async respond(body) {
    const items = body.messages ?? body.input;
    const tools = (body.tools ?? []).map(item => (item.function ?? item).name);
    const content = items.at(-1).content;
    if (!purposes.length) {
      purposes.push('answer');
      assert.equal(content, spec.question);
      assert.ok(tools.includes(knowledgeToolName));
      return send(transferDraft, [lookup], Boolean(body.stream));
    }
    if (!proof && !noEvidence) {
      purposes.push('knowledge_answer');
      excerpts = pairedKnowledgeEvidence(items, protocol, lookup.id);
      const found = excerpts.find(item => item.excerpt.includes(spec.quote));
      assert.ok(found, 'The uploaded passage must be available');
      proof = { id: found.id, quote: spec.quote };
      assert.deepEqual(tools, options.limited ? [] : [calculateToolName]);
      const fact = { fact: '手册原文', status: 'SUPPORTED', answer: `${spec.quote}[${proof.id}]`, proof: [proof] };
      requirements = [fact];
      if (!omitted) return send(transferDraft, calls);
      draft = fact.answer;
      requirements.push({ fact: '运算结果', status: 'MISSING_EVIDENCE', proof: [] });
      return send(draft);
    }
    assert.deepEqual(tools, []);
    if (!draft && !noEvidence) {
      purposes.push('knowledge_answer');
      const verified = mathProof(items, calls, spec.arithmetic, proof);
      calculations = verified.map(row => row.trusted);
      const equations = verified.map(row => row.requirement);
      // Deliver and review the equations in an order different from provider call order.
      requirements = [...requirements, ...equations.reverse()];
      draft = requirements.map(row => row.answer).join('\n');
      return send(draft);
    }
    purposes.push('audit');
    const material = JSON.parse(content);
    assert.match(body.instructions ?? items[0].content, /缺少实际回执时，该项填 MISSING_EVIDENCE/u);
    assert.equal(material.question, spec.question);
    assert.deepEqual(material.calculations, calculations);
    assert.deepEqual(material.evidence, noEvidence ? [] : excerpts.filter(item => item.id === proof.id));
    if (noEvidence) assert.deepEqual(material.uncitedCandidates, []);
    else assert.equal(material.draft, draft);
    await beforeAudit?.();
    return send(JSON.stringify(knowledgeProof({ policy: 'PASS', evidence: omitted || noEvidence ? 'INSUFFICIENT_EVIDENCE' : 'SUPPORTED',
      sourceIds: noEvidence ? [] : [proof.id], issue: omitted || noEvidence ? '缺少必要依据。' : '', needsSearch: false, query: '',
      requirements: noEvidence ? [{ fact: '手册原文', status: 'MISSING_EVIDENCE', proof: [] }] : requirements })));
  } };
}
