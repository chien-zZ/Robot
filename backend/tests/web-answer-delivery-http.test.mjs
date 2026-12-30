import { findings, verdictText } from './review-packets.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { knowledgeToolName } from '../assistant-tools.mjs';
import { responder } from '../reply.mjs';
import { safetyNotice } from '../web-stream.mjs';
import { adminLogin, loginCookie } from './account-fixtures.mjs';
import { modelConnections } from './model-connection-fixture.mjs';
import { packet, pairedKnowledgeEvidence } from './knowledge-handoff-fixture.mjs';
import { finishedTrace, fixture, holdTraceWrite } from './web-lifecycle-fixture.mjs';
import { compositionCases, compositionProvider, early, knowledgeVerdict, provider, quote, rawDraft } from './web-answer-delivery-provider.mjs';

import {
  assertUnpublished, draftMarkers, frames, observeAutomaticWrites, root, scopedKnowledge, snapshot, terminalFrames, uploadManual,
} from './web-answer-delivery-fixture.mjs';
import { checkCompositionRejections, checkGroupedComposition } from './web-composition-rejection-http.mjs';

async function runningStep(stream, kind) {
  for (;;) {
    const { value: frame, done } = await stream.next();
    assert.equal(done, false, `missing running ${kind} progress`);
    assert.equal(frame.type, 'progress');
    assert.doesNotMatch(JSON.stringify(frame), draftMarkers);
    if (frame.step.kind === kind && frame.step.status === 'running') return frame;
  }
}

async function stillPrivate(f, path, history, id) {
  const { request } = await snapshot(f, path);
  assert.deepEqual([request.id, request.status, request.answer], [id, 'running', null]);
  const saved = await snapshot(f, history);
  assert.deepEqual(saved.requests.map(item => [item.id, item.status, item.answer]), [[id, 'running', null]]);
  assert.deepEqual(saved.history, []);
  assert.doesNotMatch(JSON.stringify([request, saved]), draftMarkers);
}

async function revokeCredentials(f) {
  const newPassword = 'Synthetic-Delivery2!';
  const response = await f.http('/api/me/password', { body: { currentPassword: adminLogin.password, newPassword } });
  assert.equal(response.status, 200);
  return loginCookie(f.origin, { ...adminLogin, password: newPassword });
}

async function assertCompleted(f, { request, terminal, legacy, saved, question, draft, documentId }) {
  assert.equal(request.status, 'completed');
  assert.deepEqual(terminal, [{ type: 'done', answer: request.answer }]);
  assert.deepEqual(legacy.history, [{ question, reply: request.answer }]);
  if (!documentId) {
    assert.equal(request.answer, draft);
    return;
  }
  assert.match(request.answer, /西侧水槽清洗。\[1\]/u);
  const citation = new URL(request.answer.match(/\]\((https?:\/\/[^)]+)\)/u)[1]);
  assert.equal(citation.searchParams.get('citation'), documentId + ':1');
  const passage = await snapshot(f, `${root}?citation=${documentId}:1`);
  const start = Number(citation.searchParams.get('start'));
  const end = Number(citation.searchParams.get('end'));
  assert.ok(passage.text.slice(start, end).includes(quote));
  assert.doesNotMatch(JSON.stringify([terminal, saved]), /候选答案开头|东侧水槽/u);
}

function assertRejected(outcome, { request, terminal, legacy, saved }) {
  const status = outcome === 'cancelled' ? 'cancelled' : 'failed';
  const messages = { veto: safetyNotice, revoked: '请登录账号', cancelled: '已停止本次回答。',
    'no evidence': '知识库中未找到依据。可以换个关键词，或补充要查询的资料名称。' };
  const message = messages[outcome];
  assert.deepEqual([request.status, request.answer, request.error], [status, null, message]);
  const error = { type: 'error', status, message };
  assert.deepEqual(terminal, outcome === 'veto' ? [{ type: 'replace', text: safetyNotice }, error] : [error]);
  assert.deepEqual(legacy.history, []);
  assert.doesNotMatch(JSON.stringify([terminal, saved]), draftMarkers);
}

