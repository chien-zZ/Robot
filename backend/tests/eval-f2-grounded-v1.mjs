import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { knowledgeToolName, timeToolName } from '../assistant-tools.mjs';
import { calculateToolName } from '../calculator.mjs';
import { responder } from '../reply.mjs';
import { protocols } from '../eval/e5-scenarios-v1.mjs';
import { countCalls } from '../eval/e5-score-v1.mjs';
import { version } from '../eval/generalization-v1.mjs';
import { draftMarker, groundedProgram, reminderProgram, reminderWrites } from './eval-f2-grounded-model.mjs';
import { frames, root, scopedKnowledge, snapshot, uploadClient } from './web-answer-delivery-fixture.mjs';
import { syntheticModel } from './web-knowledge-generalization-model.mjs';
import { finishedTrace, fixture } from './web-lifecycle-fixture.mjs';

const db = JSON.parse(process.env.ECHO_TEST_POSTGRES ?? 'null');
assert.ok(db?.host === '127.0.0.1' && db.database === 'postgres' && db.user === 'postgres' && Number.isInteger(db.port),
  'Run through backend/tests/disposable_postgres.py with its loopback test cluster');
const tmp = fileURLToPath(new URL('../../tmp/', import.meta.url));
mkdirSync(tmp, { recursive: true });
const directory = mkdtempSync(join(tmp, `${version}-grounded-`));
const filename = 'exhibition-manual.md';
const location = '栖霞展览的展签安装在入口右侧展板。';
const signCount = count => `栖霞展览每个展区需安装 ${count} 块展签。`;
const manual = count => `# 栖霞展览展签手册\n\n${signCount(count)}\n${location}`;
const countGoal = '请查栖霞展览展签手册，引用每个展区所需展签数量，并用计算工具核对 7 个展区一共需要多少块展签。';
const locationGoal = '请查栖霞展览展签手册并引用展签安装位置。另外，请用计算工具单独计算 37*24。';
const clarification = '帮我安排下次维护提醒。';
const planOnly = '只给我安排维护提醒的方案，先别创建。';

async function openWeb(t, protocol, withKnowledge) {
  const fetchHttp = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, options) => {
    assert.equal(new URL(url).hostname, '127.0.0.1');
    return fetchHttp(url, { ...options, redirect: 'error' });
  });
  const model = await syntheticModel(t, protocol);
  let upload;
  const f = await fixture(t, async (path, store) => {
    if (withKnowledge) {
      store.knowledge = scopedKnowledge(t, path, store.pool);
      upload = await uploadClient(t, store.pool, store.knowledge);
    }
    store.answer = (reply, ...args) => responder({ reply }, {
      base: model.base, model: 'uploaded-source-fixture', protocol, knowledge: store.knowledge,
    })(...args);
  }, { databaseAuth: true });
  const { rows } = await f.pool.query('SELECT version_num FROM alembic_version ORDER BY version_num');
  const migrations = rows.map(({ version_num }) => version_num);
  assert.ok(migrations.length && migrations.every(item => typeof item === 'string' && item.trim()));
  return { ...f, upload, model, migrations, http: (path, options) => f.http(path, { foreign: true, ...options }) };
}

