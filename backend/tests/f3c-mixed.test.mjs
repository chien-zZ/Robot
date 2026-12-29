import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { citationTarget } from '../eval/f3-grounded.mjs';
import { responder } from '../reply.mjs';
import { transferCases, transferDraft, transferProgram } from './f3c-mixed-fixture.mjs';
import { durableReview, fixture as localFixture, passages } from './knowledge-handoff-fixture.mjs';
import { frames, root, scopedKnowledge, snapshot, uploadClient } from './web-answer-delivery-fixture.mjs';
import { syntheticModel } from './web-knowledge-generalization-model.mjs';
import { finishedTrace, fixture } from './web-lifecycle-fixture.mjs';

function expected(spec) {
  return [spec.quote + '[1]', ...spec.arithmetic.slice().reverse().map(({ expression, result, formattedResult }) =>
    `\`${expression} = ${formattedResult ?? result}\``)].join('\n');
}

for (const protocol of ['chat', 'responses']) {
  test(`${protocol} binds each grounded output to the correct audit receipt`, async t => {
    for (const [name, spec] of Object.entries(transferCases)) await t.test(name, async sub => {
      const program = transferProgram(protocol, spec);
      const local = localFixture(sub, protocol, { evidence: async () => passages([spec.quote]), validateEvidence: async () => true }, program.respond);
      const job = durableReview(sub, local.answer, { policy: { generationRequests: 3 } });
      await job.ask(spec.question);
      assert.equal(job.saved.length, 1);
      assert.equal(job.saved[0][1].split('\n\n资料来源\n')[0], expected(spec));
      assert.deepEqual(program.purposes, ['answer', 'knowledge_answer', 'knowledge_answer', 'audit']);
    });
  });

  test(`${protocol} withholds the mixed draft when the turn times out during audit`, async t => {
    const signal = new AbortController();
    const spec = transferCases.derived;
    const program = transferProgram(protocol, spec, { beforeAudit: () => {
      const timeout = new DOMException('Synthetic audit deadline', 'TimeoutError');
      signal.abort(timeout);
      throw timeout;
    } });
    const local = localFixture(t, protocol, { evidence: async () => passages([spec.quote]), validateEvidence: async () => true }, program.respond);
    const job = durableReview(t, local.answer, { signal: signal.signal, policy: { generationRequests: 3 } });
    await assert.rejects(job.ask(spec.question));
    assert.equal(signal.signal.reason.name, 'TimeoutError');
    assert.deepEqual(program.purposes, ['answer', 'knowledge_answer', 'knowledge_answer', 'audit']);
    assert.deepEqual(job.saved, []);
    assert.ok(job.events.every(([kind]) => kind === 'step'));
  });

  test(`${protocol} withholds a mixed answer when evidence or the calculation is missing`, async t => {
    const spec = transferCases.derived;
    for (const [name, options] of Object.entries({
      'no visible document': { noEvidence: true },
      'no calculator dispatch': { omitted: true },
      'no budget for calculator': { omitted: true, limited: true },
    })) await t.test(name, async sub => {
      const program = transferProgram(protocol, spec, options);
      const texts = options.noEvidence ? [] : [spec.quote];
      const local = localFixture(sub, protocol, { evidence: async () => passages(texts), validateEvidence: async () => true }, program.respond);
      const job = durableReview(sub, local.answer, { policy: { generationRequests: options.limited ? 2 : 3 } });
      await assert.rejects(job.ask(spec.question), { status: 422 });
      assert.deepEqual(job.saved, []);
      assert.ok(job.events.every(([kind]) => kind === 'step'));
      assert.deepEqual(program.purposes, options.noEvidence ? ['answer', 'audit'] : ['answer', 'knowledge_answer', 'audit']);
    });
  });

  test(`authenticated ${protocol} mixed uploads and receipt transfer`, { timeout: 90000 }, async t => {
    let upload, limited;
    const model = await syntheticModel(t, protocol);
    const f = await fixture(t, async (directory, store) => {
      store.knowledge = scopedKnowledge(t, directory, store.pool);
      upload = await uploadClient(t, store.pool, store.knowledge);
      store.model = () => ({ mode: 'model', agentPolicy: { generationRequests: limited ? 2 : 3 } });
      store.answer = (reply, ...args) => responder({ reply }, {
        base: model.base, model: 'uploaded-source-fixture', protocol, knowledge: store.knowledge,
      })(...args);
    }, { databaseAuth: true });
    const material = spec => `# ${spec.title}\n\n${spec.quote}\n`;
    const { derived, independent } = transferCases;
    const withheld = await upload('archive-hidden.md', material(derived), { visibility: 'private' });
    await assertCitationDenied(f, withheld);
    const run = async (name, spec, options) => t.test(name, async () => {
      limited = options.limited;
      return runTransfer(f, model, protocol, spec, options);
    });
    await run('private source is withheld', derived, { noEvidence: true });
    const archive = await upload('archive.md', material(derived));
    const studio = await upload('studio.md', material(independent));
    await run('document operand and formatted result', derived, { document: archive });
    await run('independent operands and reverse answer order', independent, { document: studio });
    await run('missing required calculation blocks delivery', independent, { omitted: true });
    await run('budget withholds the calculator and the incomplete answer', independent, { limited: true, omitted: true });
    await run('replaced after calculator output', derived, { async replace() {
      assert.notEqual(await upload('archive.md', material(derived).replace('２．７５', '３．２５'), { replace: archive }), archive);
    } });
    await assertCitationDenied(f, archive);
  });
}

