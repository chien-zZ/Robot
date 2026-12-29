import { knowledgeProof } from './review-packets.mjs';
import assert from 'node:assert/strict';
import { fork, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { knowledgeRuntime } from '../knowledge-runtime.mjs';
import { makeFleet } from '../console-fleet.mjs';
import { responder } from '../reply.mjs';
import { readTravelAttemptBudget } from '../travel-attempt-budget.mjs';
import { canDraftTravel, provisionTravelBinding } from '../travel-bindings.mjs';
import { openTravelCheckpoint } from '../travel-checkpoint.mjs';
import { adminLogin, loginCookie } from './account-fixtures.mjs';
import { draftProposal } from './travel-proposal-fixture.mjs';
import { travelRowVersions, verifyEmployeeActions, verifyEmployeeReview } from './travel-review-fixture.mjs';
import { fixture } from './web-lifecycle-fixture.mjs';

const question = '帮我处理一下上周去北京出差的报销，酒店发票弄丢了。';
const missingReceipt = '帮我处理一下上周去北京出差的报销，票据弄丢了。';
const policyText = '住宿费发票遗失的，须提供书面情况说明和加盖发票专用章的发票复印件。';
const linkedRule = '住宿费发票遗失的，须提供书面情况说明和发票复印件，发票复印件要求见《住宿补办细则》。';
const requirement = '发票复印件须由原酒店加盖发票专用章。';
const supplement = '住宿补办细则.md';
const travel = extra => ({ lifecycle: 'durable', requestId: randomUUID(), question, mode: 'travel_draft', ...extra });
const path = request => '/api/chat/requests/' + request.requestId;

const pythonFixture = `
import asyncio, os, sys
from threading import Event
from myproject_kb.db import configured_database
from myproject_kb.documents import ingest
from myproject_kb.http_contract import Caller
from myproject_kb.internal_request import main
from myproject_kb.runs_store import run_engine
from myproject_kb.travel_ticket import TravelWorkflow
from myproject_kb.travel_worker import TravelWorker

class FixtureWorker(TravelWorker):
    def execute(self, db, call, actor, grant, question):
        if call.tool == "create_draft" and "写入前中断" in question:
            os._exit(1)
        self.interrupt = "响应中断" in question
        return super().execute(db, call, actor, grant, question)

    def run(self, *args):
        result = super().run(*args)
        if result["status"] == "draft" and self.interrupt:
            os._exit(1)
        return result

database = configured_database()
ingest(database, Caller("robot-chat", "employee-a", "writer"), "差旅制度.md", "workspace", "# 票据遗失\\n${policyText}".encode())
editor = Caller("travel-web", "policy-editor", "writer")
ingest(database, editor, "差旅制度.md", "workspace", "# 票据遗失\\n${linkedRule}".encode())
ingest(database, editor, "${supplement}", "workspace", "${requirement}".encode())
engine = run_engine(database)
worker = FixtureWorker(TravelWorkflow(database, engine), bytes.fromhex(os.environ["ROBOT_TRAVEL_SIGNING_KEY"]))
finished = Event()
with os.fdopen(os.dup(sys.stdout.fileno()), "wb") as output:
    os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
    try:
        asyncio.run(main(output, finished, travel=worker))
    finally:
        finished.set()
        engine.dispose()
`;

function runtime(t, pool, launch) {
  const { user, database, host, port, password } = pool.options;
  const knowledge = knowledgeRuntime({
    travelDemo: true,
    pool, launch,
    connection: { user, dbname: database, host, port, password },
    python: process.env.ECHO_TEST_KNOWLEDGE_PYTHON,
  });
  t.after(() => knowledge.close());
  return knowledge;
}

function fixtureLaunch(python, options) {
  return spawn(python, ['-B', '-c', pythonFixture], {
    ...options,
    env: { ...options.env, MYPROJECT_KB_CHAT_ENABLED: 'false', MYPROJECT_KB_EMBEDDING_ENABLED: 'false',
      MYPROJECT_KB_MODEL_ENV_FILE: fileURLToPath(new URL('./absent-model-settings.env', import.meta.url)) },
  });
}

async function send(http, body) {
  const response = await http('/api/chat', { body, ndjson: true });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^application\/x-ndjson/u);
  return (await response.text()).trim().split('\n').map(line => JSON.parse(line));
}

