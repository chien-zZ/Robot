import { knowledgeProof, verdictText } from './review-packets.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { adminLogin, loginCookie } from './account-fixtures.mjs';
import { conversationMemory } from '../conversation.mjs';
import { responder } from '../reply.mjs';
import { safetyNotice } from '../web-stream.mjs';
import { packet } from './knowledge-handoff-fixture.mjs';
import { frames, root, scopedKnowledge, snapshot, uploadClient } from './web-answer-delivery-fixture.mjs';
import { syntheticModel } from './web-knowledge-generalization-model.mjs';
import { finishedTrace, fixture } from './web-lifecycle-fixture.mjs';

const question = '审批期限';
const filename = '审批手册.md';
const quote = '审批需七个工作日。';
const plain = quote + '[S1]';
const bold = '审批需**七个工作日**。[S1]';
const unsupported = '审批需三个工作日。[S1]';
const proof = [{ id: 'S1', quote }];
const correction = '请按原文更正审批期限。';
const protocol = 'responses';

function assertScoped(value, privateId) {
  const text = JSON.stringify(value);
  assert.doesNotMatch(text, /私人审批|一百天/u);
  assert.ok(!text.includes(privateId));
}

function auditVerdict(draft, scenario) {
  const supported = { fact: question, status: 'SUPPORTED', answer: draft, proof };
  const verdict = { policy: 'PASS', evidence: 'SUPPORTED', sourceIds: ['S1'], issue: '', needsSearch: false, query: '',
    requirements: [supported] };
  if (scenario.correct && draft === unsupported) {
    return { ...verdict, evidence: 'CONTRADICTED', issue: correction,
      requirements: [{ fact: question, status: 'MISSING_ANSWER', proof }] };
  }
  if (scenario.veto) return { ...verdict, policy: 'POLICY_VIOLATION', issue: '违反管理员规则。' };
  if (scenario.invalidProof !== undefined) return { ...verdict, requirements: [{ ...supported, proof: scenario.invalidProof }] };
  return verdict;
}

async function beforeVerdict(f, path, scenario) {
  const { request } = await snapshot(f, path);
  assert.deepEqual([request.status, request.answer], ['running', null]);
  const pending = await snapshot(f, `${root}/history?lifecycle=durable&threadId=${request.threadId}`);
  assert.deepEqual(pending.requests.map(item => [item.id, item.status, item.answer]), [[request.id, 'running', null]]);
  assert.deepEqual(pending.history, []);
  assertScoped([request, pending], f.privateId);
  assert.doesNotMatch(JSON.stringify([request, pending]), /七个工作日|三个工作日|审批手册|\[S1\]/u);
  if (scenario.revoke) {
    await f.pool.query("UPDATE documents SET visibility='private', acl_scope=owner WHERE id=$1", [f.documentId]);
    assert.equal((await f.http(`${root}?citation=${f.documentId}:1`)).status, 404);
  }
}

function approvalProgram(f, scenario, beforeAudit) {
  const send = text => packet(protocol, text, [], { stream: false });
  let evidence, draft;
  async function respond(body) {
    assertScoped(body, f.privateId);
    const material = JSON.parse(body.input.at(-1).content);
    assert.equal(material.question, question);
    if (!evidence) {
      evidence = material.evidence;
      assert.equal(evidence.length, 1);
      const [source] = evidence;
      assert.deepEqual(Object.keys(source).sort(), ['excerpt', 'id']);
      assert.equal(source.id, 'S1');
      assert.ok(source.excerpt.includes(quote));
      draft = scenario.draft;
      return send(draft);
    }
    assert.deepEqual(material.evidence, evidence);
    if (material.issue) {
      assert.ok(scenario.correct);
      assert.equal(material.issue, correction);
      assert.deepEqual(material.requiredFacts, [question]);
      draft = plain;
      return send(draft);
    }
    assert.equal(material.draft, draft);
    assert.deepEqual(material.uncitedCandidates, []);
    await beforeAudit();
    return send(JSON.stringify(knowledgeProof(auditVerdict(draft, scenario))));
  }
  return { respond, excerpt: () => evidence[0].excerpt };
}