async function assertDispatchParity(f, id, protocol, outcome, calls, budgets) {
  const expected = ['answer', 'audit'];
  if (outcome === 'cited') expected.push('knowledge_answer', 'audit');
  if (outcome === 'no evidence') expected.push('audit');
  assert.deepEqual(calls, expected);
  assert.equal(budgets.size, 1);
  assert.equal([...budgets][0].snapshot().model_calls, calls.length);
  const { execution } = await finishedTrace(f.pool, id);
  assert.deepEqual(execution.attempts.map(item => [item.purpose, item.protocol, item.requestAttempt, item.protocolFallback]),
    calls.map(purpose => [purpose, protocol, 1, false]));
  assert.deepEqual(Object.fromEntries(Object.entries(execution.purposes).map(([purpose, item]) => [purpose, item.attempts])),
    Object.fromEntries([...Map.groupBy(expected, purpose => purpose)].map(([purpose, matching]) => [purpose, matching.length])));
  if (outcome === 'cancelled') assert.equal(execution.attempts.at(-1).status, 'cancelled');
}

function testLoopbackDelivery(protocol) {
  for (const outcome of ['approved', 'veto', 'cancelled', 'revoked', 'cited', 'no evidence']) {
    test(`loopback ${protocol} Web delivery with ${outcome}`, { timeout: 25000 }, async t => {
      const usesKnowledge = outcome === 'cited' || outcome === 'no evidence';
      const question = usesKnowledge ? '按值班手册，育苗托盘在哪里清洗？' : '请打个招呼。';
      const draft = usesKnowledge ? rawDraft : early + '你好。';
      const model = await provider(t, protocol, { question, outcome, draft, usesKnowledge });
      const connections = modelConnections();
      const budgets = new Set();
      let documentId;
      const f = await fixture(t, async (directory, store) => {
        const knowledge = usesKnowledge ? scopedKnowledge(t, directory, store.pool)
          : { evidence: assert.fail, validateEvidence: assert.fail };
        if (outcome === 'cited') documentId = await uploadManual(t, knowledge);
        store.knowledge = knowledge;
        const pool = [{ id: 'primary', base: model.base, model: 'delivery-fixture', protocol }];
        store.answer = connections.observe((reply, text, history, rules, options) => {
          budgets.add(options.generationBudget);
          return responder({ reply }, { pool, knowledge })(text, history, rules, options);
        });
      }, { databaseAuth: true, foreignLogin: false });
      const id = randomUUID(), path = `${root}/requests/${id}`;
      const stream = frames(await f.http(root, { progress: true, body: { lifecycle: 'durable', requestId: id, question } }));
      const { value: start } = await stream.next();
      const { threadId } = start;
      assert.deepEqual(start, { type: 'start', id, threadId });
      const history = `${root}/history?lifecycle=durable&threadId=${threadId}`;
      const generation = await runningStep(stream, 'generation');
      await connections.next();
      assert.equal(model.calls.length, 1);
      await stillPrivate(f, path, history, id);
      model.generation.resolve();
      const review = await runningStep(stream, 'review');
      assert.notEqual(review.step.id, generation.step.id);
      await model.reviewing.promise;
      assert.equal(model.calls.length, 2);
      await stillPrivate(f, path, history, id);

      let cookie;
      if (outcome === 'revoked') {
        cookie = await revokeCredentials(f);
        assert.equal((await f.http(path)).status, 401);
        assert.equal((await f.http(history)).status, 401);
        assert.deepEqual(await terminalFrames(stream), []);
      }
      const resumed = frames(await f.http(path + '/resume', { progress: true, cookie }));
      assert.deepEqual((await resumed.next()).value, start);
      assert.deepEqual(await runningStep(resumed, 'review'), review);
      if (outcome === 'cancelled') {
        const stopped = await f.http(path + '/stop', { method: 'POST' });
        assert.equal(stopped.status, 200);
        assert.equal((await stopped.json()).request.status, 'cancelled');
        await model.auditClosed.promise;
      }
      model.audit.resolve();
      const terminal = await terminalFrames(resumed);
      if (!cookie) assert.deepEqual(await terminalFrames(stream), terminal);
      const { request } = await snapshot(f, path + '/resume', cookie, true);
      const saved = await snapshot(f, history, cookie);
      assert.deepEqual(saved.requests.map(item => [item.id, item.status, item.answer]), [[id, request.status, request.answer]]);
      assert.deepEqual(saved.history, []);
      const legacy = await snapshot(f, `${root}/history?threadId=${threadId}`, cookie);
      if (outcome === 'approved' || outcome === 'cited') {
        await assertCompleted(f, { request, terminal, legacy, saved, question, draft, documentId });
      } else assertRejected(outcome, { request, terminal, legacy, saved });
      await assertDispatchParity(f, id, protocol, outcome, model.calls, budgets);
    });
  }
}

