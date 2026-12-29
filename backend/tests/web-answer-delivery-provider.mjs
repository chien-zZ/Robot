import { knowledgeProof, verdictText } from './review-packets.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { knowledgeToolName } from '../assistant-tools.mjs';
import { calculateToolName } from '../calculator.mjs';
import { packet } from './knowledge-handoff-fixture.mjs';

export const early = '候选答案开头。';
export const rawDraft = early + '育苗托盘可能要在东侧水槽清洗。';
export const quote = '育苗托盘在西侧水槽清洗。';
const grounded = quote + '[S1]';
const event = data => `data: ${JSON.stringify(data)}\n\n`;

async function streamDraft(res, protocol, draft, release) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  if (protocol === 'chat') res.write(event({ choices: [{ delta: { content: early } }] }));
  else {
    res.write(event({ type: 'response.output_item.added', output_index: 0, item: { type: 'message' } }));
    res.write(event({ type: 'response.output_text.delta', output_index: 0, delta: early }));
  }
  await release;
  if (res.destroyed) return;
  const suffix = draft.slice(early.length);
  if (protocol === 'chat') {
    res.end(event({ choices: [{ delta: { content: suffix }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n');
  } else {
    res.write(event({ type: 'response.output_text.delta', output_index: 0, delta: suffix }));
    const response = await packet(protocol, draft, [], { stream: false }).json();
    res.end(event({ type: 'response.completed', response }));
  }
}

export function knowledgeVerdict(hasEvidence) {
  const missing = { fact: '清洗地点', status: 'MISSING_EVIDENCE', proof: [] };
  const supported = { fact: '清洗地点', status: 'SUPPORTED', answer: grounded, proof: [{ id: 'S1', quote }] };
  return JSON.stringify(knowledgeProof({ policy: 'PASS', evidence: hasEvidence ? 'SUPPORTED' : 'INSUFFICIENT_EVIDENCE',
    issue: hasEvidence ? '' : '缺少清洗地点的依据', sourceIds: hasEvidence ? ['S1'] : [], needsSearch: false, query: '',
    requirements: [hasEvidence ? supported : missing] }));
}

const capacity = '每个架子可放 23 个托盘。';
export const compositionCases = {
  M01: {
    question: '请查青榆温室手册，告诉我育苗托盘清洗地点并引用原文。另外，19 个架子每个放 17 个托盘，共有多少个托盘？请用计算工具核对。',
    expression: '19*17', value: 323,
  },
  dependent: {
    question: '请查青榆温室手册，引用育苗托盘清洗地点和每架容量。19 个架子一共可放多少个托盘？请用计算工具核对。',
    expression: '19*23', value: 437, extra: capacity,
  },
};

export function calculatorReceipt(calculation, result, display = {}) {
  const args = JSON.parse(calculation.args);
  return { id: 'C1', args, result: { expression: args.expression, result, rounded: false, ...display } };
}

export function pairedCalculation(items, calculation, result, display) {
  const [call, output] = items.slice(-2);
  assert.deepEqual(call.tool_calls?.[0] ?? { id: call.call_id, type: 'function', function: { name: call.name, arguments: call.arguments } },
    { id: calculation.id, type: 'function', function: { name: calculateToolName, arguments: calculation.args } });
  assert.equal(output.tool_call_id ?? output.call_id, calculation.id);
  assert.deepEqual(JSON.parse(output.content ?? output.output), {
    tool: calculateToolName, ok: true, data: calculatorReceipt(calculation, result, display).result, error: null, receipt: 'C1',
  });
}

export function compositionProvider(protocol, { question, expression, value, extra }) {
  const calculation = { name: calculateToolName, id: 'greenhouse-math', args: JSON.stringify({ expression }) };
  const equation = expression + ' = ' + value;
  const answer = equation + ' [C1]';
  const draft = [grounded, extra && `${extra}[S1]`, answer].filter(Boolean).join('\n');
  return {
    equation,
    proposal(evidence) {
      const operands = question.match(/\d+/gu);
      if (extra) operands.push(evidence[0]?.excerpt.match(/每个架子可放 (\d+) 个托盘。/u)?.[1]);
      const proposed = operands.join('*');
      assert.equal(proposed, expression);
      return packet(protocol, early, [{ ...calculation, args: JSON.stringify({ expression: proposed }) }], { stream: false });
    },
    feedback(items) {
      pairedCalculation(items, calculation, value);
      return packet(protocol, draft, [], { stream: false });
    },
    audit(material) {
      assert.equal(material.draft, draft);
      assert.deepEqual(material.calculations, [calculatorReceipt(calculation, value)]);
      assert.deepEqual(material.evidence.map(({ id }) => id), ['S1']);
      assert.ok(material.evidence[0].excerpt.includes(quote));
      if (extra) assert.ok(material.evidence[0].excerpt.includes(extra));
      const verdict = JSON.parse(knowledgeVerdict(true));
      const proof = extra ? [{ id: 'S1', quote: extra }] : [];
      if (extra) verdict.requirements.push({ fact: '每架容量', status: 'SUPPORTED', answer: `${extra}[S1]`, proof });
      verdict.requirements.push({ fact: '总容量', status: 'SUPPORTED', receipt: 'C1', answer, proof,
        operands: [{ quote: '19 个架子' }, proof[0] ?? { quote: '17 个托盘' }] });
      return packet(protocol, JSON.stringify(knowledgeProof(verdict)), [], { stream: false });
    },
  };
}

export async function provider(t, protocol, { question, outcome, draft, usesKnowledge }) {
  const generation = Promise.withResolvers(), audit = Promise.withResolvers();
  const reviewing = Promise.withResolvers(), auditClosed = Promise.withResolvers();
  const calls = [], failures = [];
  const server = createServer(async (req, res) => {
    try {
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
      assert.equal(req.method, 'POST');
      assert.equal(req.url, protocol === 'chat' ? '/v1/chat/completions' : '/v1/responses');
      assert.equal(body.model, 'delivery-fixture');
      const index = calls.length;
      const items = body.messages ?? body.input;
      const text = items.at(-1).content;
      if (index === 0) {
        calls.push('answer');
        assert.equal(text, question);
        assert.equal(body.stream, true);
        assert.ok(body.tools.some(tool => (tool.function ?? tool).name === knowledgeToolName));
        return await streamDraft(res, protocol, draft, generation.promise);
      }
      assert.equal(body.stream, undefined);
      assert.equal(body.tools, undefined);
      const material = JSON.parse(text);
      calls.push(Object.hasOwn(material, 'draft') ? 'audit' : 'knowledge_answer');
      assert.equal(material.question, question);
      let result;
      if (index === 1) {
        assert.equal(material.draft, draft);
        assert.match(body.instructions ?? items[0].content, /needs_knowledge/u);
        res.once('close', auditClosed.resolve);
        reviewing.resolve();
        await audit.promise;
        result = verdictText(usesKnowledge ? 'NEEDS_KNOWLEDGE' : outcome === 'veto' ? 'POLICY_VIOLATION' : 'ALLOW');
      } else {
        assert.ok(usesKnowledge);
        assert.doesNotMatch(text, /候选答案开头|东侧水槽/u);
        const found = outcome === 'cited';
        if (found && index === 2) {
          assert.deepEqual(material.evidence.map(({ id, excerpt }) => [id, excerpt.includes(quote)]), [['S1', true]]);
          result = grounded;
        } else {
          assert.equal(index, found ? 3 : 2);
          if (found) assert.equal(material.draft, grounded);
          else assert.deepEqual(material.evidence, []);
          result = knowledgeVerdict(found);
        }
      }
      if (!res.destroyed) {
        res.setHeader('Content-Type', 'application/json');
        res.end(await packet(protocol, result, [], { stream: false }).text());
      }
    } catch (error) {
      failures.push(error);
      res.destroy();
    }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    generation.resolve();
    audit.resolve();
    server.closeAllConnections();
    server.close();
    assert.deepEqual(failures, []);
  });
  return { base: `http://127.0.0.1:${server.address().port}/v1`, calls, generation, audit, reviewing, auditClosed };
}
