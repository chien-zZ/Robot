import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { responder } from '../reply.mjs';
import { provisionTravelBinding } from '../travel-bindings.mjs';
import { adminLogin, loginCookie } from './account-fixtures.mjs';
import { draftProposal } from './travel-proposal-fixture.mjs';
import { startResumeProcess, travelWorker } from './travel-resume-fixture.mjs';
import { fixture } from './web-lifecycle-fixture.mjs';

const approvals = '/api/travel/approvals';
const approverLogin = { ...adminLogin, email: 'bob@example.test' };
const unrelatedLogin = { ...adminLogin, email: 'unrelated@example.test' };
const lodging = '住宿费发票遗失的，须提供书面情况说明和加盖发票专用章的发票复印件。';
const boarding = '登机牌遗失的，须提供航空公司出具的乘机证明。';

async function seedPolicy(pool, workspace, filename, policy) {
  const id = randomUUID().replaceAll('-', '');
  await pool.query(`WITH source AS (
    INSERT INTO documents(id,workspace,owner,visibility,acl_scope,filename,digest,original)
    VALUES ($1,$2,'policy-editor','workspace','',$3,$1,$4) RETURNING id
  ) INSERT INTO chunks(document_id,ordinal,text,terms) SELECT id,1,$5,ARRAY['报销','遗失'] FROM source`,
  [id, workspace, filename, Buffer.from(policy), policy]);
  return id;
}

async function acceptanceFixture(t) {
  const base = 'https://travel-acceptance.invalid/v1';
  const fetchOriginal = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, ...args) => {
    if (url !== `${base}/chat/completions`) return fetchOriginal(url, ...args);
    const question = JSON.parse(args[0].body).messages.at(-1).content;
    const proposal = question.includes('票据弄丢') ? { goal: 'clarification', missing: 'receipt_type' } : draftProposal();
    return Response.json({ choices: [{ message: { content: JSON.stringify(proposal) } }] });
  });
  let directory, employee, approver, source;
  const service = await fixture(t, async (root, store, alice, bob) => {
    [directory, employee, approver] = [root, alice, bob];
    const { pool } = store;
    await pool.query(`INSERT INTO console_accounts(id,email,password_hash)
      SELECT $1,$2,password_hash FROM console_accounts WHERE id=$3`, [randomUUID(), unrelatedLogin.email, employee]);
    await provisionTravelBinding(pool, 'grant', employee, approver);
    source = await seedPolicy(pool, 'travel-web', '合成住宿制度.md', lodging);
    await seedPolicy(pool, 'travel-web', '合成登机制度.md', boarding);
    await seedPolicy(pool, 'another-workspace', '隔离制度.md', '住宿费发票遗失的，不予报销。');
    store.knowledge = travelWorker(pool, directory);
    t.after(() => store.knowledge.close());
    store.answer = (settings, ...args) => responder({ reply: settings }, { base, model: 'fixture' })(...args);
  }, { databaseAuth: true, tracing: false });
  async function stopOriginal() {
    service.server.closeAllConnections();
    await new Promise(resolve => service.server.close(resolve));
    await service.store.knowledge.close();
  }
  return { ...service, directory, employee, approver, source, stopOriginal };
}

async function json(http, url, expected = 200, options) {
  const response = await http(url, options);
  const payload = await response.json();
  assert.equal(response.status, expected, JSON.stringify(payload));
  return payload;
}

async function stream(http, url, body) {
  const response = await http(url, { body, ndjson: true });
  assert.equal(response.status, 200, await response.clone().text());
  assert.match(response.headers.get('content-type'), /^application\/x-ndjson/u);
  const frames = (await response.text()).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(frames[0].type, 'start');
  assert.equal(frames.at(-1).type, 'done');
  return frames[0];
}

async function start(http, clarify = false) {
  const requestId = randomUUID();
  const detail = clarify ? '票据弄丢了。' : '酒店发票弄丢了。';
  const { id, threadId } = await stream(http, '/api/chat', {
    lifecycle: 'durable', mode: 'travel_draft', requestId, question: `帮我办理上周出差的报销，${detail}`,
  });
  assert.equal(id, requestId);
  const request = `/api/chat/requests/${id}`;
  return { id, threadId, request, status: `${request}/travel`, draft: `${request}/travel/draft`, resume: `${request}/travel/resume` };
}

function reviewEvent(preview) {
  return { eventId: randomUUID(), expectedCheckpointVersion: preview.checkpoint_version,
    draftVersion: preview.draft_version, digest: preview.digest };
}

function mutate(http, endpoint, action, preview, extra) {
  return json(http, `${endpoint}/${action}`, 200, { body: { ...reviewEvent(preview), ...extra } });
}

async function buildConfirmation(http, route) {
  return mutate(http, route.draft, 'confirm', await json(http, route.draft));
}

async function tickets(pool) {
  return (await pool.query('SELECT number,workspace,subject,digest FROM travel_sandbox_tickets ORDER BY number')).rows;
}