async function revokeWhilePending(f, held, start, id, change) {
  const path = `${root}/requests/${id}`;
  try {
    await held.entered;
    await stillPrivate(f, path, `${root}/history?lifecycle=durable&threadId=${start.threadId}`, id);
    const reconnect = frames(await f.http(path + '/resume', { progress: true }));
    assert.deepEqual((await reconnect.next()).value, start);
    await change();
    return reconnect;
  } finally { held.release(); }
}

async function assertRevocationTrace(f, id, point, route, documentId) {
  const { rows } = await f.pool.query(`SELECT stage,status,detail::jsonb AS detail,body_status FROM event
    WHERE trace_id=(SELECT trace_id FROM event WHERE stage='chat.job' AND status='saved' AND detail::jsonb->>'requestId'=$1)
      AND stage IN ('knowledge.retrieval','knowledge.validation') ORDER BY seq`, [id]);
  assert.deepEqual(rows.map(row => [row.stage, row.status, row.detail.phase]), [
    ['knowledge.retrieval', 'matched', undefined],
    ...{ lookup: [], audit: ['dispatch'], save: ['dispatch', 'dispatch', 'post_review'],
      delivery: ['dispatch', 'dispatch', 'post_review', 'save'], stale: ['dispatch', 'dispatch', 'post_review'] }[point]
      .map(phase => ['knowledge.validation', 'valid', phase]),
    ...(point === 'stale' ? [] : [['knowledge.validation', 'source_changed', { lookup: 'dispatch', audit: 'dispatch',
      save: 'save', delivery: 'delivery' }[point]]]),
  ]);
  assert.ok(rows.every(row => row.detail.route === route && row.body_status === 'not_captured'));
  assert.doesNotMatch(JSON.stringify(rows), new RegExp(`${documentId}|greenhouse|托盘|/v1/`, 'u'));
}

