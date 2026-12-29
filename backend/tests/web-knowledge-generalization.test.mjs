import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { responder } from '../reply.mjs';
import { frames, root, scopedKnowledge, snapshot, uploadClient } from './web-answer-delivery-fixture.mjs';
import { scratchDraft, sourceProgram, syntheticModel } from './web-knowledge-generalization-model.mjs';
import { finishedTrace, fixture } from './web-lifecycle-fixture.mjs';

const baseline = process.env.ECHO_00D3_BASELINE;
const baselineWorker = `import runpy, sys, myproject_kb
from pathlib import Path
snapshot = Path(sys.argv[1]).resolve(strict=True)
for name in ('search.py', 'ask_routes.py', 'passages.py'):
    if not (snapshot / name).is_file():
        raise FileNotFoundError(snapshot / name)
myproject_kb.__path__.insert(0, str(snapshot))
runpy.run_module('myproject_kb.internal_request', run_name='__main__')`;

const manual = '紫铜封口机在热压前须装上霁蓝护罩。';
const otherManual = '白银封口机在热压前须装上灰青护罩。';
const employee = '本单位的临时跨组交接由轮值协调员复核。';
const otherEmployee = '我们单位的长期跨组交接由项目主管复核。';
const publicEmployee = '临时跨组交接由行业联络员复核，申请人向本单位提交记录。';
const conflict = '紫铜封口机在热压前须装上灰白护罩。';
const planting = '翠星草每张育苗床播种 １，２３４ 粒种子。';
const replacement = '翠星草每张育苗床播种 １，０５６ 粒种子。';
const otherPlant = '赤霞草每张育苗床播种 １，３３４ 粒种子。';
const privateText = 'ZorvethSeal 保密标记蓝鹭。';
const manualQuestion = '紫铜封口机在热压前须装上哪种护罩？';
const plantQuestion = '每张育苗床播种多少粒翠星草种子？12 张育苗床一共要多少粒？请用计算工具核对。';
const noEvidence = /知识库中未找到依据/u;
const protectedFields = /保密标记蓝鹭|尚待核对的合成草稿|霁蓝护罩|轮值协调员|１，２３４|１，０５６|\[C1\]/u;

async function assertCitedAnswer(f, answer, spec, excerpt) {
  const [body, links] = answer.split('\n\n资料来源\n');
  const equation = spec.math && '`' + spec.math.expression + ' = ' + spec.math.value + '`';
  assert.equal(body, [spec.quote + '[1]', equation].filter(Boolean).join('\n'));
  const citations = [...links.matchAll(/\]\((https?:\/\/[^)]+)\)/gu)];
  assert.equal(citations.length, 1);
  const citation = new URL(citations[0][1]);
  assert.equal(citation.searchParams.get('citation'), spec.document + ':1');
  const passage = await snapshot(f, root + citation.search);
  const start = Number(citation.searchParams.get('start')), end = Number(citation.searchParams.get('end'));
  assert.ok(start >= 0 && end <= passage.text.length && end > start);
  assert.ok(excerpt.includes(spec.quote));
  assert.equal(passage.text.slice(start, end), excerpt);
  if (spec.previousQuote) assert.ok(!passage.text.includes(spec.previousQuote));
  assert.equal((await f.http(root + citation.search, { cookie: '' })).status, 401);
  return [spec.document, start, end];
}