test('travel survives reload, resumes, revises, and reaches one independent approval', { timeout: 90000 }, async t => {
  const service = await acceptanceFixture(t);
  const { pool } = service;
  const route = await start(service.http, true);
  const waiting = await json(service.http, route.status);
  assert.deepEqual([waiting.status, waiting.waiting_reason, waiting.draft_number], ['waiting', 'input', null]);
  await service.stopOriginal();
  const resumed = await startResumeProcess(t, service);
  const employee = resumed.http;
  const approver = await resumed.signIn(approverLogin);
  assert.deepEqual(await json(resumed.session(service.cookies[0]), route.status), waiting);
  const { threads } = await json(employee, '/api/chat/threads?lifecycle=durable');
  assert.ok(threads.some(({ id }) => id === route.threadId));
  const history = await json(employee, `/api/chat/history?lifecycle=durable&threadId=${route.threadId}`);
  assert.ok(history.requests.some(({ id, mode }) => id === route.id && mode === 'travel_draft'));
  assert.equal((await json(employee, route.request)).request.threadId, route.threadId);
  const resumeEvent = { eventId: randomUUID(), expectedCheckpointVersion: waiting.checkpoint_version, receiptType: 'hotel_invoice' };
  assert.equal((await stream(employee, route.resume, resumeEvent)).id, route.id);
  assert.equal((await json(employee, route.resume, 200, { body: resumeEvent })).request.id, route.id);
  const initial = await json(employee, route.draft);
  const approvalUrl = `${approvals}/${initial.draft_number}`;
  assert.deepEqual(initial.citations.map(citation => citation.filename), ['合成住宿制度.md']);
  await json(approver, approvalUrl, 404);
  const first = await mutate(employee, route.draft, 'confirm', initial);
  const oldApproval = reviewEvent(first);
  assert.deepEqual((await json(approver, approvals)).items, [{ draft_number: first.draft_number, receipt_type: first.receipt_type,
    draft_version: first.draft_version, checkpoint_version: first.checkpoint_version }]);
  const withdrawn = await mutate(employee, route.draft, 'withdraw', first);
  assert.deepEqual(await json(approver, approvals), { items: [], next_cursor: null });
  const revised = await mutate(employee, route.draft, 'revise', withdrawn, { receiptType: 'boarding_pass' });
  assert.deepEqual([revised.status, revised.draft_version, revised.ticket_number], ['draft', initial.draft_version + 1, null]);
  assert.deepEqual(revised.citations.map(citation => citation.filename), ['合成登机制度.md']);
  assert.notEqual(revised.digest, initial.digest);
  const staleConfirm = await json(employee, `${route.draft}/confirm`, 409, { body: reviewEvent(withdrawn) });
  assert.equal(staleConfirm.code, 'TRAVEL_REVIEW_STALE');
  const confirmed = await mutate(employee, route.draft, 'confirm', revised);
  const staleApprove = await json(approver, `${approvalUrl}/approve`, 409, { body: oldApproval });
  assert.equal(staleApprove.code, 'TRAVEL_REVIEW_STALE');
  const detail = await json(approver, approvalUrl);
  assert.deepEqual(detail, confirmed);
  const event = reviewEvent(detail);
  await json(employee, `${approvalUrl}/approve`, 404, { body: event });
  const delivered = await json(approver, `${approvalUrl}/approve`, 200, { body: event });
  assert.equal(delivered.status, 'delivered');
  const status = await json(employee, route.status);
  assert.deepEqual([status.status, status.waiting_reason, status.draft_status], ['completed', null, 'delivered']);
  assert.equal(status.plan_version, waiting.plan_version + 1);
  assert.equal(status.checkpoint_version, detail.checkpoint_version + 1);
  assert.deepEqual(status.budget, { model_calls: 1, model_limit: 6, steps_used: 3, step_limit: 3 });
  await resumed.stop();
  const restarted = await startResumeProcess(t, service);
  assert.deepEqual(await json(restarted.http, route.draft), delivered);
  const assignedAgain = await restarted.signIn(approverLogin);
  assert.deepEqual(await json(assignedAgain, `${approvalUrl}/approve`, 200, { body: event }), delivered);
  assert.deepEqual(await tickets(pool), [{ number: delivered.ticket_number, workspace: 'travel-web', subject: service.employee, digest: revised.digest }]);
});