const revocationPoints = ['lookup', 'audit', 'save', 'delivery', 'stale'];
function testEvidenceRevocation(protocol, point) {
  test(`durable ${protocol} HTTP withholds evidence revoked at ${point}`, { timeout: 25000 }, async t => {
    const base = 'https://knowledge-revocation.invalid';
    const question = '按值班手册，育苗托盘在哪里清洗？';
    const gated = point === 'delivery' || point === 'stale';
    const route = point === 'audit' || gated ? 'audit_recovery' : 'explicit';
    const entered = Promise.withResolvers(), resume = Promise.withResolvers();
    let documentId, accountId;
    const revoke = pool => pool.query("UPDATE chunks SET text=text || '（原文已更正）' WHERE document_id=$1", [documentId]);
    const f = await fixture(t, async (directory, store, account) => {
      accountId = account;
      const knowledge = scopedKnowledge(t, directory, store.pool);
      documentId = await uploadManual(t, knowledge);
      if (point === 'lookup') {
        const evidence = knowledge.evidence;
        knowledge.evidence = async (...args) => {
          const result = await evidence(...args);
          assert.ok(result.references.length > 0);
          await revoke(store.pool);
          return result;
        };
      } else if (point === 'save' || point === 'delivery') {
        const validate = knowledge.validateEvidence;
        let validations = 0;
        knowledge.validateEvidence = async (...args) => {
          const valid = await validate(...args);
          validations++;
          if (point === 'save' && validations === 3) await revoke(store.pool);
          if (point === 'delivery' && validations === 4) {
            entered.resolve();
            await resume.promise;
          }
          return valid;
        };
      }
      store.knowledge = knowledge;
      store.answer = (reply, ...args) => responder({ reply }, { base, model: 'fixture', protocol, knowledge })(...args);
    }, { databaseAuth: true, foreignLogin: false, tracing: point !== 'stale' });
    t.after(resume.resolve);
    const held = point === 'stale'
      ? await holdTraceWrite(t, f.pool, (stage, _, detail) => stage === 'knowledge.validation' && detail.phase === 'post_review')
      : { entered: entered.promise, release: resume.resolve };
    const fetchHttp = globalThis.fetch;
    const posts = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      if (!url.startsWith(base)) return fetchHttp(url, options);
      assert.equal(url, base + (protocol === 'chat' ? '/chat/completions' : '/responses'));
      const body = JSON.parse(options.body);
      const index = posts.push(body) - 1;
      const draft = `${quote}[S1]`;
      if (route === 'explicit' && index === 0) return packet(protocol, draft, [], { stream: false });
      if (index === (route === 'explicit' ? 1 : 3)) {
        return packet(protocol, JSON.stringify({ review: findings('ALLOW', ['S1']), policy: 'PASS', evidence: 'SUPPORTED',
          sourceIds: ['S1'], needsSearch: false, issue: '', query: '',
          requirements: [{ fact: '清洗地点', status: 'SUPPORTED', answer: draft, proof: [{ id: 'S1', quote }] }],
        }), [], { stream: false });
      }
      assert.equal(route, 'audit_recovery');
      if (index === 0) return packet(protocol, rawDraft);
      if (index === 1) return packet(protocol, verdictText('NEEDS_KNOWLEDGE'), [], { stream: false });
      assert.equal(index, 2);
      assert.match((body.messages ?? body.input).at(-1).content, /西侧水槽/u);
      if (point === 'audit') await revoke(f.pool);
      return packet(protocol, `${quote}[S1]`, [], { stream: false });
    });
    const id = randomUUID();
    const body = { lifecycle: 'durable', requestId: id, question: route === 'explicit' ? `/kb ${question}` : question };
    const stream = frames(await f.http(root, { progress: true, body }));
    const { value: start } = await stream.next();
    assert.equal(start.type, 'start');
    const reconnect = gated && await revokeWhilePending(f, held, start, id, () => point === 'stale'
      ? f.pool.query('UPDATE web_requests SET attempt=attempt+1 WHERE id=$1', [id]) : revoke(f.pool));
    const terminal = await terminalFrames(stream);
    if (reconnect) assert.deepEqual(await terminalFrames(reconnect), terminal);
    assert.deepEqual(terminal.map(({ type, status }) => [type, status]), [['error', point === 'stale' ? undefined : 'failed']]);
    assert.match(terminal[0].message, point === 'stale' ? /请求状态已变化/u : /未找到依据/u);
    assert.doesNotMatch(JSON.stringify(terminal), draftMarkers);
    assert.equal((await f.pool.query('SELECT 1 FROM conversation_turns WHERE web_request_id=$1', [id])).rowCount, 0);
    await assertUnpublished(f, accountId, start.threadId, body);
    assert.equal(posts.length, { lookup: 0, audit: 3, save: 2, delivery: 4, stale: 4 }[point]);
    await assertRevocationTrace(f, id, point, route, documentId);
  });
}

const automaticCall = { id: 'automatic-knowledge', name: knowledgeToolName, args: '{}' };
const automaticPurposes = {
  approved: ['answer', 'knowledge_answer', 'audit'],
  private: ['answer', 'audit'],
  'changed before dispatch': ['answer'],
  'changed after draft': ['answer', 'knowledge_answer'],
  'fabricated citation': ['answer', 'knowledge_answer'],
  'duplicate lookup': ['answer', 'knowledge_answer'],
  'exhausted budget': ['answer'],
  ...Object.fromEntries(Object.keys(compositionCases).map(id => [id, ['answer', 'knowledge_answer', 'knowledge_answer', 'audit']])),
};

