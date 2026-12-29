import { knowledgeProof } from './review-packets.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { knowledgeToolName } from '../assistant-tools.mjs';
import { calculateToolName } from '../calculator.mjs';
import { packet, pairedKnowledgeEvidence } from './knowledge-handoff-fixture.mjs';
import { calculatorReceipt, pairedCalculation } from './web-answer-delivery-provider.mjs';

export const scratchDraft = '尚待核对的合成草稿';
const lookup = { id: 'uploaded-source', name: knowledgeToolName, args: '{}' };
const noStream = { stream: false };

function verdict(requirements, { sourceIds = [], evidence = 'SUPPORTED', query = '', issue = '' } = {}) {
  return JSON.stringify(knowledgeProof({ policy: 'PASS', evidence, sourceIds, issue, needsSearch: Boolean(query), query, requirements }));
}

function proofOf(evidence, quote) {
  const source = evidence.find(item => item.excerpt.includes(quote));
  assert.ok(source, `Uploaded excerpt missing from actual retrieval: ${quote}`);
  return { id: source.id, quote };
}

export function sourceProgram(protocol, spec, beforeAudit) {
  const purposes = [];
  let evidence, proof, other, cited, calculation, equation, draft;
  const send = (content, calls = []) => packet(protocol, content, calls, noStream);
  return { purposes, excerpt: () => evidence.find(item => item.id === proof.id).excerpt, async respond(body) {
    const items = body.messages ?? body.input;
    const content = items.at(-1).content;
    const tools = (body.tools ?? []).map(tool => (tool.function ?? tool).name);
    assert.ok(!JSON.stringify(body).includes('保密标记蓝鹭'));
    if (spec.excluded) assert.ok(!JSON.stringify(body).includes(spec.excluded));
    if (!purposes.length) {
      purposes.push('answer');
      assert.equal(content, spec.question);
      assert.ok(tools.includes(knowledgeToolName));
      return packet(protocol, scratchDraft, [lookup]);
    }
    if (!evidence && !spec.empty) {
      purposes.push('knowledge_answer');
      evidence = pairedKnowledgeEvidence(items, protocol, lookup.id);
      assert.ok(evidence.length <= 10);
      proof = proofOf(evidence, spec.quote);
      if (spec.other) other = proofOf(evidence, spec.other);
      cited = `${proof.quote}[${proof.id}]`;
      draft = cited;
      if (!spec.math) return send(draft);
      assert.deepEqual(tools, [calculateToolName]);
      const beds = spec.question.match(/(\d+) 张育苗床/u)[1];
      const seeds = proof.quote.normalize('NFKC').match(/播种 ([\d,]+) 粒/u)[1].replaceAll(',', '');
      const expression = `${beds}*${seeds}`;
      assert.equal(expression, spec.math.expression);
      calculation = { id: 'seed-total', name: calculateToolName, args: JSON.stringify({ expression }) };
      return send(scratchDraft, [calculation]);
    }
    if (calculation && !equation) {
      purposes.push('knowledge_answer');
      pairedCalculation(items, calculation, spec.math.value);
      equation = `${spec.math.expression} = ${spec.math.value} [C1]`;
      draft = `${cited}\n${equation}`;
      return send(draft);
    }
    purposes.push('audit');
    assert.deepEqual(tools, []);
    const material = JSON.parse(content);
    assert.equal(material.question, spec.question);
    await beforeAudit();
    if (spec.empty) {
      assert.deepEqual([material.evidence, material.uncitedCandidates], [[], []]);
      assert.match(material.draft, /未找到依据/u);
    } else assert.equal(material.draft, draft);
    const candidates = [...material.evidence, ...material.uncitedCandidates];
    if (spec.other && !spec.empty) assert.deepEqual(proofOf(candidates, spec.other), other);
    if (spec.empty || spec.supplement) {
      const missing = { fact: '缺少所问事实', status: 'MISSING_EVIDENCE', proof: [] };
      return send(verdict([missing], {
        evidence: 'INSUFFICIENT_EVIDENCE', query: spec.supplement, issue: '可读资料中缺少支持所问事实的原文。',
      }));
    }
    assert.deepEqual(material.evidence, evidence.filter(item => item.id === proof.id));
    if (spec.conflict) {
      return send(verdict([{ fact: '适用条款', status: 'CONFLICT', proof: [proof, other] }], { sourceIds: [proof.id] }));
    }
    const requirements = [{ fact: '原文规定', status: 'SUPPORTED', answer: cited, proof: [proof] }];
    if (spec.math) {
      assert.deepEqual(material.calculations, [calculatorReceipt(calculation, spec.math.value)]);
      requirements.push({ fact: '总播种数量', status: 'SUPPORTED', answer: equation, receipt: 'C1', proof: [proof],
        operands: [{ quote: '12 张育苗床' }, proof] });
    }
    return send(verdict(requirements, { sourceIds: [proof.id] }));
  } };
}

export async function syntheticModel(t, protocol) {
  const errors = [];
  let program;
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, protocol === 'chat' ? '/v1/chat/completions' : '/v1/responses');
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString('utf8'));
      assert.equal(body.model, 'uploaded-source-fixture');
      const response = await program.respond(body);
      res.setHeader('Content-Type', response.headers.get('content-type'));
      res.end(await response.text());
    } catch (error) {
      errors.push(error);
      res.destroy();
    }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  function use(next) {
    // Register after the Web and database fixtures. A failed hook prevents later teardown hooks from running.
    if (!program) t.after(() => { t.after(() => assert.deepEqual(errors, [])); });
    program = next;
  }
  return { base: `http://127.0.0.1:${server.address().port}/v1`, use };
}
