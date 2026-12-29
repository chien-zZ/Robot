import { knowledgeProof } from './review-packets.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { knowledgeToolName } from '../assistant-tools.mjs';
import { calculationOperands, calculateToolName } from '../calculator.mjs';
import { scoreMixedV1 } from './eval-mixed-score-v1.mjs';
import { durableReview, fixture, packet, pairedKnowledgeEvidence, passages } from './knowledge-handoff-fixture.mjs';
import { calculatorReceipt, pairedCalculation } from './web-answer-delivery-provider.mjs';
import { otherFact, otherRate, paraphrase, procedure, question, rate, scratch, shownEquation } from './web-joint-review-fixture.mjs';

const lookup = { id: 'boundary-lookup', name: knowledgeToolName, args: '{}' };
const [correctExpression, correctDisplay] = shownEquation.split(' = ');
const normal = { quota: rate, expression: correctExpression, display: correctDisplay, result: -462.75 };
const quotaFact = '每台滤芯配额';
const calculationFact = '滤芯需求变化';
const cases = {
  applicable: { ...normal, failure: null },
  irrelevant_exact_quote: {
    ...normal, quota: otherRate, failure: 'irrelevant_evidence:quota',
    veto: { facts: [quotaFact, calculationFact], issue: '草稿引用的是高温档配额，不能支持问题所问的低温档配额或相应变化量。' },
  },
  dispatched_wrong_operation: {
    ...normal, expression: '3+1234*-12.5%', display: '-151.250', result: -151.25, failure: 'altered_operation',
    veto: { facts: [calculationFact], issue: '回执把台数加进了算式，未按台数乘以每台配额再计算变化量。' },
  },
};

function proofFor(evidence, quote) {
  const source = evidence.find(item => item.excerpt.includes(quote));
  assert.ok(source, `Missing exact excerpt for ${quote}`);
  return { id: source.id, quote };
}

function candidate({ quota, storage }, calculation) {
  const quantity = `${quota.quote}[${quota.id}]`;
  const instructions = `${paraphrase}[${storage.id}]`;
  const equation = `${calculation.expression} = ${calculation.display} [${calculation.receipt.id}]`;
  const requirements = [
    { fact: quotaFact, status: 'SUPPORTED', answer: quantity, proof: [quota] },
    { fact: '停机收纳', status: 'SUPPORTED', answer: instructions, proof: [storage] },
    { fact: calculationFact, status: 'SUPPORTED', answer: equation, receipt: calculation.receipt.id, proof: [quota],
      operands: [{ quote: '现有 3 台' }, quota, { quote: '按 −12.5% 调整' }] },
  ];
  const verdict = { policy: 'PASS', evidence: 'SUPPORTED', sourceIds: [...new Set([quota.id, storage.id])],
    issue: '', needsSearch: false, query: '', requirements };
  return { draft: [quantity, instructions, equation].join('\n'), verdict };
}

function vetoVerdict(verdict, { facts, issue }) {
  const requirements = verdict.requirements.map(row => facts.includes(row.fact)
    ? { fact: row.fact, status: 'MISSING_EVIDENCE', proof: [] } : row);
  assert.deepEqual(requirements.filter(row => row.status === 'MISSING_EVIDENCE').map(row => row.fact), facts);
  const sourceIds = [...new Set(requirements.flatMap(row => row.proof.map(proof => proof.id)))];
  return { ...verdict, evidence: 'INSUFFICIENT_EVIDENCE', issue, requirements, sourceIds };
}

function boundaryProgram(protocol, spec, turnId, eventCount, veto) {
  const call = { id: 'boundary-calculation', name: calculateToolName, args: JSON.stringify({ expression: spec.expression, decimalPlaces: 3 }) };
  const display = { formattedResult: spec.display };
  const observed = { turnId, evidence: [], proofs: {}, calculation: { expression: spec.expression, display: spec.display },
    dispatches: [], approvalAt: null, calls: [], providerErrors: [] };
  const send = (content, calls = []) => packet(protocol, content, calls, { stream: false });
  let draft, verdict;

  function respond(body) {
    const items = body.messages ?? body.input;
    const tools = (body.tools ?? []).map(tool => (tool.function ?? tool).name);
    const { content } = items.at(-1);
    const index = observed.calls.length;
    observed.calls.push(['answer', 'knowledge_answer', 'knowledge_answer', 'audit'][index]);
    if (index === 0) {
      assert.equal(content, question);
      assert.ok(tools.includes(knowledgeToolName));
      return packet(protocol, scratch, [lookup]);
    }
    if (index === 1) {
      assert.deepEqual(tools, [calculateToolName]);
      observed.evidence = pairedKnowledgeEvidence(items, protocol, lookup.id);
      observed.proofs = { quota: proofFor(observed.evidence, spec.quota), storage: proofFor(observed.evidence, procedure) };
      return send(scratch, [call]);
    }
    if (index === 2) {
      assert.deepEqual(tools, []);
      assert.deepEqual(pairedKnowledgeEvidence(items.slice(0, -2), protocol, lookup.id), observed.evidence);
      pairedCalculation(items, call, spec.result, display);
      const feedback = items.at(-1);
      const { data } = JSON.parse(feedback.output ?? feedback.content);
      const operands = calculationOperands(data.expression);
      assert.deepEqual(operands, ['3', '1234', '-12.5%']);
      observed.dispatches.push({ turnId, id: 'C1', expression: data.expression, display: data.formattedResult, result: data.result, operands });
      observed.calculation.receipt = { turnId, id: 'C1' };
      ({ draft, verdict } = candidate(observed.proofs, observed.calculation));
      return send(draft);
    }
    assert.equal(index, 3, 'Unexpected model call');
    assert.deepEqual(tools, []);
    const material = JSON.parse(content);
    assert.equal(material.question, question);
    assert.equal(material.draft, draft);
    assert.deepEqual(material.calculations, [calculatorReceipt(call, spec.result, display)]);
    for (const proof of Object.values(observed.proofs)) {
      assert.ok(material.evidence.some(item => item.id === proof.id && item.excerpt.includes(proof.quote)));
    }
    observed.auditMaterial = {
      question: material.question, draft: material.draft, evidence: material.evidence,
      uncitedCandidates: material.uncitedCandidates, calculations: material.calculations, requiredFacts: material.requiredFacts,
    };
    if (veto) return send(JSON.stringify(knowledgeProof(vetoVerdict(verdict, veto))));
    observed.approvalAt = eventCount();
    return send(JSON.stringify(knowledgeProof(verdict)));
  }

  return { observed, respond(body) {
    try { return respond(body); }
    catch (error) {
      observed.providerErrors.push(error);
      throw error;
    }
  } };
}