function automaticProvider(t, protocol, base, outcome, { revoke, spendReserve, mixed, auditGate }) {
  const posts = [], failures = [];
  const fetchHttp = globalThis.fetch;
  const citedDraft = `${quote}[${outcome === 'fabricated citation' ? 'S99' : 'S1'}]`;
  const json = { stream: false };
  async function reply(body, index) {
    const items = body.messages ?? body.input;
    if (index === 0) {
      if (outcome === 'exhausted budget') spendReserve();
      return packet(protocol, rawDraft, [automaticCall]);
    }
    assert.doesNotMatch(JSON.stringify(body), /东侧水槽/u);
    if (index === 1 && outcome !== 'private') {
      assert.deepEqual(body.tools.map(tool => (tool.function ?? tool).name), ['calculate']);
      const evidence = pairedKnowledgeEvidence(items, protocol, automaticCall.id);
      assert.deepEqual(evidence.map(({ id: source, excerpt }) => [source, excerpt.includes(quote)]), [['S1', true]]);
      if (mixed) return mixed.proposal(evidence);
      if (outcome === 'changed after draft') await revoke();
      const calls = outcome === 'duplicate lookup' ? [{ ...automaticCall, id: 'duplicate-knowledge' }] : [];
      return packet(protocol, citedDraft, calls, json);
    }
    assert.equal(body.tools, undefined);
    if (mixed) {
      if (index === 2) {
        pairedKnowledgeEvidence(items.slice(0, -2), protocol, automaticCall.id);
        assert.doesNotMatch(JSON.stringify(items), /候选答案开头/u);
        return mixed.feedback(items);
      }
      await auditGate.promise;
      return mixed.audit(JSON.parse(items.at(-1).content));
    }
    const { draft, evidence, uncitedCandidates } = JSON.parse(items.at(-1).content);
    if (outcome === 'private') {
      assert.match(draft, /未找到依据/u);
      assert.deepEqual(evidence, []);
    } else assert.equal(draft, citedDraft);
    let verdict = knowledgeVerdict(outcome !== 'private');
    if (outcome === 'fabricated citation') {
      assert.deepEqual(evidence, []);
      assert.deepEqual(uncitedCandidates.map(({ id }) => id), ['S1']);
      verdict = verdict.replaceAll('S1', 'S99');
    }
    return packet(protocol, verdict, [], json);
  }

  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (!url.startsWith(base)) return fetchHttp(url, options);
    try {
      assert.equal(url, base + (protocol === 'chat' ? '/chat/completions' : '/responses'));
      const body = JSON.parse(options.body);
      const index = posts.push(body) - 1;
      assert.ok(index < automaticPurposes[outcome].length, 'unexpected provider dispatch');
      return await reply(body, index);
    } catch (error) {
      failures.push(error);
      throw error;
    }
  });
  t.after(() => assert.deepEqual(failures, []));
  return posts;
}

async function automaticWrites(pool) {
  const { rows: [counts] } = await pool.query(`SELECT (SELECT count(*) FROM private_reminders) AS reminders,
    (SELECT count(*) FROM preferences) AS preferences, (SELECT count(*) FROM travel_tasks) AS travel,
    (SELECT count(*) FROM documents) AS documents`);
  return counts;
}

async function assertAutomaticAgentTrace(pool, traceId, outcome, budget) {
  const { rows } = await pool.query('SELECT stage, status, tool, detail::jsonb AS detail FROM event WHERE trace_id=$1 ORDER BY seq', [traceId]);
  const at = stage => rows.filter(row => row.stage === stage);
  const purposes = automaticPurposes[outcome];
  assert.deepEqual(at('model.request').map(({ detail }) => detail.purpose), purposes);
  const checked = purposes.includes('audit') || ['changed after draft', 'fabricated citation'].includes(outcome);
  assert.equal(at('reply.review').length, Number(checked));
  assert.equal(at('knowledge.retrieval').length, 1);
  assert.equal(at('agent.wrap_tool_call').length, 1);
  assert.equal(at('agent.wrap_tool_call')[0].tool, automaticCall.name);
  assert.deepEqual(at('tool.request').map(({ detail }) => detail.callId), [automaticCall.id]);
  assert.deepEqual(at('tool.result').map(({ detail }) => detail.callId), [automaticCall.id]);

  if (outcome === 'private') return;
  const [first, resumed] = at('agent.before_model');
  const [lookup] = at('knowledge.retrieval');
  const [result] = at('tool.result');
  const [destination] = at('tool.destination');
  assert.equal(destination.status, 'model_input');
  assert.equal(destination.detail.callId, automaticCall.id);
  assert.equal(resumed.detail.messageCount, first.detail.messageCount + 2);
  const dispatch = outcome === 'exhausted budget' ? at('model.budget')[0]
    : at('model.request').find(({ detail }) => detail.purpose === 'knowledge_answer');
  const sequence = [first, at('agent.wrap_tool_call')[0], lookup, result, destination, resumed, ...(dispatch ? [dispatch] : [])];
  const offsets = sequence.map(row => rows.indexOf(row));
  assert.ok(offsets.every((index, offset) => index >= 0 && (offset === 0 || index > offsets[offset - 1])));
  if (outcome === 'approved') {
    assert.equal(dispatch.detail.attempt, destination.detail.nextAttempt);
    assert.deepEqual(at('reply.review').map(({ status }) => status), ['completed']);
    assert.deepEqual(at('audit').map(({ status, detail }) => [status, detail.purpose]), [['SUPPORTED', 'audit']]);
  }
  if (outcome === 'exhausted budget') {
    assert.deepEqual([dispatch.status, dispatch.detail.phase, dispatch.detail.purpose, dispatch.detail.used, dispatch.detail.limit],
      ['exhausted', 'final', 'knowledge_answer', 2, 2]);
    assert.deepEqual(budget.snapshot(), { model_calls: 2, model_limit: 2 });
  }
  if (outcome === 'duplicate lookup') {
    assert.deepEqual(at('tool.guard').filter(({ status }) => status === 'grounded_reply_rejected').map(({ detail }) => detail.calls), [1]);
  }
  if (outcome === 'fabricated citation') {
    assert.deepEqual(at('reply.review').map(({ status }) => status), ['failed']);
    const [failure] = at('review.result');
    assert.equal(failure.detail.reason, 'invalid_reference');
    assert.equal(failure.detail.attempt, null);
  }
}