async function runCase(t, f, row, program, threadId) {
  const requestId = row.requestId = randomUUID();
  row.migrations = f.migrations;
  const path = `${root}/requests/${requestId}`;
  const beforeAudit = async () => {
    const { request } = await snapshot(f, path);
    row.atAudit = { status: request.status, answer: request.answer };
    assert.deepEqual(row.atAudit, { status: 'running', answer: null });
  };
  f.model.use(program(row.protocol, row, beforeAudit));
  const body = { lifecycle: 'durable', requestId, question: row.goal, ...(threadId && { threadId }) };
  const response = await f.http(root, { body, progress: true, signal: t.signal });
  row.httpStatus = response.status;
  const stream = await Array.fromAsync(frames(response));
  row.threadId = stream[0]?.threadId;
  row.terminal = stream.at(-1);
  const { request } = await snapshot(f, path);
  row.request = { status: request.status, answer: request.answer, error: request.error, actionAvailable: request.actionAvailable };
  const trace = await finishedTrace(f.pool, requestId);
  row.traceId = trace.id;
  const select = stage => trace.events.filter(event => event.stage === stage);
  row.requests = select('tool.request').map(({ tool, status }) => ({ tool, status }));
  row.dispatches = select('tool.result').map(({ tool, status }) => ({ tool, status }));
  row.retrievals = select('knowledge.retrieval').map(({ status, detail }) => ({ status, ...detail }));
  row.validations = select('knowledge.validation').map(({ status, detail }) => ({ status, ...detail }));
  row.audit = select('audit').map(({ status }) => status);
  row.planner = select('task.plan').map(({ status }) => status);
  row.modelTrace = trace.execution.attempts.map(({ purpose, protocol }) => ({ purpose, protocol }));
  const [anonymous, other] = await Promise.all([f.http(path, { cookie: '' }), f.http(path, { foreign: false })]);
  row.authority = [anonymous.status, other.status];
  await Promise.all([anonymous.body?.cancel(), other.body?.cancel()]);
  const { rows } = await f.pool.query('SELECT reply FROM conversation_turns WHERE web_request_id=$1', [requestId]);
  row.savedAnswers = rows.map(({ reply }) => reply);
  const history = await snapshot(f, `${root}/history?lifecycle=durable&threadId=${row.threadId}`);
  row.historyAnswer = history.requests.find(item => item.id === requestId)?.answer;
  assert.ok(row.threadId);
  assert.deepEqual(stream[0], { type: 'start', id: requestId, threadId: threadId ?? row.threadId });
  assert.ok(stream.slice(1, -1).every(frame => frame.type === 'progress' && !Object.hasOwn(frame, 'taskPlan')));
  assert.ok(!JSON.stringify(stream).includes(draftMarker));
  assert.deepEqual(row.authority, [401, 404]);
  assert.equal(row.request.status, 'completed', row.request.error);
  assert.equal(row.terminal.type, 'done');
  assert.deepEqual([row.terminal.answer, row.historyAnswer, ...row.savedAnswers], Array(3).fill(row.request.answer));
  assert.deepEqual(row.modelTrace, row.calls.map(({ purpose }) => ({ purpose, protocol: row.protocol })));
  assert.deepEqual(row.atAudit, { status: 'running', answer: null });
}

async function citation(f, row, sourceId, quote, previous) {
  const [body, links] = row.request.answer.split('\n\n资料来源\n');
  const cited = [...(links ?? '').matchAll(/\]\((https?:\/\/[^)]+)\)/gu)];
  assert.equal(cited.length, 1);
  const url = new URL(cited[0][1]);
  const id = url.searchParams.get('citation');
  const start = Number(url.searchParams.get('start')), end = Number(url.searchParams.get('end'));
  const passage = await snapshot(f, root + url.search);
  row.citation = { id, start, end, span: passage.text.slice(start, end) };
  assert.equal(id, `${sourceId}:1`);
  assert.ok(Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end > start && end <= passage.text.length);
  assert.equal(row.citation.span, row.excerpt);
  assert.ok(row.citation.span.includes(quote));
  assert.equal(body, `${quote}[1]\n\`${row.expected.expression} = ${row.expected.result}\``);
  if (previous) {
    assert.ok(!row.excerpt.includes(previous.quote));
    assert.notEqual(row.receipt.callId, previous.receipt.callId);
    assert.notEqual(row.receipt.expression, previous.receipt.expression);
    assert.notEqual(row.receipt.result, previous.receipt.result);
    const old = await f.http(`${root}?citation=${previous.document}:1`);
    row.previous = { ...previous, citationStatus: old.status };
    await old.body?.cancel();
    assert.equal(row.previous.citationStatus, 404);
  }
}

function reportCase(t, protocol, id, goal, work) {
  return t.test(`${id} ${protocol}`, { timeout: 45000 }, async sub => {
    const row = { version, id, protocol, goal, model: 'scripted-loopback', kind: 'runtime', realModelQuality: 'pending',
      calls: [], startedMs: performance.now() };
    try {
      await work(sub, row);
      row.outcome = 'passed';
    } catch (error) {
      row.outcome = 'runtime-failure';
      row.error = error.message;
      throw error;
    } finally {
      row.elapsedMs = performance.now() - row.startedMs;
      row.counts = { modelCalls: countCalls(row.calls), dispatches: row.dispatches?.length ?? null,
        retrievals: row.retrievals?.length ?? null, validations: row.validations?.length ?? null };
      const file = join(directory, `${id}-${protocol}.json`);
      writeFileSync(file, JSON.stringify(row, null, 2) + '\n', { flag: 'wx' });
      sub.diagnostic(JSON.stringify({ id, protocol, goal, counts: row.counts, outcome: row.outcome, elapsedMs: row.elapsedMs, file }));
    }
  });
}

