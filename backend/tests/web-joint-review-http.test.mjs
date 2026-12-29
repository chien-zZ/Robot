import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { responder } from '../reply.mjs';
import { frames, root, scopedKnowledge, snapshot, uploadClient } from './web-answer-delivery-fixture.mjs';
import {
  clarify, conflictingRate, extraClaim, jointCases, jointProgram, jointQuestion, otherFact, otherRate, paraphrase, procedure,
  rate, scratch, shownEquation,
} from './web-joint-review-fixture.mjs';
import { syntheticModel } from './web-knowledge-generalization-model.mjs';
import { finishedTrace, fixture } from './web-lifecycle-fixture.mjs';

const hidden = /待联合审核|备件柜|滤芯需求上限|\[C\d+\]|-462\.750/u;

async function checkOutcome(f, request, terminal, spec, document, id) {
  const { rows } = await f.pool.query('SELECT reply FROM conversation_turns WHERE web_request_id=$1', [id]);
  if (!spec.delivered) {
    assert.deepEqual([request.status, request.answer, rows], ['failed', null, []]);
    assert.match(request.error, spec.conflict ? /资料存在冲突/u : /知识库中未找到依据/u);
    assert.deepEqual(terminal, [{ type: 'error', status: 'failed', message: request.error }]);
    assert.doesNotMatch(JSON.stringify(terminal), hidden);
    return;
  }
  assert.equal(request.status, 'completed', request.error);
  assert.deepEqual(terminal, [{ type: 'done', answer: request.answer }]);
  assert.deepEqual(rows, [{ reply: request.answer }]);
  if (spec.ambiguous) {
    assert.equal(request.answer, clarify);
    return;
  }
  const [body, links] = request.answer.split('\n\n资料来源\n');
  const quantityLine = rate + '[1]' + (spec.punctuation ? '，' : '');
  const lines = spec.procedureOnly ? [paraphrase + '[1]'] : [quantityLine, paraphrase + '[1]', '`' + shownEquation + '`'];
  assert.equal(body, lines.join('\n'));
  assert.equal(links.match(/https?:\/\//gu)?.length, 1);
  const citation = new URL(links.match(/\]\((https?:\/\/[^)]+)\)/u)[1]);
  assert.equal(citation.searchParams.get('citation'), document + ':1');
  assert.ok((await snapshot(f, root + citation.search)).text.includes(rate));
  assert.ok([scratch, extraClaim, '[C1]'].every(text => !request.answer.includes(text)));
}

async function ask(t, f, model, protocol, spec, document, history, thread) {
  const id = randomUUID(), path = root + '/requests/' + id;
  const program = jointProgram(protocol, spec, async () => {
    const { request } = await snapshot(f, path);
    assert.deepEqual([request.status, request.answer], ['running', null]);
    assert.deepEqual((await snapshot(f, root + '/history?threadId=' + request.threadId)).history, history);
  }, spec.conflict ? conflictingRate : otherRate);
  model.use(program);
  const question = jointQuestion(spec);
  const body = { lifecycle: 'durable', requestId: id, question, ...(thread && { threadId: thread }) };
  const stream = frames(await f.http(root, { body, progress: true }));
  const { value: start } = await stream.next();
  assert.deepEqual(start, { type: 'start', id, threadId: thread ?? start.threadId });
  const terminal = [];
  let progress = 0;
  for await (const frame of stream) {
    if (frame.type !== 'progress') terminal.push(frame);
    else {
      progress++;
      assert.doesNotMatch(JSON.stringify(frame), hidden);
    }
  }
  const { request } = await snapshot(f, path);
  await checkOutcome(f, request, terminal, spec, document, id);
  assert.ok(progress > 0);
  assert.ok(request.progress.steps.some(step => step.kind === 'retrieval' && step.status === 'completed'));
  assert.equal(request.progress.steps.some(step => step.displayHint === 'math' && step.status === 'completed'), !spec.noDispatch);
  if (spec.delivered) history.push({ question, reply: request.answer });
  assert.deepEqual((await snapshot(f, root + '/history?threadId=' + start.threadId)).history, history);
  const { events, execution } = await finishedTrace(f.pool, id);
  const retrieval = events.findIndex(e => e.stage === 'knowledge.retrieval');
  assert.ok(retrieval >= 0);
  assert.ok(events.slice(retrieval).every(e => e.bodyStatus === 'not_captured'));
  const dispatches = events.filter(e => e.stage === 'tool.result' && e.tool === 'calculate');
  assert.deepEqual(dispatches.map(e => e.status), spec.noDispatch ? [] : ['ok']);
  assert.deepEqual(execution.attempts.map(item => [item.purpose, item.protocol]), program.purposes.map(purpose => [purpose, protocol]));
  t.diagnostic(JSON.stringify({ protocol, status: request.status, calculator: dispatches.length, progress }));
  return start.threadId;
}

for (const protocol of ['chat', 'responses']) {
  test('authenticated ' + protocol + ' joint review with uploaded sources', { timeout: 120000 }, async t => {
    const model = await syntheticModel(t, protocol);
    let upload;
    const client = await fixture(t, async (directory, store) => {
      store.knowledge = scopedKnowledge(t, directory, store.pool);
      upload = await uploadClient(t, store.pool, store.knowledge);
      store.model = () => ({ mode: 'model', agentPolicy: { generationRequests: 3 } });
      store.answer = (reply, ...args) => responder(
        { reply }, { base: model.base, model: 'uploaded-source-fixture', protocol, knowledge: store.knowledge },
      )(...args);
    }, { databaseAuth: true });
    const f = { ...client, http: (path, options) => client.http(path, { foreign: true, ...options }) };
    const document = await upload('low-temperature.md', '# 霁湾净化器低温档手册\n\n' + rate + procedure);
    await upload('high-temperature.md', '# 霁湾净化器高温档手册\n\n' + otherRate + otherFact);
    const wallClock = Date.now;
    let clockOffsetMs = 0;
    t.mock.method(Date, 'now', () => wallClock() + clockOffsetMs);
    const history = [];
    let thread;
    for (const [index, [name, spec]] of Object.entries(jointCases).entries()) {
      // Keep the authenticated thread while respecting the loopback address's ten admissions per minute.
      clockOffsetMs = Math.floor(index / 10) * 60_000;
      await t.test(name, { timeout: 20000 }, async sub => {
        if (spec.conflict) await upload('conflicting-instructions.md', '# 霁湾净化器低温档手册\n\n' + conflictingRate);
        thread = await ask(sub, f, model, protocol, spec, document, history, thread);
      });
    }
  });
}
