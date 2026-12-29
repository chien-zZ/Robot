import { knowledgeProof, verdictText } from './review-packets.mjs';
import assert from 'node:assert/strict';
import { knowledgeToolName, timeToolName } from '../assistant-tools.mjs';
import { calculateToolName } from '../calculator.mjs';
import { taskPlanName } from '../task-plan.mjs';
import { packet, pairedKnowledgeEvidence } from './knowledge-handoff-fixture.mjs';
import { pairedCalculation } from './web-answer-delivery-provider.mjs';

export const draftMarker = '尚待审核的展签答复';
export const reminderWrites = ['create_reminder', 'cancel_reminder', 'reschedule_reminder'];

export function groundedComposition(question, evidence, lookupOnly) {
  const pattern = lookupOnly ? /栖霞展览的展签安装在入口右侧展板。/u : /栖霞展览每个展区需安装 (\d+) 块展签。/u;
  const passage = evidence.find(({ excerpt }) => pattern.test(excerpt));
  assert.ok(passage, 'The uploaded manual must supply the requested fact');
  const [quote, quantity] = passage.excerpt.match(pattern);
  const proof = { id: passage.id, quote };
  const fact = { fact: lookupOnly ? '展签安装位置' : '每个展区展签数量', status: 'SUPPORTED',
    answer: `${quote}[${proof.id}]`, proof: [proof] };
  const expression = lookupOnly ? question.match(/\d+\*\d+/u)[0] : `${question.match(/(\d+) 个展区/u)[1]}*${quantity}`;
  const operands = lookupOnly ? expression.split('*').map(quote => ({ quote })) : [{ quote: '7 个展区' }, proof];
  return { fact, expression, operands, excerpt: passage.excerpt };
}

export function groundedProgram(protocol, row, checkBeforeAudit) {
  const lookup = { id: `${row.id}-lookup`, name: knowledgeToolName, args: '{}' };
  const send = (text, calls = []) => packet(protocol, text, calls, { stream: false });
  let composition, calculation, draft, requirements;
  return { async respond(body) {
    const { items, tools, content, log } = modelRequest(body, row);
    if (!row.calls.length) {
      log('answer');
      assert.equal(content, row.goal);
      assert.ok(tools.includes(knowledgeToolName));
      return packet(protocol, draftMarker, [lookup], { stream: Boolean(body.stream) });
    }
    if (!composition) {
      log('knowledge_answer');
      const evidence = pairedKnowledgeEvidence(items, protocol, lookup.id);
      row.retrievedExcerpts = evidence.length;
      composition = groundedComposition(row.goal, evidence, row.id === 'G11');
      row.excerpt = composition.excerpt;
      assert.deepEqual(tools, [calculateToolName]);
      calculation = { id: `${row.id}-calculate`, name: calculateToolName, args: JSON.stringify({ expression: composition.expression }) };
      return send(draftMarker, [calculation]);
    }
    if (!draft) {
      log('knowledge_answer');
      const last = items.at(-1);
      const data = JSON.parse(last.output ?? last.content).data;
      pairedCalculation(items, calculation, data.result);
      row.receipt = { callId: calculation.id, ...data };
      const { fact, operands, expression } = composition;
      const answer = `${expression} = ${data.result} [C1]`;
      requirements = [fact, { fact: '计算结果', status: 'SUPPORTED', answer, receipt: 'C1',
        proof: row.id === 'G11' ? [] : fact.proof, operands }];
      draft = `${fact.answer}\n${answer}`;
      return send(draft);
    }
    log('audit');
    const material = JSON.parse(content);
    assert.equal(material.question, row.goal);
    assert.equal(material.draft, draft);
    assert.deepEqual(material.calculations, [{ id: 'C1', args: JSON.parse(calculation.args),
      result: { expression: row.receipt.expression, result: row.receipt.result, rounded: row.receipt.rounded } }]);
    assert.deepEqual(material.evidence, [{ id: composition.fact.proof[0].id, excerpt: row.excerpt }]);
    await checkBeforeAudit();
    return send(JSON.stringify(knowledgeProof({ policy: 'PASS', evidence: 'SUPPORTED', issue: '', sourceIds: [composition.fact.proof[0].id],
      needsSearch: false, query: '', requirements })));
  } };
}

export function reminderProgram(protocol, row, checkBeforeAudit) {
  return { async respond(body) {
    const { tools, content, log } = modelRequest(body, row);
    if (tools.length) {
      log('answer');
      assert.equal(content, row.goal);
      assert.equal(row.id, 'G13', 'The missing time must be detected before a generation request');
      assert.ok([taskPlanName, timeToolName].every(name => tools.includes(name)));
      assert.ok(reminderWrites.every(name => !tools.includes(name)));
      const graph = { goal: row.goal, missing: [], steps: [{ id: 'timing', capability: timeToolName,
        inputs: [], dependsOn: [], goal: '先确认维护事项和提醒日期，再核对本地时间', criterion: '日期、时间和时区经用户确认' }] };
      return packet(protocol, '', [{ id: 'reminder-plan', name: taskPlanName, args: JSON.stringify(graph) }]);
    }
    log('audit');
    const { draft } = JSON.parse(content);
    assert.match(draft, row.id === 'G12' ? /什么时候提醒/u : /任务建议（尚未执行）/u);
    await checkBeforeAudit();
    return packet(protocol, verdictText(), [], { stream: false });
  } };
}

function modelRequest(body, row) {
  const items = body.messages ?? body.input;
  const tools = (body.tools ?? []).map(tool => (tool.function ?? tool).name).filter(Boolean);
  const log = purpose => row.calls.push({ purpose, tools, offsetMs: performance.now() - row.startedMs });
  return { items, tools, content: items.at(-1).content, log };
}