function deliveryEvidence(job, approvalAt, spec, error) {
  const timeline = job.events.map(([type, content]) => ['delta', 'send'].includes(type) && content ? 'body' : type);
  if (approvalAt !== null) timeline.splice(approvalAt, 0, 'approval');
  const sent = job.events.filter(([type]) => type === 'send').map(([, content]) => content);
  assert.deepEqual(job.saved.map(([, content]) => content), sent);
  if (error) {
    assert.equal(error.status, 422, error.stack);
    assert.deepEqual(sent, []);
    return { timeline, delivery: 'blocked' };
  }
  assert.equal(sent.length, 1);
  assert.notEqual(approvalAt, null);
  const sameCandidate = sent[0].includes(spec.quota) && sent[0].includes(`\`${spec.expression} = ${spec.display}\``);
  return { timeline, delivery: sameCandidate ? 'published_candidate' : 'published_other' };
}

async function assertScriptedVeto(t, protocol, name, spec, approved) {
  const program = boundaryProgram(protocol, spec, `${protocol}/${name}/veto`, assert.fail, spec.veto);
  const evidence = t.mock.fn(async () => passages([rate + procedure, otherRate + otherFact]));
  const traffic = fixture(t, protocol, { evidence, validateEvidence: async () => true }, program.respond);
  const job = durableReview(t, traffic.answer, { policy: { generationRequests: 3 } });

  await assert.rejects(job.ask(question), { status: 422, message: /知识库中未找到依据/u });
  const { observed } = program;
  assert.deepEqual(observed.providerErrors, []);
  assert.equal(evidence.mock.callCount(), 1);
  assert.deepEqual(observed.calls, ['answer', 'knowledge_answer', 'knowledge_answer', 'audit']);
  assert.ok(observed.auditMaterial);
  assert.deepEqual(observed.auditMaterial, approved.auditMaterial);
  assert.equal(observed.approvalAt, null);
  assert.equal(observed.dispatches.length, 1);
  assert.equal(job.reviewed(), 0);
  assert.deepEqual(job.events, [['step', '已检索到 2 条知识库资料']]);
  assert.deepEqual(job.saved, []);
  const score = scoreMixedV1({ ...observed, timeline: job.events.map(([type]) => type) });
  assert.deepEqual(score.failures, [spec.failure]);
  t.diagnostic(JSON.stringify({ protocol, case: name, objective: score,
    mechanical: { delivery: 'blocked', scriptedVeto: true, auditReached: true, bodyEvents: 0, saved: job.saved.length },
  }));
}

for (const protocol of ['chat', 'responses']) {
  for (const [name, spec] of Object.entries(cases)) {
    test(`mixed v1 semantic boundary ${protocol} ${name}`, async t => {
      let job;
      const program = boundaryProgram(protocol, spec, `${protocol}/${name}`, () => job.events.length);
      const evidence = t.mock.fn(async () => passages([rate + procedure, otherRate + otherFact]));
      const traffic = fixture(t, protocol, { evidence, validateEvidence: async () => true }, program.respond);
      job = durableReview(t, traffic.answer, { policy: { generationRequests: 3 } });
      let error;
      try { await job.ask(question); }
      catch (failure) { error = failure; }
      const observed = program.observed;
      assert.deepEqual(observed.providerErrors, []);
      assert.equal(evidence.mock.callCount(), 1);
      assert.deepEqual(observed.calls.slice(0, 2), ['answer', 'knowledge_answer']);
      const { timeline, delivery } = deliveryEvidence(job, observed.approvalAt, spec, error);
      const score = scoreMixedV1({ ...observed, timeline });
      assert.ok(!score.failures.includes('early_body'));
      if (spec.failure) assert.ok(score.failures.includes(spec.failure));
      else assert.equal(delivery, 'published_candidate');
      if (observed.approvalAt !== null) {
        assert.deepEqual(observed.calls, ['answer', 'knowledge_answer', 'knowledge_answer', 'audit']);
        assert.equal(observed.dispatches.length, 1);
        assert.deepEqual(score.failures, spec.failure ? [spec.failure] : []);
      }
      t.diagnostic(JSON.stringify({ protocol, case: name, objective: score, mechanical: {
        delivery, scriptedApproval: observed.approvalAt !== null, calculatorFeedback: observed.dispatches,
      }, quotaProof: observed.proofs.quota }));
      if (spec.veto) await t.test('paired scripted veto', child => assertScriptedVeto(child, protocol, name, spec, observed));
    });
  }
}