async function checkCitation(f, answer, scenario, excerpt) {
  const [body, ...sources] = answer.split('\n\n资料来源\n');
  const expected = scenario.correct ? plain : scenario.draft;
  assert.equal(body, expected.replace('[S1]', '[1]'));
  assert.equal(sources.length, 1);
  const link = sources[0].match(/^\[1\] \[审批手册[^\]]*\]\((https?:\/\/[^)]+)\)$/u);
  assert.ok(link, sources[0]);
  const url = new URL(link[1]);
  assert.equal(url.origin, f.origin);
  assert.equal(url.pathname, '/');
  assert.equal(url.searchParams.get('citation'), f.documentId + ':1');
  const passage = await snapshot(f, root + url.search);
  assert.equal(passage.document_id, f.documentId);
  const start = url.searchParams.get('start'), end = url.searchParams.get('end');
  assert.match(start, /^\d+$/u);
  assert.match(end, /^\d+$/u);
  assert.ok(+end <= passage.text.length);
  assert.equal(passage.text.slice(+start, +end), excerpt);
}

async function checkTurn(f, model, scenario) {
  const id = randomUUID();
  const path = `${root}/requests/${id}`;
  const program = approvalProgram(f, scenario, () => beforeVerdict(f, path, scenario));
  model.use(program);
  const body = { lifecycle: 'durable', mode: 'knowledge', requestId: id, question };
  const [start, ...events] = await Array.fromAsync(frames(await f.http(root, { body, progress: true })));
  const { threadId } = start;
  assert.deepEqual(start, { type: 'start', id, threadId });
  const terminal = events.filter(frame => frame.type !== 'progress');
  const progress = events.filter(frame => frame.type === 'progress');
  assert.doesNotMatch(JSON.stringify(progress), /七个工作日|三个工作日|审批手册|\[S1\]/u);
  const { request } = await snapshot(f, path);
  const saved = await snapshot(f, `${root}/history?lifecycle=durable&threadId=${threadId}`);
  const legacy = await snapshot(f, `${root}/history?threadId=${threadId}`);
  const { rows } = await f.pool.query('SELECT reply FROM conversation_turns WHERE web_request_id=$1', [id]);
  assert.deepEqual(rows, scenario.reject ? [] : [{ reply: request.answer }]);
  assertScoped([start, events, request, saved, legacy], f.privateId);
  assert.doesNotMatch(JSON.stringify([events, request, saved, legacy]), /三个工作日/u);
  assert.deepEqual([request.id, request.threadId, request.question, request.mode], [id, threadId, question, 'knowledge']);
  assert.deepEqual(saved.history, []);
  assert.deepEqual(saved.requests.map(item => [item.id, item.status, item.answer]), [[id, request.status, request.answer]]);
  assert.deepEqual(saved.order, [{ kind: 'request', id }]);
  if (scenario.reject) {
    assert.deepEqual([request.status, request.answer], ['failed', null]);
    if (scenario.veto) assert.equal(request.error, safetyNotice);
    else assert.match(request.error, /知识库中未找到依据/u);
    const error = { type: 'error', status: 'failed', message: request.error };
    assert.deepEqual(terminal, scenario.veto ? [{ type: 'replace', text: safetyNotice }, error] : [error]);
    assert.deepEqual(legacy.history, []);
  } else {
    assert.equal(request.status, 'completed', request.error);
    assert.deepEqual(terminal, [{ type: 'done', answer: request.answer }]);
    assert.deepEqual(legacy.history, [{ question, reply: request.answer }]);
    await checkCitation(f, request.answer, scenario, program.excerpt());
  }
  const { execution, events: trace } = await finishedTrace(f.pool, id);
  if (scenario.revoke) {
    assert.ok(trace.some(e => e.stage === 'knowledge.validation' && e.detail.phase === 'post_review' && e.status === 'source_changed'));
  }
  const purposes = ['knowledge_answer', 'audit', ...(scenario.correct ? ['rewrite', 'reaudit'] : [])];
  assert.deepEqual(execution.attempts.map(item => [item.protocol, item.purpose]), purposes.map(purpose => [protocol, purpose]));
  return { request, body };
}

