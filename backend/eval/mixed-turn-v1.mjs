import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { knowledgeToolName } from '../assistant-tools.mjs';
import { calculateToolName } from '../calculator.mjs';
import { tokenFields } from '../model-execution.mjs';
import { packet, pairedKnowledgeEvidence } from '../tests/knowledge-handoff-fixture.mjs';
import { frames, root, snapshot } from '../tests/web-answer-delivery-fixture.mjs';
import { compositionProvider, early, quote } from '../tests/web-answer-delivery-provider.mjs';
import { finishedTrace } from '../tests/web-lifecycle-fixture.mjs';

const lookup = { id: 'mixed-v1-lookup', name: knowledgeToolName, args: '{}' };
const purposes = ['answer', 'knowledge_answer', 'knowledge_answer', 'audit'];
const progressFields = new Set(['id', 'kind', 'status', 'durationMs', 'displayHint', 'displayLabel', 'failureReason', 'failureLabel']);

function programFor(protocol, spec, beforeAudit) {
  const composition = compositionProvider(protocol, spec);
  const calls = [];
  let evidence, receipt, auditProbeMs;
  return {
    calls,
    result: () => ({ evidence, receipt, auditProbeMs }),
    async respond(body) {
      const index = calls.length;
      assert.ok(index < purposes.length, 'Unexpected loopback model call');
      calls.push(purposes[index]);
      const items = body.messages ?? body.input;
      const tools = (body.tools ?? []).map(tool => (tool.function ?? tool).name);
      const { content } = items.at(-1);
      if (index === 0) {
        assert.equal(content, spec.question);
        assert.ok(tools.includes(knowledgeToolName));
        return packet(protocol, early, [lookup]);
      }
      assert.doesNotMatch(JSON.stringify(body), /候选答案开头/u);
      if (index === 1) {
        assert.deepEqual(tools, [calculateToolName]);
        evidence = pairedKnowledgeEvidence(items, protocol, lookup.id);
        assert.deepEqual(evidence.map(item => item.id), ['S1']);
        assert.ok(evidence[0].excerpt.includes(quote));
        return composition.proposal(evidence);
      }
      assert.deepEqual(tools, []);
      if (index === 2) {
        assert.deepEqual(pairedKnowledgeEvidence(items.slice(0, -2), protocol, lookup.id), evidence);
        return composition.feedback(items);
      }
      const material = JSON.parse(content);
      assert.equal(material.question, spec.question);
      assert.deepEqual(material.evidence, evidence);
      const verdict = composition.audit(material);
      const start = performance.now();
      await beforeAudit();
      auditProbeMs = performance.now() - start;
      [receipt] = material.calculations;
      return verdict;
    },
  };
}

async function assertUnpublished(f, path) {
  const { request } = await snapshot(f, path);
  assert.deepEqual([request.status, request.answer], ['running', null]);
  const { history, requests } = await snapshot(f, `${root}/history?lifecycle=durable&threadId=${request.threadId}`);
  assert.deepEqual(history, []);
  assert.deepEqual(requests.map(({ id, status, answer }) => [id, status, answer]), [[request.id, 'running', null]]);
}

