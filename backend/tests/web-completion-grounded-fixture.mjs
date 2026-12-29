import { deliveryPacket, findings } from './review-packets.mjs';
import assert from 'node:assert/strict';
import { transferCases } from './f3c-mixed-fixture.mjs';
import { packet, pairedKnowledgeEvidence } from './knowledge-handoff-fixture.mjs';
import { emitCall, marker } from './web-completion-fixture.mjs';

export function groundedProgram(protocol, { skipped = false, markerFree = false } = {}) {
  const calls = [];
  const { question, quote, arithmetic: [calculation] } = transferCases.derived;
  const spans = ['引用每批分配的空间', '算 46 批需用多少 GB'];
  const items = [{ span: spans[0], tool: 'consult_knowledge', dependsOn: [], criterion: '引用空间配额', resultPath: ['evidence', 0, 'excerpt'] },
    { span: spans[1], tool: 'calculate', dependsOn: [0], criterion: '交付总空间', resultPath: ['formattedResult'] }];
  const args = { expression: calculation.expression, decimalPlaces: 2 };
  const lookup = emitCall('consult_knowledge', {});
  let excerpt, draft;
  function report(receipts, cited) {
    const [source, math] = receipts;
    const rows = [source ? { ...items[0], status: 'verified', quote: cited, proof: source.id, args: {}, path: items[0].resultPath }
      : { ...items[0], status: 'missing', args: {} }];
    rows.push(math ? { ...items[1], status: 'verified', quote: draft.split('\n')[1], proof: math.id, args, path: items[1].resultPath }
      : { ...items[1], status: 'missing', args });
    return { policy: 'pass', items: rows };
  }
  return { calls, async handle(body, beforeCheck) {
    const wire = body.messages ?? body.input;
    const send = (text, tools) => packet(protocol, text, tools, { stream: Boolean(body.stream) });
    if (!calls.length) {
      calls.push('initial');
      if (markerFree) return skipped ? send('我可以帮你核对。') : send('', [lookup]);
      return skipped ? send(marker(items) + '\n' + '已处理。') : send(marker(items), [lookup]);
    }
    if (!excerpt && !skipped) {
      calls.push('grounded_draft');
      [excerpt] = pairedKnowledgeEvidence(wire, protocol, lookup.id);
      return send(`${quote}[${excerpt.id}]`);
    }
    const material = JSON.parse(wire.at(-1).content);
    const cited = excerpt && `${quote}[${excerpt.id}]`;
    if (material.executionRequest) { calls.push('repair_intent'); return send('EXECUTE'); }
    if (material.completionGoal && material.missing) {
      calls.push('repair');
      const receipt = material.receipts.find(({ tool }) => tool === 'calculate');
      assert.deepEqual(receipt.args, args);
      draft = `${cited}\n${args.expression} = ${receipt.data.formattedResult} [${receipt.receipt}]`;
      return send(draft);
    }
    if (material.completionGoal) {
      calls.push('verify');
      await beforeCheck?.();
      assert.equal(material.completionGoal, question);
      return send(JSON.stringify(report(material.receipts, cited)));
    }
    if (markerFree && !draft && !calls.includes('incomplete_audit')) {
      calls.push('incomplete_audit');
      assert.ok(items.every(({ tool }) => material.completionScope.capabilities.some(capability => capability.name === tool)));
      const completion = report(material.completionScope.receipts, cited);
      if (skipped) return send(JSON.stringify({ ...findings('INCOMPLETE_TASK'), completion }));
      return send(JSON.stringify({ review: findings('INCOMPLETE_TASK', [excerpt.id]),
        policy: 'PASS', evidence: 'INSUFFICIENT_EVIDENCE', sourceIds: [excerpt.id],
        requirements: [{ fact: '每批空间', status: 'SUPPORTED', answer: cited, proof: [{ id: excerpt.id, quote }] }],
        issue: '缺少运算。', needsSearch: false, query: '', completion }));
    }
    if (skipped) { calls.push('audit'); return send(deliveryPacket(material)); }
    calls.push('joint_audit');
    assert.equal(material.draft, draft);
    const proof = { id: excerpt.id, quote };
    return send(JSON.stringify({ review: findings('ALLOW', [excerpt.id, 'C1']),
      policy: 'PASS', evidence: 'SUPPORTED', sourceIds: [excerpt.id], needsSearch: false, query: '', issue: '',
      requirements: [{ fact: '每批空间', status: 'SUPPORTED', answer: cited, proof: [proof] },
        { fact: '总量', status: 'SUPPORTED', answer: draft.split('\n')[1], receipt: 'C1', proof: [proof], operands: [proof, { quote: '46 批' }] }],
    }));
  } };
}