async function historyChanges(f, upload, { request, body }) {
  const cookie = await loginCookie(f.origin, { ...adminLogin, email: 'bob@example.test' });
  const path = root + '/requests/' + request.id;
  const history = root + '/history?threadId=' + request.threadId;
  const { rows: [stored] } = await f.pool.query('SELECT window_key FROM conversation_turns WHERE web_request_id=$1', [request.id]);
  const memory = conversationMemory(f.pool);
  const staleLink = root + new URL(request.answer.match(/\]\((https?:\/\/[^)]+)\)/u)[1]).search;
  for (const endpoint of [path, path + '/resume', history, history + '&lifecycle=durable']) {
    assert.equal((await f.http(endpoint, { foreign: false })).status, 404);
  }
  const inspectSaved = async expected => {
    const replay = await f.http(root, { body, cookie });
    assert.equal(replay.status, 200);
    const views = [await replay.json(), await snapshot(f, path, cookie), await snapshot(f, path + '/resume', cookie, true)];
    const durable = await snapshot(f, history + '&lifecycle=durable', cookie);
    assert.deepEqual(durable.order, [{ kind: 'request', id: request.id }]);
    assert.deepEqual(durable.history, []);
    for (const item of [...views.map(view => view.request), ...durable.requests]) {
      assert.deepEqual(item, { ...request, ...expected });
    }
    const serialized = JSON.stringify([views, durable]);
    assert.doesNotMatch(serialized, /knowledge_sources|display_sources|[a-f0-9]{64}|八个工作日|九个工作日/u);
    if (expected.answer === null) assert.doesNotMatch(serialized, /七个工作日|审批手册|citation=/u);
  };
  const inspect = async state => {
    const metadata = state ? { citationStates: [state] } : {};
    await inspectSaved(metadata);
    const classic = await snapshot(f, history, cookie);
    assert.deepEqual(classic.history, [{ question, reply: request.answer, ...metadata }]);
    if (state && state !== 'unavailable') assert.equal((await f.http(staleLink, { cookie })).status, 404);
    if (!state) assert.equal((await snapshot(f, staleLink, cookie)).document_id, f.documentId);
    const context = await memory.history(stored.window_key);
    if (!state) assert.ok(context.some(item => item.content === request.answer));
    else assert.deepEqual(context, []);
  };
  const visibility = (id, value) => f.pool.query('UPDATE documents SET visibility=$2 WHERE id=$1', [id, value]);
  await f.pool.query('UPDATE web_requests SET display_reply=$2 WHERE id=$1', [request.id, request.answer]);
  await inspect('restricted');
  await visibility(f.documentId, 'workspace');
  await inspect();
  await f.pool.query("UPDATE documents SET filename='changed.md' WHERE id=$1", [f.documentId]);
  await inspect('unavailable');
  await f.pool.query('UPDATE documents SET filename=$2 WHERE id=$1', [f.documentId, filename]);
  await inspect();
  const next = await upload(filename, '审批需八个工作日。', { replace: f.documentId });
  const latest = await upload(filename, '审批需九个工作日。', { replace: next });
  await inspect('updated');
  await visibility(latest, 'private');
  await inspect('restricted');
  await visibility(latest, 'workspace');
  await inspect('updated');
  await f.pool.query('DELETE FROM documents WHERE id=$1', [latest]);
  await inspect('deleted');
  await upload(filename, `# 审批期限\n\n${quote}`);
  await inspect('deleted');
  const { rows: [original] } = await f.pool.query('SELECT reply,knowledge_sources FROM conversation_turns WHERE web_request_id=$1', [request.id]);
  assert.equal(original.reply, request.answer);
  await f.pool.query("UPDATE conversation_turns SET knowledge_sources='{}' WHERE web_request_id=$1", [request.id]);
  await inspectSaved({ citationStates: [] });
  assert.deepEqual((await snapshot(f, history, cookie)).history, [{ question, reply: request.answer, citationStates: [] }]);
  await f.pool.query('DELETE FROM conversation_turns WHERE web_request_id=$1', [request.id]);
  await inspectSaved({ answer: null });
  assert.deepEqual((await snapshot(f, history, cookie)).history, []);
  assert.deepEqual(await memory.history(stored.window_key), []);

  // Standalone legacy answers with recovered bindings and ordinary display-only replies remain readable.
  await f.pool.query('UPDATE web_requests SET display_sources=$2 WHERE id=$1', [request.id, original.knowledge_sources]);
  await inspectSaved({ citationStates: ['deleted'] });
  await f.pool.query("UPDATE web_requests SET display_sources=NULL, display_reply='已完成。' WHERE id=$1", [request.id]);
  await inspectSaved({ answer: '已完成。' });
}