async function readTurn(f, id, question, program, hidden) {
  const body = { lifecycle: 'durable', requestId: id, question };
  const signal = AbortSignal.timeout(30_000);
  const start = performance.now();
  const stream = frames(await f.http(root, { body, progress: true, signal }));
  const progress = [];
  let threadId, answer, firstProgressMs, approvedBodyMs;
  for await (const frame of stream) {
    const atMs = performance.now() - start;
    assert.equal(answer, undefined, 'Unexpected frame after approved body');
    if (!threadId) {
      assert.match(frame.threadId ?? '', /^[0-9a-f-]{36}$/u);
      assert.deepEqual(frame, { type: 'start', id, threadId: frame.threadId });
      threadId = frame.threadId;
    } else if (frame.type === 'progress') {
      assert.doesNotMatch(JSON.stringify(frame), hidden);
      assert.ok(Object.keys(frame).every(key => ['type', 'attempt', 'step'].includes(key)));
      assert.ok(Object.keys(frame.step).every(key => progressFields.has(key)), 'Unexpected field in progress');
      firstProgressMs ??= atMs;
      progress.push({ atMs, ...frame.step });
    } else {
      assert.equal(frame.type, 'done', JSON.stringify(frame));
      assert.deepEqual(Object.keys(frame).sort(), ['answer', 'type']);
      assert.ok(program.result().receipt, 'Body arrived before audit completed');
      assert.ok(typeof frame.answer === 'string' && frame.answer.length);
      answer = frame.answer;
      approvedBodyMs = atMs;
    }
  }
  const totalMs = performance.now() - start;
  assert.ok(firstProgressMs >= 0 && approvedBodyMs >= firstProgressMs && totalMs >= approvedBodyMs);
  for (const kind of ['retrieval', 'review', 'local_tool']) {
    assert.ok(progress.some(step => step.kind === kind && step.status === 'completed' &&
      (kind !== 'local_tool' || step.displayHint === 'math')), `Missing completed ${kind} progress`);
  }
  return { threadId, answer, progress, timings: { firstProgressMs, approvedBodyMs, totalMs } };
}

async function verifyDelivery(f, path, id, turn, spec, documentId, excerpt) {
  const { request } = await snapshot(f, path);
  assert.deepEqual([request.status, request.threadId, request.answer], ['completed', turn.threadId, turn.answer]);
  const { history } = await snapshot(f, `${root}/history?threadId=${turn.threadId}`);
  assert.deepEqual(history, [{ question: spec.question, reply: turn.answer }]);
  const { rows } = await f.pool.query('SELECT reply FROM conversation_turns WHERE web_request_id=$1', [id]);
  assert.deepEqual(rows, [{ reply: turn.answer }]);
  const [body, links, ...extra] = turn.answer.split('\n\n资料来源\n');
  const lines = [quote + '[1]', spec.extra && spec.extra + '[1]', '`' + spec.expression + ' = ' + spec.value + '`'];
  assert.equal(body, lines.filter(Boolean).join('\n'));
  assert.deepEqual(extra, []);
  const citations = [...(links ?? '').matchAll(/\]\((https?:\/\/[^)]+)\)/gu)];
  assert.equal(citations.length, 1);
  const link = new URL(citations[0][1]);
  assert.equal(link.origin, f.origin);
  const doc = link.searchParams.get('citation');
  assert.equal(doc, documentId + ':1');
  assert.ok(link.searchParams.has('start') && link.searchParams.has('end'));
  const start = Number(link.searchParams.get('start')), end = Number(link.searchParams.get('end'));
  const { text } = await snapshot(f, root + link.search);
  assert.ok(Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && start < end && end <= text.length);
  assert.equal(text.slice(start, end), excerpt);
  assert.equal((await f.http(root + link.search, { cookie: '' })).status, 401);
  return { body, citation: { documentId, ordinal: 1, start, end, excerpt } };
}

function measured(value, label) {
  assert.ok(Number.isFinite(value) && value >= 0, `Missing or invalid ${label}: ${value}`);
  return value;
}