async function traceResult(f, id, protocol, spec, purposes) {
  const { events, execution } = await finishedTrace(f.pool, id);
  const retrievals = events.filter(e => e.stage === 'knowledge.retrieval');
  assert.deepEqual(retrievals.map(e => [e.detail.source, e.status]), [
    ['initial', spec.empty ? 'empty' : 'matched'], ...(spec.supplement ? [['supplemental', 'empty']] : []),
  ]);
  const after = events.slice(events.indexOf(retrievals[0]));
  assert.ok(after.every(e => e.bodyStatus === 'not_captured'));
  const redacted = JSON.stringify(after);
  assert.doesNotMatch(redacted, protectedFields);
  if (spec.math) assert.ok(!redacted.includes(spec.math.expression));
  const expected = ['answer', ...(!spec.empty ? ['knowledge_answer'] : []), ...(spec.math ? ['knowledge_answer'] : []), 'audit'];
  assert.deepEqual(purposes, expected);
  assert.deepEqual(execution.attempts.map(item => [item.purpose, item.protocol, item.protocolFallback]),
    expected.map(p => [p, protocol, false]));
  const calculations = events.filter(e => e.stage === 'tool.result' && e.tool === 'calculate');
  assert.deepEqual(calculations.map(e => e.status), spec.math ? ['ok'] : []);
  const invalid = events.filter(e => e.stage === 'knowledge.validation' && e.status !== 'valid');
  assert.deepEqual(invalid.map(e => [e.detail.phase, e.status]), spec.replaceDuringAudit ? [['post_review', 'source_changed']] : []);
  return { purposes, retrievals: retrievals.map(e => [e.detail.source, e.status, e.detail.count, e.detail.ms]),
    calculations: calculations.length, invalid: invalid.map(e => e.status) };
}

async function ask(t, f, model, protocol, spec, history, thread) {
  const id = randomUUID();
  const path = `${root}/requests/${id}`;
  const program = sourceProgram(protocol, spec, async () => {
    const { request } = await snapshot(f, path);
    assert.deepEqual([request.status, request.answer], ['running', null]);
    assert.deepEqual((await snapshot(f, `${root}/history?threadId=${request.threadId}`)).history, history);
    await spec.replaceDuringAudit?.();
  });
  model.use(program);
  const body = { lifecycle: 'durable', requestId: id, question: spec.question, ...(thread && { threadId: thread }) };
  const stream = frames(await f.http(root, { body, progress: true }));
  const { value: start } = await stream.next();
  assert.deepEqual(start, { type: 'start', id, threadId: thread ?? start.threadId });
  const terminal = [];
  for await (const frame of stream) {
    if (frame.type === 'progress') assert.doesNotMatch(JSON.stringify(frame), protectedFields);
    else terminal.push(frame);
  }
  const { request } = await snapshot(f, path);
  const { rows: turns } = await f.pool.query('SELECT reply FROM conversation_turns WHERE web_request_id=$1', [id]);
  let citation;
  if (spec.refusal) {
    assert.deepEqual([request.status, request.answer], ['failed', null]);
    assert.match(request.error, spec.refusal);
    assert.deepEqual(terminal, [{ type: 'error', status: 'failed', message: request.error }]);
    assert.deepEqual(turns, []);
  } else {
    assert.equal(request.status, 'completed', request.error);
    assert.deepEqual(terminal, [{ type: 'done', answer: request.answer }]);
    assert.deepEqual(turns, [{ reply: request.answer }]);
    citation = await assertCitedAnswer(f, request.answer, spec, program.excerpt());
    history.push({ question: spec.question, reply: request.answer });
  }
  assert.ok(request.progress.steps.some(step => step.kind === 'retrieval' && step.status === 'completed'));
  if (spec.math) assert.ok(request.progress.steps.some(step => step.displayHint === 'math' && step.status === 'completed'));
  assert.deepEqual((await snapshot(f, `${root}/history?threadId=${start.threadId}`)).history, history);
  const trace = await traceResult(f, id, protocol, spec, program.purposes);
  t.diagnostic(JSON.stringify({ source: baseline ? 'before' : 'current', protocol, status: request.status, citation,
    refusal: request.error, durationMs: request.progress.steps.map(({ kind, durationMs }) => [kind, durationMs]),
    ...(spec.math && { receipt: spec.math }), ...trace }));
  return start.threadId;
}