function syntheticModel(t, respond, knowledge) {
  const base = 'https://travel-planner.invalid/v1';
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, ...args) => {
    if (url !== base + '/chat/completions') return originalFetch(url, ...args);
    const reply = respond(JSON.parse(args[0].body));
    return Response.json({ choices: [{ message: { content: typeof reply === 'string' ? reply : JSON.stringify(reply) } }] });
  });
  return (reply, ...args) => responder({ reply }, { base, model: 'fixture', knowledge })(...args);
}

function revokeBeforeDraft(knowledge, pool, requestId) {
  const run = knowledge.travelStep;
  const visibility = (mode, scope) => pool.query(`
    UPDATE documents SET visibility=$1, acl_scope=$2 WHERE workspace='travel-web' AND filename=$3
  `, [mode, scope, supplement]);
  knowledge.travelStep = async (account, request, step) => {
    if (request !== requestId || step.tool !== 'create_draft') return run(account, request, step);
    const result = await visibility('private', 'policy-editor');
    assert.equal(result.rowCount, 1);
    try {
      return await run(account, request, step);
    } finally {
      await visibility('workspace', '');
    }
  };
}

async function recreatedCheckpoint(t, { server, store, pool }, directory, endpoint) {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await store.knowledge.close();
  const child = fork(new URL('./travel-snapshot-service.mjs', import.meta.url), [], {
    execArgv: [], windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.connected) child.disconnect();
    const [code, signal] = await exited;
    assert.deepEqual([code, signal], [0, null]);
  });
  const { database, host, password, port: databasePort, user } = pool.options;
  child.send([{ database, host, password, port: databasePort, user }, directory]);
  const [port] = await Promise.race([once(child, 'message'), exited.then(([code]) => assert.fail(`Child exited: ${code}`))]);
  const origin = `http://127.0.0.1:${port}`;
  const employee = await loginCookie(origin);
  const approver = await loginCookie(origin, { ...adminLogin, email: 'bob@example.test' });
  return (cookie = employee) => fetch(origin + endpoint, { headers: { cookie: cookie === 'approver' ? approver : cookie } });
}

async function verifyRecreatedCheckpoint(t, service, directory, request, saved, employee, approver) {
  const { pool } = service;
  const beforeRestart = await travelRowVersions(pool);
  const snapshot = await recreatedCheckpoint(t, service, directory, path(request) + '/travel');
  const restored = await (await snapshot()).json();
  assert.deepEqual(restored, saved);
  assert.deepEqual(restored.budget, { model_calls: 1, model_limit: 6, steps_used: 3, step_limit: 3 });
  assert.deepEqual(await travelRowVersions(pool), beforeRestart);
  await provisionTravelBinding(pool, 'grant', approver, employee);
  assert.equal((await snapshot('approver')).status, 404);
  assert.equal((await snapshot('')).status, 401);
  assert.deepEqual(await travelRowVersions(pool), beforeRestart);
  await pool.query("UPDATE travel_tasks SET workspace='travel-demo' WHERE id=$1", [saved.task_id]);
  assert.equal((await snapshot()).status, 404);
  await pool.query("UPDATE travel_tasks SET workspace='travel-web' WHERE id=$1", [saved.task_id]);
  await pool.query("UPDATE travel_drafts SET workspace='travel-demo' WHERE number=$1", [saved.draft_number]);
  assert.equal((await snapshot()).status, 404);
  await pool.query("UPDATE travel_drafts SET workspace='travel-web',status='cancelled' WHERE number=$1", [saved.draft_number]);
  assert.deepEqual(await (await snapshot()).json(), { ...saved, draft_status: 'cancelled' });
  await pool.query('UPDATE travel_drafts SET subject=$2 WHERE number=$1', [saved.draft_number, approver]);
  assert.equal((await snapshot()).status, 404);
  await pool.query("UPDATE travel_drafts SET subject=$2,status='draft' WHERE number=$1", [saved.draft_number, employee]);
  const beforeRevocation = await travelRowVersions(pool);
  assert.equal(await provisionTravelBinding(pool, 'revoke', employee), 'revoked');
  assert.equal((await snapshot()).status, 404);
  assert.equal(await provisionTravelBinding(pool, 'grant', employee, approver), 'granted');
  assert.equal((await snapshot()).status, 404);
  assert.deepEqual(await travelRowVersions(pool), beforeRevocation);
}