async function traceMetrics(pool, id, protocol, calls, budget, toolPolicy) {
  const { id: traceId, events, execution, truncated } = await finishedTrace(pool, id);
  assert.equal(truncated || execution.attemptsTruncated, false);
  const at = stage => events.filter(event => event.stage === stage);
  assert.deepEqual(calls, purposes);
  assert.deepEqual(at('model.request').map(event => event.detail.purpose), calls);
  assert.deepEqual(execution.attempts.map(item => [item.purpose, item.protocol, item.protocolFallback, item.status]),
    calls.map(purpose => [purpose, protocol, false, 'received']));
  for (const item of execution.attempts) {
    measured(item.ms, item.purpose);
    for (const key of [...tokenFields, 'costUsd', 'estimatedCostCny']) assert.equal(item[key], null, key);
  }
  assert.deepEqual(at('audit').map(event => event.status), ['SUPPORTED']);
  const stages = stage => at(stage).map(({ id: eventId, at, status, detail }) => ({
    eventId, at, status, ...detail, ms: measured(detail.ms, stage),
  }));
  const retrieval = stages('knowledge.retrieval');
  assert.deepEqual(retrieval.map(e => [e.route, e.source, e.status, e.count]), [['handoff', 'initial', 'matched', 1]]);
  const validation = stages('knowledge.validation');
  // The calculator performs its own authority check before tool execution.
  const checks = [['dispatch', 'knowledge_answer'], ['dispatch', null], ['dispatch', 'knowledge_answer'], ['dispatch', 'audit'],
    ['post_review', null], ['save', null], ['delivery', null]];
  assert.deepEqual(validation.map(e => [e.phase, e.purpose ?? null, e.status, e.count]),
    checks.map(([phase, purpose]) => [phase, purpose, 'valid', 1]));
  const review = stages('reply.review');
  assert.deepEqual(review.map(event => event.status), ['completed']);
  const toolResults = at('tool.result');
  assert.deepEqual(toolResults.map(e => [e.tool, e.status, e.detail.admission]),
    [knowledgeToolName, calculateToolName].map(tool => [tool, 'ok', 'dispatched']));
  const calculator = toolResults.filter(e => e.tool === calculateToolName).map(({ id: eventId, detail }) => ({
    eventId, ms: measured(detail.ms, calculateToolName), admission: detail.admission,
  }));
  const { rows: toolCharges } = await pool.query(`SELECT id AS "eventId", tool, (detail::jsonb->>'dispatches')::int AS dispatches
    FROM event WHERE trace_id=$1 AND stage='tool.guard' AND status='dispatched' ORDER BY seq`, [traceId]);
  assert.deepEqual(toolCharges.map(({ tool, dispatches }) => [tool, dispatches]), [[knowledgeToolName, 1], [calculateToolName, 2]]);
  assert.equal(at('model.budget').length, 0, 'Unexpected model budget exhaustion');
  const modelCallsByPurpose = Object.fromEntries(Object.entries(execution.purposes).map(([purpose, value]) => [purpose, value.attempts]));
  assert.deepEqual(budget, { model_calls: calls.length, model_limit: 3 });
  return { traceId, modelCallsByPurpose, modelAttempts: execution.attempts, retrieval, validation, review,
    calculatorExecutions: calculator.length, calculator, budget: {
      modelCalls: execution.attempts.length, generationUsed: execution.stages.generation.attempts, reviewUsed: execution.stages.review.attempts,
      generationLimit: budget.model_limit, toolDispatches: toolCharges.at(-1).dispatches, toolLimit: toolPolicy.toolDispatches, toolCharges,
    } };
}

export async function measure(f, model, protocol, spec, documentId, budgetSnapshot) {
  const requestId = randomUUID();
  const path = `${root}/requests/${requestId}`;
  const program = programFor(protocol, spec, () => assertUnpublished(f, path));
  model.use(program);
  const hidden = /候选答案开头|西侧水槽|\[(?:S|C)\d+\]|\d+\*\d+/u;
  const { threadId, answer, progress, timings } = await readTurn(f, requestId, spec.question, program, hidden);
  const { evidence, receipt, auditProbeMs } = program.result();
  const delivered = await verifyDelivery(f, path, requestId, { threadId, answer }, spec, documentId, evidence[0].excerpt);
  const { modelBudget, toolPolicy } = budgetSnapshot();
  const trace = await traceMetrics(f.pool, requestId, protocol, program.calls, modelBudget, toolPolicy);
  return { requestId, threadId, protocol, ...delivered, receipt, timings: { ...timings, auditProbeMs }, progress, ...trace };
}