async function assertCitationDenied(f, document) {
  const response = await f.http(`${root}?citation=${document}:1`, { foreign: true });
  assert.equal(response.status, 404);
  await response.body?.cancel();
}

async function runTransfer(f, model, protocol, spec, options) {
  const { document, replace, noEvidence, omitted } = options;
  const id = randomUUID(), path = `${root}/requests/${id}`;
  const http = (path, init) => f.http(path, { foreign: true, ...init });
  const client = { http };
  const program = transferProgram(protocol, spec, { ...options, async beforeAudit() {
    const { request } = await snapshot(client, path);
    assert.deepEqual([request.status, request.answer], ['running', null]);
    await replace?.();
  } });
  model.use(program);
  const stream = await Array.fromAsync(frames(await http(root, {
    body: { lifecycle: 'durable', requestId: id, question: spec.question }, progress: true,
  })));
  assert.equal(stream[0].type, 'start');
  assert.ok(stream.slice(1, -1).every(frame => frame.type === 'progress'));
  assert.ok(!JSON.stringify(stream).includes(transferDraft));
  const { request } = await snapshot(client, path);
  const { rows } = await f.pool.query('SELECT reply FROM conversation_turns WHERE web_request_id=$1', [id]);
  if (document) {
    assert.equal(stream.at(-1).type, 'done');
    assert.deepEqual([request.status, stream.at(-1).answer, rows[0]?.reply, rows.length], ['completed', request.answer, request.answer, 1]);
    assert.equal(request.answer.split('\n\n资料来源\n')[0], expected(spec));
    const target = citationTarget(request.answer, f.origin, document);
    assert.ok(target);
    const passage = await snapshot(client, target.path);
    assert.equal(passage.text.slice(target.start, target.end), program.excerpt());
    assert.ok(program.excerpt().includes(spec.quote));
    const anonymous = await http(target.path, { cookie: '' });
    assert.equal(anonymous.status, 401);
    await anonymous.body?.cancel();
  } else {
    assert.deepEqual([request.status, request.answer, stream.at(-1).type, rows], ['failed', null, 'error', []]);
    assert.ok(!JSON.stringify(stream).includes(spec.quote));
  }
  const { events, execution } = await finishedTrace(f.pool, id);
  assert.ok(events.length);
  const retrieval = events.findIndex(event => event.stage === 'knowledge.retrieval');
  assert.ok(retrieval >= 0);
  assert.equal(events[retrieval].status, noEvidence ? 'empty' : 'matched');
  assert.ok(events.slice(retrieval).every(event => event.bodyStatus === 'not_captured'));
  const metadata = JSON.stringify(events.slice(retrieval));
  for (const content of [spec.quote, transferDraft, ...spec.arithmetic.map(item => item.expression)]) {
    assert.ok(!metadata.includes(content), 'Private evidence must be absent from trace metadata');
  }
  const receipts = events.filter(event => event.stage === 'tool.result' && event.tool === 'calculate');
  assert.deepEqual(receipts.map(event => event.status), Array(noEvidence || omitted ? 0 : spec.arithmetic.length).fill('ok'));
  assert.deepEqual(execution.attempts.map(item => [item.purpose, item.protocol]), program.purposes.map(purpose => [purpose, protocol]));
  if (replace) assert.ok(events.some(event => event.stage === 'knowledge.validation' &&
    event.detail.phase === 'post_review' && event.status === 'source_changed'));
}