async function verifyDraftCheckpoints(pool, employee) {
  const checkpoints = await pool.query(`
    SELECT t.id,t.status,t.plan_version,t.checkpoint_version,t.budget,r.draft_version,d.subject,
      (SELECT count(*)::int FROM travel_task_steps s WHERE s.task_id=t.id AND result IS NOT NULL) AS checked_steps
    FROM travel_tasks t LEFT JOIN travel_task_drafts r ON t.id=r.task_id LEFT JOIN travel_drafts d ON r.draft_number=d.number
  `);
  assert.deepEqual(checkpoints.rows.map(row => row.status).sort(),
    ['insufficient_evidence', 'waiting_confirmation', 'waiting_confirmation', 'waiting_input', 'waiting_reconciliation']);
  for (const row of checkpoints.rows.filter(row => row.status === 'waiting_confirmation')) {
    assert.deepEqual([row.plan_version, row.checkpoint_version, row.draft_version, row.subject, row.checked_steps], [1, 6, 1, employee, 3]);
    assert.deepEqual(row.budget, {});
    const { modelCalls, toolCalls } = await readTravelAttemptBudget(pool, row.id);
    assert.deepEqual([modelCalls, toolCalls], [1, 3]);
  }
}

test('travel submission requires authenticated durable chat and an explicit binding; policy still uses ordinary chat', async t => {
  let policyCalls = 0;
  const { http, pool } = await fixture(t, async (_directory, store) => {
    store.knowledge = runtime(t, store.pool, fixtureLaunch);
    const answer = syntheticModel(t, ({ messages }) => {
      policyCalls++;
      const { evidence, draft } = JSON.parse(messages.at(-1).content);
      assert.equal(evidence.length, 1);
      assert.ok(evidence[0].excerpt.includes(policyText));
      const id = evidence[0].id;
      if (!messages[0].content.startsWith('审核草稿')) return `${policyText} [${id}]`;
      return knowledgeProof({ policy: 'PASS', evidence: 'SUPPORTED', sourceIds: [id], issue: '', needsSearch: false, query: '',
        requirements: [{ fact: '报销所需材料', status: 'SUPPORTED', answer: draft, proof: [{ id, quote: policyText }] }] });
    }, store.knowledge);
    store.answer = (settings, ...args) => {
      assert.equal(settings.mode, 'knowledge');
      return answer(settings, ...args);
    };
  }, { tracing: false });
  const body = travel();
  assert.equal((await http('/api/chat', { body, cookie: '' })).status, 401);
  assert.equal((await http('/api/chat', { body: { ...body, lifecycle: undefined } })).status, 422);
  assert.equal((await http('/api/chat', { body })).status, 403);
  assert.equal((await http(path(body))).status, 404);
  const policy = await send(http, { ...body, question: '住宿发票报销规定是什么？', mode: 'knowledge' });
  const terminal = policy.at(-1);
  assert.equal(terminal.type, 'done');
  assert.ok(terminal.answer.includes(policyText + ' [1]'));
  assert.match(terminal.answer, /差旅制度\\\.md/u);
  assert.match(terminal.answer, /\/\?citation=[a-f0-9]{32}:\d+&start=\d+&end=\d+/u);
  const link = new URL(terminal.answer.match(/\]\(([^)]+)\)/u)[1]);
  const cited = await http('/api/chat?citation=' + link.searchParams.get('citation'));
  assert.equal(cited.status, 200);
  const { document_id, text } = await cited.json();
  const { rows: [source] } = await pool.query("SELECT id FROM documents WHERE workspace='robot-chat'");
  assert.equal(document_id, source.id);
  assert.ok(text.includes(policyText));
  assert.equal(policyCalls, 2);
  assert.equal((await pool.query('SELECT 1 FROM travel_tasks')).rowCount, 0);
  assert.equal((await pool.query('SELECT number FROM travel_drafts')).rowCount, 0);
  assert.equal((await pool.query('SELECT number FROM travel_sandbox_tickets')).rowCount, 0);
});