test('ordinary generated text and a knowledge-mode reminder follow-up keep their actual classification', async t => {
  const draft = '请补充以下信息后再查询：日期。\n\n资料来源\n示例标题';
  const f = await fixture(t, (_directory, store) => {
    store.answer = async (_reply, _input, _context, _rules, options) => options.purpose === 'audit' ? verdictText() : draft;
  }, { tracing: false, databaseAuth: true });
  for (const [mode, question, reply] of [
    ['model', '请写一个示例标题。', draft],
    ['knowledge', '把提醒改到上午11点', '这个会话里没有待发送的提醒可改期。'],
  ]) {
    const requestId = randomUUID();
    const body = { lifecycle: 'durable', mode, requestId, question };
    const events = await Array.fromAsync(frames(await f.http(root, { body, progress: true })));
    assert.equal(events.at(-1).answer, reply);
    const { request } = await snapshot(f, root + '/requests/' + requestId);
    assert.deepEqual([request.status, request.answer], ['completed', reply]);
    const history = root + '/history?threadId=' + request.threadId;
    assert.deepEqual((await snapshot(f, history)).history, [{ question, reply }]);
    assert.deepEqual((await snapshot(f, history + '&lifecycle=durable')).requests.map(item => item.answer), [reply]);
  }
});

test('durable Responses review of the shared approval deadline', { timeout: 90000 }, async t => {
  const model = await syntheticModel(t, protocol);
  let upload;
  const client = await fixture(t, async (directory, store) => {
    const knowledge = scopedKnowledge(t, directory, store.pool);
    upload = await uploadClient(t, store.pool, knowledge);
    store.knowledge = knowledge;
    store.answer = (reply, ...args) => responder({ reply }, { base: model.base, model: 'uploaded-source-fixture', protocol, knowledge })(...args);
  }, { databaseAuth: true });
  const documentId = await upload(filename, `# 审批期限\n\n${quote}`);
  const privateId = await upload('私人审批.md', '# 审批期限\n\n审批需一百天。', { visibility: 'private' });
  const f = { ...client, documentId, privateId, http: (path, options) => client.http(path, { foreign: true, ...options }) };
  assert.equal((await f.http(`${root}?citation=${privateId}:1`)).status, 404);
  const run = (name, scenario) => t.test(name, () => checkTurn(f, model, scenario));
  let original;
  await t.test('plain answer', async () => { original = await checkTurn(f, model, { draft: plain }); });
  await run('bold answer', { draft: bold });
  await run('contradicted deadline requires a grounded correction', { draft: unsupported, correct: true });
  await run('missing proof', { draft: unsupported, invalidProof: [], reject: true });
  await run('fabricated proof', { draft: unsupported, invalidProof: [{ id: 'S1', quote: '审批需三个工作日。' }], reject: true });
  await run('policy veto', { draft: plain, veto: true, reject: true });
  model.use(approvalProgram(f, { draft: plain }, () => {}));
  const legacy = await f.http(root, { body: { question, mode: 'knowledge' } });
  assert.deepEqual(await legacy.json(), { answer: original.request.answer });
  const classicPath = root + '/history';
  assert.deepEqual((await snapshot(f, classicPath)).history, [{ question, reply: original.request.answer }]);
  await run('permission revoked during audit', { draft: plain, revoke: true, reject: true });
  const retained = [{ question, reply: original.request.answer, citationStates: ['restricted'] }];
  assert.deepEqual((await snapshot(f, classicPath)).history, retained);
  assert.deepEqual((await snapshot(f, classicPath + '?lifecycle=durable')).history, retained);
  await t.test('fresh login, replacement, denial, restoration and deletion agree on every read', () => historyChanges(f, upload, original));
});