test('travel approval enforces sessions and workspace, and races withdrawal on one checkpoint', { timeout: 90000 }, async t => {
  const service = await acceptanceFixture(t);
  const { http, pool } = service;
  const route = await start(http);
  const confirmed = await buildConfirmation(http, route);
  const other = await buildConfirmation(http, await start(http));
  const expected = [confirmed.draft_number, other.draft_number].sort();
  const firstPage = await json(http, `${approvals}?limit=1`, 200, { foreign: true });
  assert.deepEqual(firstPage.items.map(item => item.draft_number), expected.slice(0, 1));
  assert.equal(firstPage.next_cursor, expected[0]);
  const secondPage = await json(http, `${approvals}?limit=1&cursor=${encodeURIComponent(firstPage.next_cursor)}`, 200, { foreign: true });
  assert.deepEqual(secondPage.items.map(item => item.draft_number), expected.slice(1));
  assert.equal(secondPage.next_cursor, null);
  const url = `${approvals}/${confirmed.draft_number}`;
  const unrelated = await loginCookie(service.origin, unrelatedLogin);
  const event = reviewEvent(confirmed);
  await json(http, approvals, 401, { cookie: '' });
  await json(http, `${url}/approve`, 403, { foreign: true, body: event, crossOrigin: 'https://foreign.invalid' });
  assert.deepEqual(await json(http, approvals, 200, { cookie: unrelated }), { items: [], next_cursor: null });
  await json(http, url, 404, { cookie: unrelated });
  await json(http, `${url}/approve`, 404, { cookie: unrelated, body: event });
  await json(http, `${url}/approve`, 422, { foreign: true, body: { ...event, digest: 'invalid' } });
  await json(http, `${approvals}?limit=0`, 422, { foreign: true });
  await pool.query("UPDATE documents SET workspace='another-workspace' WHERE id=$1", [service.source]);
  await json(http, url, 404, { foreign: true });
  await json(http, `${url}/approve`, 404, { foreign: true, body: event });
  await pool.query("UPDATE documents SET workspace='travel-web' WHERE id=$1", [service.source]);
  assert.equal((await json(http, url, 200, { foreign: true })).digest, confirmed.digest);
  await pool.query("UPDATE console_accounts SET status='disabled' WHERE id=$1", [service.approver]);
  await json(http, `${url}/approve`, 401, { foreign: true, body: event });
  await pool.query("UPDATE console_accounts SET status='active' WHERE id=$1", [service.approver]);
  await json(http, url, 401, { foreign: true });
  const cookie = await loginCookie(service.origin, approverLogin);
  const [approve, withdraw] = await Promise.all([
    http(`${url}/approve`, { cookie, body: event }), http(`${route.draft}/withdraw`, { body: reviewEvent(confirmed) }),
  ]);
  assert.deepEqual([approve.status, withdraw.status].sort(), [200, 409]);
  const lost = await (approve.status === 409 ? approve : withdraw).json();
  assert.equal(lost.code, 'TRAVEL_REVIEW_STALE');
  const status = await json(http, route.status);
  assert.equal(status.checkpoint_version, confirmed.checkpoint_version + 1);
  assert.equal((await tickets(pool)).length, approve.status === 200 ? 1 : 0);
  await provisionTravelBinding(pool, 'revoke', service.employee);
  await json(http, route.status, 404);
  await json(http, url, 404, { cookie });
  await provisionTravelBinding(pool, 'grant', service.employee, service.approver);
  await json(http, route.draft, 404);
  await json(http, `${url}/approve`, 404, { cookie, body: event });
  const knowledge = service.store.knowledge;
  service.store.knowledge = undefined;
  try {
    await json(http, approvals, 401, { cookie: '' });
    const unavailable = await json(http, approvals, 503, { cookie });
    assert.equal(typeof unavailable.message, 'string');
  } finally {
    service.store.knowledge = knowledge;
  }
});

test('a lost sandbox reply freezes one committed ticket across process recreation and HTTP replay', { timeout: 90000 }, async t => {
  const service = await acceptanceFixture(t);
  const route = await start(service.http);
  const confirmed = await buildConfirmation(service.http, route);
  await service.stopOriginal();
  const faulty = await startResumeProcess(t, service, { action: 'lose-approval-result' });
  const approver = await faulty.signIn(approverLogin);
  const url = `${approvals}/${confirmed.draft_number}`;
  const event = reviewEvent(await json(approver, url));
  const pending = await json(approver, `${url}/approve`, 202, { body: event });
  assert.deepEqual([pending.status, pending.read_only, pending.ticket_number], ['pending', true, null]);
  const status = await json(faulty.http, route.status);
  assert.deepEqual([status.status, status.waiting_reason, status.stop_reason], ['waiting', 'reconciliation', 'approval_write_unknown']);
  const committed = await tickets(service.pool);
  assert.equal(committed.length, 1);
  assert.equal(committed[0].digest, confirmed.digest);
  const withdrawal = await json(faulty.http, `${route.draft}/withdraw`, 409, { body: reviewEvent(pending) });
  assert.equal(withdrawal.code, 'TRAVEL_REVIEW_READ_ONLY');
  await faulty.stop();
  const restarted = await startResumeProcess(t, service);
  const assignedAgain = await restarted.signIn(approverLogin);
  assert.deepEqual(await json(assignedAgain, url), pending);
  assert.deepEqual(await json(assignedAgain, `${url}/approve`, 202, { body: event }), pending);
  await json(assignedAgain, `${url}/approve`, 409, { body: reviewEvent(pending) });
  assert.deepEqual(await json(assignedAgain, approvals), { items: [], next_cursor: null });
  assert.deepEqual(await tickets(service.pool), committed);
});