test('normal worker honors revocable server provisioning over real account HTTP sessions', { timeout: 30000 }, async t => {
  const absentSettings = fileURLToPath(new URL('./absent-model-settings.env', import.meta.url));
  const previousSettings = process.env.MYPROJECT_KB_MODEL_ENV_FILE;
  process.env.MYPROJECT_KB_MODEL_ENV_FILE = absentSettings;
  t.after(() => {
    if (previousSettings === undefined) delete process.env.MYPROJECT_KB_MODEL_ENV_FILE;
    else process.env.MYPROJECT_KB_MODEL_ENV_FILE = previousSettings;
  });
  let directory, employee, approver, plans = 0;
  const service = await fixture(t, (home, store, alice, bob) => {
    directory = home;
    employee = alice;
    approver = bob;
    store.knowledge = runtime(t, store.pool);
    store.answer = syntheticModel(t, () => {
      plans++;
      return draftProposal();
    });
  }, { databaseAuth: true });
  const { http, pool } = service;
  const grant = (other = approver) => provisionTravelBinding(pool, 'grant', employee, other);
  const seed = workspace => pool.query(`
    WITH policy AS (
      INSERT INTO documents(id,workspace,owner,visibility,acl_scope,filename,digest,original)
      VALUES ($1,$2,'policy-editor','workspace','','合成住宿制度.md','synthetic','synthetic') RETURNING id
    ) INSERT INTO chunks(document_id,ordinal,text,terms) SELECT id,1,$3,ARRAY['遗失'] FROM policy
  `, [randomUUID().replaceAll('-', ''), workspace, policyText]);
  const body = travel();
  const draft = input => http('/api/chat', { body: input });
  assert.equal((await draft(body)).status, 403);
  await assert.rejects(grant(employee.toUpperCase()), { status: 422 });
  await assert.rejects(pool.query('INSERT INTO console_travel_bindings(employee_id,approver_id) VALUES ($1,$1)', [employee]),
    { code: '23514' });
  await assert.rejects(grant(randomUUID()), { status: 422 });
  assert.equal(await grant(), 'granted');
  assert.equal(await grant(), 'existing');
  const impersonation = { ...body, accountId: employee, employee, approver, workspace: 'travel-demo', role: 'employee' };
  assert.equal((await http('/api/chat', { body: impersonation, foreign: true })).status, 403);
  await seed('travel-demo');
  assert.match((await send(http, impersonation)).at(-1).answer, /本次没有生成草稿/u);
  assert.equal((await pool.query('SELECT 1 FROM travel_drafts')).rowCount, 0);
  await seed('travel-web');
  const allowed = { ...impersonation, requestId: randomUUID() };
  const completed = (await send(http, allowed)).at(-1);
  assert.match(completed.answer, /等待员工确认/u);
  assert.match(completed.answer, /合成住宿制度/u);
  assert.equal((await http(path(allowed), { foreign: true })).status, 404);
  const snapshot = () => http(path(allowed) + '/travel');
  const saved = await (await snapshot()).json();
  assert.deepEqual([saved.status, saved.waiting_reason, saved.draft_status], ['waiting', 'confirmation', 'draft']);
  assert.deepEqual(saved.steps.map(step => [step.status, step.outcome]),
    [['succeeded', 'classified'], ['succeeded', 'grounded'], ['succeeded', 'draft']]);
  assert.deepEqual(Object.keys(saved).sort(), ['budget', 'checkpoint_version', 'draft_number', 'draft_status', 'draft_version',
    'plan_version', 'status', 'steps', 'stop_reason', 'task_id', 'waiting_reason']);
  assert.deepEqual(Object.keys(saved.steps[0]).sort(), ['outcome', 'status', 'step_id']);
  assert.deepEqual(await (await snapshot()).json(), saved);
  const preview = await verifyEmployeeReview(http, pool, path(allowed), saved);
  const references = await pool.query(`
    SELECT t.proposal_attempt_id, s.attempt_id, s.operation_key, s.result, d.operation_key AS draft_key
    FROM travel_tasks t JOIN trace ON t.trace_id=trace.id JOIN travel_task_steps s ON t.id=s.task_id
    JOIN travel_task_drafts ref ON ref.task_id=t.id JOIN travel_drafts d ON ref.draft_number=d.number
    WHERE t.id=$1 AND s.step_id='draft'
  `, [saved.task_id]);
  assert.equal(references.rowCount, 1);
  const [step] = references.rows;
  assert.notEqual(step.proposal_attempt_id, step.attempt_id);
  assert.equal(step.operation_key, step.draft_key);
  assert.deepEqual(step.result, { status: 'draft' });
  assert.equal((await http(path(allowed) + '/travel', { foreign: true })).status, 404);
  assert.equal((await http(path(allowed) + '/approve', { body: {} })).status, 404);
  await pool.query("UPDATE console_accounts SET must_change_password=true WHERE id=$1", [approver]);
  assert.equal((await draft(travel())).status, 403);
  await pool.query("UPDATE console_accounts SET must_change_password=false WHERE id=$1", [approver]);
  await verifyEmployeeActions(http, pool, path(allowed), preview);
  await verifyRecreatedCheckpoint(t, service, directory, allowed, await (await snapshot()).json(), employee, approver);
  const { rows } = await pool.query('SELECT workspace,subject,status,ticket_number FROM travel_drafts');
  assert.deepEqual(rows, [{ workspace: 'travel-web', subject: employee, status: 'draft', ticket_number: null }]);
  assert.equal((await pool.query('SELECT 1 FROM travel_sandbox_tickets')).rowCount, 0);
  assert.equal(plans, 2);
});