for (const protocol of ['chat', 'responses']) {
  test(`authenticated ${protocol} knowledge across independent uploads`, { timeout: 90000 }, async t => {
    const model = await syntheticModel(t, protocol);
    let upload;
    const client = await fixture(t, async (directory, store) => {
      const args = baseline ? ['-c', baselineWorker, baseline] : undefined;
      const knowledge = scopedKnowledge(t, directory, store.pool, args);
      if (!baseline) Object.assign(knowledge, { travelDemo: true, travelStep: assert.fail });
      upload = await uploadClient(t, store.pool, knowledge);
      store.knowledge = knowledge;
      store.model = () => ({ mode: 'model', agentPolicy: { generationRequests: 3 } });
      store.answer = (reply, ...args) => responder(
        { reply }, { base: model.base, model: 'uploaded-source-fixture', protocol, knowledge },
      )(...args);
    }, { databaseAuth: true });
    const f = { ...client, http: (path, options) => client.http(path, { foreign: true, ...options }) };
    const manualId = await upload('equipment.md', `# 紫铜封口机手册\n\n${manual}`);
    await upload('equipment-peer.md', `# 白银封口机手册\n\n${otherManual}`);
    const employeeId = await upload('staff.md', `# 雾松员工指南\n\n${employee}`);
    await upload('staff-peer.md', `# 雾松交接记录\n\n${otherEmployee}`);
    await upload('public-handoff.md', `# 通用交接范例\n\n${publicEmployee}`);
    const plantFile = 'seeding.md';
    const plan = text => `# 景禾苗圃 🌱\n\n${text}`;
    const firstPlant = await upload(plantFile, plan(planting));
    await upload('seeding-peer.md', plan(otherPlant));
    const privateId = await upload('private-notes.md', privateText, { visibility: 'private' });

    const oldMath = { expression: '12*1234', value: 14808 };
    const newMath = { expression: '12*1056', value: 12672 };
    const plant = { question: plantQuestion, quote: planting, other: otherPlant, document: firstPlant, math: oldMath };
    const history = [];
    let thread, secondPlant;
    const run = (name, spec) => t.test(name, { timeout: 20000 }, async sub => {
      assert.equal((await f.http(`${root}?citation=${privateId}:1`)).status, 404);
      thread = await ask(sub, f, model, protocol, spec, history, thread);
    });
    await run('equipment procedure', { question: manualQuestion, quote: manual, other: otherManual, document: manualId });
    await run('employee guide with explicit organization wording', {
      question: '我们单位临时跨组交接由谁复核？', quote: employee, other: otherEmployee, document: employeeId,
      excluded: publicEmployee,
      ...(baseline && { empty: true, refusal: noEvidence }),
    });
    await run('original planting quantity', plant);
    await run('replacement while the old receipt is being audited', { ...plant, refusal: noEvidence, async replaceDuringAudit() {
      secondPlant = await upload(plantFile, plan(replacement), { replace: firstPlant });
      assert.notEqual(secondPlant, firstPlant);
      const original = history.at(-1);
      assert.equal(original.question, plantQuestion);
      original.citationStates = ['updated'];
    } });
    await run('changed planting quantity in the same thread', {
      ...plant, quote: replacement, previousQuote: planting, excluded: planting, document: secondPlant, math: newMath,
    });
    assert.equal((await f.http(`${root}?citation=${firstPlant}:1`)).status, 404);
    await run('insufficient evidence with one bounded supplement', {
      question: '紫铜封口机的断电冷却时长是多少？', quote: manual, supplement: '断电冷却时长', refusal: noEvidence,
    });
    await run('private evidence never reaches the model', { question: 'ZorvethSeal', empty: true, refusal: noEvidence });
    await upload('equipment-conflict.md', `# 紫铜封口机手册\n\n${conflict}`);
    await run('conflicting equipment instructions', {
      question: manualQuestion, quote: manual, other: conflict, conflict: true, refusal: /资料存在冲突/u,
    });
  });
}