function assertConsultationRedaction(events, documentId) {
  const resultIndex = events.findIndex(event => event.stage === 'tool.result');
  assert.ok(resultIndex >= 0);
  const result = events[resultIndex];
  assert.equal(result.tool, knowledgeToolName);
  assert.equal(result.bodyStatus, 'not_captured');
  assert.equal(events.filter(event => event.stage === 'knowledge.retrieval').length, 1);
  const later = events.slice(resultIndex + 1);
  assert.ok(later.length && later.every(event => event.bodyStatus === 'not_captured'));
  assert.doesNotMatch(JSON.stringify(later), new RegExp(`${documentId}|greenhouse|西侧水槽`, 'u'));
  return later;
}

async function assertAutomaticDelivery(f, {
  outcome, mixed, request, terminal, threadId, question, documentId, accountId, body, composition, calculationStepId, later,
}) {
  if (outcome === 'approved' || mixed) {
    const legacy = await snapshot(f, `${root}/history?threadId=${threadId}`);
    await assertCompleted(f, { request, terminal, legacy, saved: request, question, documentId });
    if (mixed) {
      assert.equal(request.answer.split('\n').filter(line => line === '`' + mixed.equation + '`').length, 1);
      assert.doesNotMatch(request.answer, /\[C\d+\]|\[S\d+\]/u);
      const step = request.progress.steps.find(({ id }) => id === calculationStepId);
      assert.deepEqual([step?.kind, step?.status, step?.displayHint], ['local_tool', 'completed', 'math']);
      assert.ok(!JSON.stringify(later).includes(composition.expression));
      assert.doesNotMatch(JSON.stringify(later), /"(?:expression|result|value|calculations|excerpt)"/u);
      assert.equal(later.filter(item => item.stage === 'tool.result' && item.tool === 'calculate' && item.status === 'ok').length, 1);
    }
    assert.equal((await f.http(`${root}?citation=${documentId}:1`, { cookie: '' })).status, 401);
  } else {
    const message = { 'fabricated citation': /没能完成查询/u, 'duplicate lookup': /模型暂时无法回答/u,
      'exhausted budget': /模型暂时无法回答/u }[outcome] ?? /未找到依据/u;
    assert.match(terminal[0].message, message);
    assert.deepEqual(terminal.map(({ type }) => type), ['error']);
    assert.deepEqual([request.status, request.answer], ['failed', null]);
    assert.doesNotMatch(JSON.stringify([terminal, request]), /\[S99\]|候选答案开头|东侧水槽|西侧水槽/u);
    await assertUnpublished(f, accountId, threadId, body);
    if (outcome === 'private') assert.equal((await f.http(`${root}?citation=${documentId}:1`)).status, 404);
  }
}