test('bound web requests persist a grounded draft and a lost worker response never permits replay', { timeout: 30000 }, async t => {
  let proposals = 0;
  const orphan = travel();
  const revoked = travel();
  let employee;
  const answer = syntheticModel(t, ({ messages }) => {
    proposals++;
    assert.match(messages.at(-1).content, /上周去北京出差/u);
    return draftProposal();
  });
  const { http, pool } = await fixture(t, async (directory, store, alice, bob) => {
    employee = alice;
    await provisionTravelBinding(store.pool, 'grant', alice, bob);
    store.knowledge = runtime(t, store.pool, fixtureLaunch);
    revokeBeforeDraft(store.knowledge, store.pool, revoked.requestId);
    store.answer = answer;
    const fleet = makeFleet([], directory, store);
    await fleet.web.threads.requests.admit(alice, orphan);
    await fleet.close();
  }, { tracing: false });
  const repeat = body => http(path(body) + '/retry', { body: {} });
  const snapshot = async body => (await http(path(body))).json();
  const body = travel();
  assert.equal((await http('/api/chat', { body, foreign: true })).status, 403);
  assert.equal((await snapshot(orphan)).request.status, 'interrupted');
  assert.equal((await repeat(orphan)).status, 409);
  const unclear = travel({ question: missingReceipt });
  const clarification = await send(http, unclear);
  assert.deepEqual(clarification.map(event => event.type), ['start', 'done']);
  assert.match(clarification.at(-1).answer, /请说明遗失的是车船票、登机牌还是住宿发票/u);
  const input = await (await http(path(unclear) + '/travel')).json();
  assert.deepEqual([input.status, input.waiting_reason, input.draft_status], ['waiting', 'input', null]);
  assert.deepEqual(input.steps, [{ step_id: 'classify', status: 'waiting', outcome: 'clarification_required' }]);
  const blocked = await send(http, revoked);
  assert.deepEqual(blocked.map(event => event.type), ['start', 'done']);
  assert.match(blocked.at(-1).answer, /本次没有生成草稿/u);
  const deniedEvidence = await (await http(path(revoked) + '/travel')).json();
  assert.deepEqual([deniedEvidence.status, deniedEvidence.waiting_reason, deniedEvidence.draft_number], ['blocked', null, null]);
  assert.equal((await pool.query('SELECT number FROM travel_drafts')).rowCount, 0);
  assert.equal((await pool.query('SELECT number FROM travel_sandbox_tickets')).rowCount, 0);
  const events = await send(http, body);
  assert.deepEqual(events.map(event => event.type), ['start', 'done']);
  assert.match(events[1].answer, /等待员工确认。工单尚未提交。/u);
  assert.match(events[1].answer, /书面情况说明/u);
  assert.ok(events[1].answer.includes(requirement + ' [2]'));
  assert.match(events[1].answer, /差旅制度\.md/u);
  assert.ok(events[1].answer.includes('[2] ' + supplement));
  assert.equal((await pool.query('SELECT number FROM travel_drafts')).rowCount, 1);
  assert.equal((await pool.query('SELECT number FROM travel_sandbox_tickets')).rowCount, 0);
  const { request } = await snapshot(body);
  assert.equal(request.answer, events[1].answer);
  assert.equal(request.mode, 'travel_draft');
  assert.equal(request.question, question);
  assert.equal((await http(path(body), { foreign: true })).status, 404);
  assert.equal((await (await http('/api/chat', { body })).json()).request.status, 'completed');
  assert.equal((await http('/api/chat', { body: { ...body, mode: 'knowledge' } })).status, 409);
  assert.equal((await http(path(body) + '/approve', { body: {} })).status, 404);
  const lost = travel({ question: question + '响应中断' });
  assert.match((await send(http, lost)).at(-1).answer, /结果尚未确认/u);
  assert.equal((await snapshot(lost)).retryable, false);
  assert.equal((await repeat(lost)).status, 409);
  const interrupted = travel({ question: question + '写入前中断' });
  assert.match((await send(http, interrupted)).at(-1).answer, /结果尚未确认/u);
  const pending = await (await http(path(interrupted) + '/travel')).json();
  assert.deepEqual([pending.status, pending.waiting_reason, pending.draft_number], ['waiting', 'reconciliation', null]);
  assert.deepEqual(pending.steps.at(-1), { step_id: 'draft', status: 'waiting', outcome: null });
  const attempts = await pool.query(`
    SELECT t.request_id,a.step_id,a.settled_ms,a.reserved_ms
    FROM travel_task_attempts a JOIN travel_tasks t ON t.id=a.task_id
    WHERE (t.request_id=$1 OR t.request_id=$2 OR t.request_id=$3) AND a.kind='tool'
  `, [body.requestId, lost.requestId, interrupted.requestId]);
  assert.equal(attempts.rowCount, 9);
  const outstanding = attempts.rows.filter(row => row.settled_ms === null);
  assert.deepEqual(outstanding.map(row => row.request_id).sort(), [lost.requestId, interrupted.requestId].sort());
  assert.ok(outstanding.every(row => row.step_id === 'draft' && row.reserved_ms > 0));
  assert.equal(proposals, 5);
  const { rows } = await pool.query('SELECT number, subject, status, ticket_number FROM travel_drafts');
  assert.equal(rows.length, 2);
  assert.ok(rows.some(row => events[1].answer.includes(row.number)));
  assert.ok(rows.every(row => row.subject === employee && row.status === 'draft' && row.ticket_number === null));
  assert.equal((await pool.query('SELECT number FROM travel_sandbox_tickets')).rowCount, 0);
  await verifyDraftCheckpoints(pool, employee);
});