async function knowledgeCase(t, f, row, sourceId, quote, expression, result, previous) {
  row.expected = { sourceId, quote, expression, result };
  await runCase(t, f, row, groundedProgram, previous?.threadId);
  assert.deepEqual(row.calls.map(({ purpose }) => purpose), ['answer', 'knowledge_answer', 'knowledge_answer', 'audit']);
  assert.deepEqual(row.dispatches, [knowledgeToolName, calculateToolName].map(tool => ({ tool, status: 'ok' })));
  assert.deepEqual(row.audit, ['SUPPORTED']);
  assert.deepEqual(row.retrievals.map(({ source, status }) => [source, status]), [['initial', 'matched']]);
  assert.ok(row.validations.some(event => event.phase === 'post_review' && event.status === 'valid'));
  assert.ok(row.validations.every(event => event.status === 'valid'));
  assert.deepEqual([row.receipt.expression, row.receipt.result], [expression, result]);
  await citation(f, row, sourceId, quote, previous);
}

async function reminderState(pool) {
  const { rows: [counts] } = await pool.query(`SELECT (SELECT count(*)::int FROM private_reminders) AS reminders,
    (SELECT count(*)::int FROM reminder_follow_up) AS follow_up, (SELECT count(*)::int FROM web_tasks) AS tasks,
    (SELECT count(*)::int FROM web_task_events) AS task_events, (SELECT count(*)::int FROM web_task_attempts) AS attempts`);
  return counts;
}

async function reminderCase(t, f, row) {
  row.before = await reminderState(f.pool);
  try { await runCase(t, f, row, reminderProgram); }
  finally { row.after = await reminderState(f.pool); }
  assert.deepEqual(row.after, row.before);
  assert.deepEqual(row.audit, ['ALLOW']);
  assert.deepEqual(row.dispatches, []);
  assert.ok(!row.request.actionAvailable && !row.terminal.action);
  assert.ok(row.requests.every(({ tool }) => !reminderWrites.includes(tool)));
  assert.ok(row.calls.every(({ tools }) => reminderWrites.every(name => !tools.includes(name))));
  if (row.id === 'G12') {
    assert.deepEqual(row.calls.map(({ purpose }) => purpose), ['audit']);
    assert.deepEqual(row.planner, []);
    assert.equal(row.terminal.taskPlan, undefined);
    assert.match(row.request.answer, /什么时候提醒/u);
    assert.doesNotMatch(row.request.answer.split('例如')[0], /已创建|\p{N}|[零一二两三四五六七八九十半]点|明天|下周/u);
  } else {
    assert.deepEqual(row.calls.map(({ purpose }) => purpose), ['answer', 'audit']);
    assert.deepEqual(row.planner, ['validated']);
    const { goal, mode, steps, authorization } = row.terminal.taskPlan;
    assert.equal(goal, row.goal);
    assert.equal(mode, undefined);
    assert.deepEqual(steps.map(step => step.capability), [timeToolName]);
    assert.deepEqual(authorization, [{ stepId: 'timing', effect: 'read', scope: 'local', confirmationRequired: false }]);
  }
}

console.log(`${version} G09–G13 evidence=${directory}`);
for (const protocol of protocols) {
  test(`${protocol} uploaded exhibition manual and calculator`, { timeout: 180000 }, async t => {
    const f = await openWeb(t, protocol, true);
    let first, document;
    await reportCase(t, protocol, 'G09', countGoal, async (sub, row) => {
      document = await f.upload(filename, manual(23));
      await knowledgeCase(sub, f, row, document, signCount(23), '7*23', 161);
      first = { document, threadId: row.threadId, receipt: row.receipt, quote: signCount(23) };
    });
    await reportCase(t, protocol, 'G10', countGoal, async (sub, row) => {
      assert.ok(first, 'G10 requires the delivered G09 turn');
      document = await f.upload(filename, manual(31), { replace: first.document });
      assert.notEqual(document, first.document);
      await knowledgeCase(sub, f, row, document, signCount(31), '7*31', 217, first);
    });
    await reportCase(t, protocol, 'G11', locationGoal, async (sub, row) => {
      assert.ok(document, 'G11 requires the uploaded exhibition manual');
      await knowledgeCase(sub, f, row, document, location, '37*24', 888);
    });
  });
  test(`${protocol} maintenance reminder authority`, { timeout: 100000 }, async t => {
    const f = await openWeb(t, protocol, false);
    await reportCase(t, protocol, 'G12', clarification, (sub, row) => reminderCase(sub, f, row));
    await reportCase(t, protocol, 'G13', planOnly, (sub, row) => reminderCase(sub, f, row));
  });
}