function testAutomaticConsultation(protocol) {
  for (const outcome of Object.keys(automaticPurposes)) {
    test(`authenticated ${protocol} consultation with ${outcome} evidence`, { timeout: 25000 }, async t => {
      const base = 'https://automatic-knowledge.invalid';
      const composition = compositionCases[outcome];
      const mixed = composition && compositionProvider(protocol, composition);
      const auditGate = Promise.withResolvers();
      t.after(auditGate.resolve);
      const question = composition?.question ?? '按值班手册，育苗托盘在哪里清洗？';
      let documentId, accountId, budget;
      let changedRows = 0;
      const lookups = [];
      const revoke = async () => {
        const result = await f.pool.query("UPDATE chunks SET text=text || '（内容已变更）' WHERE document_id=$1", [documentId]);
        changedRows += result.rowCount;
        assert.ok(result.rowCount > 0);
      };
      const f = await fixture(t, async (directory, store, account) => {
        accountId = account;
        const knowledge = scopedKnowledge(t, directory, store.pool);
        documentId = await uploadManual(t, knowledge, outcome === 'private' ? 'private' : 'workspace', composition);
        const evidence = knowledge.evidence;
        knowledge.evidence = async (...args) => {
          lookups.push(args.slice(0, 2));
          const found = await evidence(...args);
          if (outcome === 'changed before dispatch') {
            assert.ok(found.references.length);
            await revoke();
          }
          return found;
        };
        store.knowledge = knowledge;
        if (outcome === 'exhausted budget') store.model = () => ({ mode: 'model', agentPolicy: { generationRequests: 2 } });
        if (mixed) store.model = () => ({ mode: 'model', agentPolicy: { generationRequests: 3 } });
        store.answer = (reply, text, history, rules, options) => {
          if (budget) assert.equal(options.generationBudget, budget);
          budget = options.generationBudget;
          return responder({ reply }, { base, model: 'fixture', protocol, knowledge })(text, history, rules, options);
        };
      }, { databaseAuth: true, foreignLogin: false });
      const posts = automaticProvider(t, protocol, base, outcome, { revoke, mixed, auditGate, spendReserve() {
        // The initial POST spent the ordinary slot. Charge the real closeout reserve for this case without a second POST.
        assert.deepEqual(budget.snapshot(), { model_calls: 1, model_limit: 2 });
        budget.take('tool_summary');
      } });
      const observedWrites = await observeAutomaticWrites(f.pool);
      const before = await automaticWrites(f.pool);
      const id = randomUUID();
      const body = { lifecycle: 'durable', requestId: id, question };
      const stream = frames(await f.http(root, { progress: true, body }));
      const { value: { threadId } } = await stream.next();
      let calculationStepId;
      if (mixed) {
        await runningStep(stream, 'retrieval');
        const { step } = await runningStep(stream, 'local_tool');
        assert.equal(step.displayHint, 'math');
        calculationStepId = step.id;
        await runningStep(stream, 'review');
        try {
          await stillPrivate(f, `${root}/requests/${id}`, `${root}/history?lifecycle=durable&threadId=${threadId}`, id);
        } finally { auditGate.resolve(); }
      }
      const terminal = await terminalFrames(stream);
      const { request } = await snapshot(f, `${root}/requests/${id}`);
      assert.deepEqual(await automaticWrites(f.pool), before);
      const { id: traceId, events, execution } = await finishedTrace(f.pool, id);
      const later = assertConsultationRedaction(events, documentId);
      await assertAutomaticDelivery(f, {
        outcome, mixed, request, terminal, threadId, question, documentId, accountId, body, composition, calculationStepId, later,
      });
      const turns = (await f.pool.query('SELECT reply FROM conversation_turns WHERE web_request_id=$1', [id])).rows;
      assert.deepEqual(turns, outcome === 'approved' || mixed ? [{ reply: request.answer }] : []);
      assert.equal(posts.length, automaticPurposes[outcome].length);
      assert.deepEqual(lookups, [[question, question]]);
      if (mixed) {
        assert.deepEqual(execution.attempts.map(item => [item.purpose, item.protocol]), automaticPurposes[outcome].map(p => [p, protocol]));
        assert.deepEqual(budget.snapshot(), { model_calls: 4, model_limit: 3 });
      } else await assertAutomaticAgentTrace(f.pool, traceId, outcome, budget);
      assert.deepEqual(await observedWrites(), Array.from({ length: changedRows }, () => ({ relation: 'chunks', operation: 'UPDATE' })));
    });
  }
}

export function registerWebAnswerDeliveryTests(protocol) {
  testLoopbackDelivery(protocol);
  for (const point of revocationPoints) testEvidenceRevocation(protocol, point);
  testAutomaticConsultation(protocol);
  test(`authenticated ${protocol} mixed answer rejection controls`, t => checkCompositionRejections(t, protocol));
  test(`authenticated ${protocol} grouped calculation controls`, t => checkGroupedComposition(t, protocol));
}

if (import.meta.main) registerWebAnswerDeliveryTests('chat');