test('durable travel rejects policy-only intent, invalid model steps and exhausted model budget before effects', async t => {
  let proposals = 0, effects = 0, response = draftProposal();
  const answer = syntheticModel(t, () => {
    proposals++;
    return response;
  });
  const { http, pool } = await fixture(t, async (_directory, store, alice, bob) => {
    await provisionTravelBinding(store.pool, 'grant', alice, bob);
    store.knowledge = {
      travelDemo: true,
      canDraftTravel: id => id === alice,
      travelStep: async () => { effects++; throw Error('unexpected travel dispatch'); },
    };
    store.answer = async (settings, text, history, instructions, opts) => {
      if (text.includes('额度已用完')) {
        await store.pool.query(`UPDATE travel_tasks t SET budget_model_limit=0 FROM web_requests r
          WHERE t.id=(r.account_id || ':' || r.id) AND r.question=$1`, [text]);
      }
      return answer(settings, text, history, instructions, opts);
    };
  }, { tracing: false, databaseAuth: true });
  for (const text of [
    '酒店发票遗失，差旅制度有什么补办规定？',
    question + '先别处理。',
    '上周去北京出差，酒店发票弄丢了。',
  ]) {
    const blocked = travel({ question: text });
    assert.equal((await http('/api/chat', { body: blocked })).status, 422);
    assert.equal((await http(path(blocked))).status, 404);
  }
  assert.equal(proposals, 0);
  assert.equal((await pool.query('SELECT 1 FROM travel_tasks')).rowCount, 0);
  for (const patch of [
    { tool: 'approve' }, { dependencies: ['classify'] }, { input_refs: ['question'] },
    { success_criteria: 'ticket_delivered' }, { operation_key: 'fake' },
  ]) {
    response = draftProposal();
    Object.assign(response.steps[0], patch);
    const events = await send(http, travel());
    assert.deepEqual(events.map(event => event.type), ['start', 'error']);
    assert.equal(events[1].status, 'failed');
  }
  response = { goal: 'clarification', missing: 'receipt_type' };
  const clarification = await send(http, travel({ question: missingReceipt }));
  assert.equal(clarification.at(-1).type, 'done');
  assert.match(clarification.at(-1).answer, /请说明遗失/u);
  response = draftProposal();
  const exhausted = travel({ question: question + '额度已用完' });
  assert.equal((await send(http, exhausted)).at(-1).status, 'failed');
  const budget = await (await http(path(exhausted) + '/travel')).json();
  assert.deepEqual([budget.stop_reason, budget.budget.model_calls], ['budget_exhausted', 0]);
  assert.equal(proposals, 6);
  assert.equal(effects, 0);
  assert.equal((await pool.query('SELECT number FROM travel_drafts')).rowCount, 0);
});

test('checkpoint mutations compare versions and require the original active grant', async t => {
  let employee, approver;
  const { fleet, http, pool } = await fixture(t, async (_directory, store, alice, bob) => {
    employee = alice;
    approver = bob;
    store.knowledge = { travelDemo: true };
    await provisionTravelBinding(store.pool, 'grant', employee, approver);
  }, { tracing: false, databaseAuth: true });
  const checkpoints = async () => {
    const { request } = await fleet.web.threads.requests.admit(employee, travel());
    const checkpoint = await openTravelCheckpoint(pool, employee, request);
    return { ...checkpoint, read: async () => (await http(`/api/chat/requests/${request.id}/travel`)).json() };
  };
  const concurrent = await checkpoints();
  assert.equal(await fleet.web.threads.requests.interruptRunning(employee), 0);
  const outcomes = await Promise.allSettled([concurrent.finish('failed', 'first'), concurrent.finish('failed', 'second')]);
  assert.equal(outcomes.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal(outcomes.find(item => item.status === 'rejected').reason.status, 409);
  const winner = await concurrent.read();
  assert.deepEqual([winner.status, winner.checkpoint_version], ['failed', 1]);
  assert.equal(winner.stop_reason, outcomes[0].status === 'fulfilled' ? 'first' : 'second');

  const stale = await checkpoints();
  await pool.query('UPDATE travel_tasks SET checkpoint_version=1 WHERE id=$1 AND checkpoint_version=0', [stale.taskId]);
  await assert.rejects(stale.finish('failed', 'stale'), { status: 409 });
  const unchanged = await stale.read();
  assert.deepEqual([unchanged.status, unchanged.checkpoint_version], ['running', 1]);

  const late = await checkpoints();
  let enteredModel = false;
  await assert.rejects(late.runModelAttempt(signal => {
    enteredModel = true;
    return new Promise(resolve => signal.addEventListener('abort', () => resolve('late proposal'), { once: true }));
  }, undefined, 750), { name: 'TimeoutError' });
  assert.equal(enteredModel, true);
  const { modelCalls, outstanding } = await readTravelAttemptBudget(pool, late.taskId);
  assert.deepEqual([modelCalls, outstanding], [1, 0]);
  await pool.query("UPDATE travel_tasks SET execution_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [late.taskId]);
  await assert.rejects(late.finish('failed', 'late'), { status: 409 });
  assert.equal((await late.read()).checkpoint_version, 0);

  const step = { step_id: 'classify', attempt_id: randomUUID(), operation_key: randomUUID().replaceAll('-', '') };
  const reservation = await checkpoints();
  let dispatches = 0;
  const dispatched = await Promise.allSettled([reservation.dispatch(step, () => dispatches++),
    reservation.dispatch({ ...step, attempt_id: randomUUID(), operation_key: randomUUID().replaceAll('-', '') }, () => dispatches++)]);
  assert.equal(dispatches, 1);
  assert.equal(dispatched.find(item => item.status === 'rejected').reason.status, 409);
  const reserved = await reservation.read();
  assert.deepEqual([reserved.checkpoint_version, reserved.budget.steps_used], [1, 1]);
  assert.deepEqual(reserved.steps, [{ step_id: 'classify', status: 'running', outcome: null }]);

  const revoked = await checkpoints();
  const noDispatch = () => assert.fail('Revoked task dispatched a step');
  await provisionTravelBinding(pool, 'revoke', employee);
  await assert.rejects(revoked.runModelAttempt(noDispatch, undefined, 1000), { status: 409 });
  await assert.rejects(revoked.dispatch(step, noDispatch), { status: 409 });
  await assert.rejects(revoked.finish('failed', 'revoked'), { status: 409 });
  await provisionTravelBinding(pool, 'grant', employee, approver);
  await assert.rejects(revoked.dispatch(step, noDispatch), { status: 409 });
  await assert.rejects(revoked.finish('failed', 'regranted'), { status: 409 });
  const state = await pool.query('SELECT status,checkpoint_version FROM travel_tasks WHERE id=$1', [revoked.taskId]);
  assert.deepEqual(state.rows, [{ status: 'running', checkpoint_version: 0 }]);
  assert.equal((await pool.query('SELECT 1 FROM travel_task_steps WHERE task_id=$1', [revoked.taskId])).rowCount, 0);
  assert.equal((await pool.query('SELECT 1 FROM travel_drafts')).rowCount, 0);
});

test('initial travel reserves and settles each model dispatch through failover and protocol fallback', async t => {
  const candidates = [
    { id: 'travel-primary', base: 'https://travel-metered-primary.invalid/v1', model: 'fixture', protocol: 'chat' },
    { id: 'travel-backup', base: 'https://travel-metered-backup.invalid/v1', model: 'fixture', protocol: 'responses' },
  ];
  const body = travel({ question: missingReceipt });
  let taskId, pool;
  const calls = [];
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, ...args) => {
    if (!candidates.some(candidate => url.startsWith(candidate.base))) return originalFetch(url, ...args);
    calls.push(new URL(url).pathname);
    const budget = await readTravelAttemptBudget(pool, taskId);
    assert.deepEqual([budget.modelCalls, budget.toolCalls, budget.outstanding], [calls.length, 0, 1]);
    if (calls.length < 3) return Response.json({}, { status: calls.length === 1 ? 503 : 404 });
    return Response.json({ choices: [{ message: { content: JSON.stringify({ goal: 'clarification', missing: 'receipt_type' }) } }] });
  });
  const service = await fixture(t, async (_directory, store, employee, approver) => {
    pool = store.pool;
    taskId = `${employee}:${body.requestId}`;
    await provisionTravelBinding(pool, 'grant', employee, approver);
    store.knowledge = { travelDemo: true, canDraftTravel: account => canDraftTravel(pool, account) };
    store.answer = (settings, ...args) => responder({ reply: settings }, { pool: candidates })(...args);
  }, { tracing: false, databaseAuth: true });
  const events = await send(service.http, body);
  assert.match(events.at(-1).answer, /请说明遗失/u);
  assert.deepEqual(calls, ['/v1/chat/completions', '/v1/responses', '/v1/chat/completions']);
  const budget = await readTravelAttemptBudget(pool, taskId);
  assert.deepEqual([budget.modelCalls, budget.toolCalls, budget.outstanding], [3, 0, 0]);
});

test('a grant replaced during planning cannot reserve or finish a web checkpoint', async t => {
  const plan = syntheticModel(t, draftProposal);
  let dispatches = 0;
  const { http, pool } = await fixture(t, async (_directory, store, employee, approver) => {
    await provisionTravelBinding(store.pool, 'grant', employee, approver);
    store.knowledge = {
      travelDemo: true,
      canDraftTravel: account => canDraftTravel(store.pool, account),
      travelStep() { dispatches++; throw Error('Replaced grant dispatched a step'); },
    };
    store.answer = async (...args) => {
      const proposal = await plan(...args);
      await provisionTravelBinding(store.pool, 'revoke', employee);
      await provisionTravelBinding(store.pool, 'grant', employee, approver);
      return proposal;
    };
  }, { tracing: false, databaseAuth: true });
  const body = travel();
  assert.deepEqual((await send(http, body)).map(event => event.type), ['start', 'error']);
  assert.equal(dispatches, 0);
  assert.equal((await http(path(body) + '/travel')).status, 404);
  const { rows } = await pool.query('SELECT checkpoint_version,status FROM travel_tasks');
  assert.deepEqual(rows, [{ checkpoint_version: 0, status: 'running' }]);
  assert.equal((await pool.query('SELECT 1 FROM travel_task_steps')).rowCount, 0);
  assert.equal((await pool.query('SELECT 1 FROM travel_drafts')).rowCount, 0);
});
