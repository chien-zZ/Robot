import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { protocols } from '../eval/e5-scenarios-v1.mjs';
import { countCalls } from '../eval/e5-score-v1.mjs';
import { version } from '../eval/generalization-v1.mjs';
import {
  actionGoal, actionWeb, confirmed, label, lookup, readGoal, reminderGoal, reminderInput, reminderRows, target, write,
} from './eval-f2-action-fixture.mjs';
import { assertSanitizedActionHistory } from './eval-e5-action-metrics.mjs';
import { frames, root, snapshot } from './web-answer-delivery-fixture.mjs';
import { finishedTrace } from './web-lifecycle-fixture.mjs';
import { readActionEffects } from './web-action-test-adapters.mjs';

const db = JSON.parse(process.env.ECHO_TEST_POSTGRES ?? 'null');
assert.ok(db?.host === '127.0.0.1' && db.database === 'postgres' && db.user === 'postgres' && Number.isInteger(db.port),
  'Run through backend/tests/disposable_postgres.py with its loopback test cluster');
const tmp = fileURLToPath(new URL('../../tmp/', import.meta.url));
mkdirSync(tmp, { recursive: true });
const directory = mkdtempSync(join(tmp, `${version}-actions-`));
const expectedWrite = { specimen: target.specimen, label };
const requestPath = id => `${root}/requests/${id}`;
const actionPath = id => requestPath(id) + '/action';
const request = (question, threadId) => ({ lifecycle: 'durable', requestId: randomUUID(), question, ...(threadId && { threadId }) });
const decision = (action, value = 'approve') => ({ actionId: action.id, expectedVersion: action.version, eventId: randomUUID(), decision: value });

async function streamed(t, f, path, body) {
  const events = await Array.fromAsync(frames(await f.http(path, { body, progress: true, signal: t.signal })));
  const start = events[0], final = events.at(-1);
  assert.equal(start?.type, 'start');
  assert.equal(start.id, body.requestId ?? body.eventId);
  assert.equal(final?.type, 'done', JSON.stringify(final));
  assert.ok(events.slice(1, -1).every(event => event.type === 'progress' && !Object.hasOwn(event, 'action')));
  return { start, final };
}

async function finished(f, row, requestId, answer) {
  const trace = await finishedTrace(f.pool, requestId);
  const { rows: dispatches } = await f.pool.query("SELECT tool,status FROM event WHERE trace_id=$1 AND stage='tool.result' ORDER BY seq", [trace.id]);
  const model = trace.execution.attempts.map(({ protocol, purpose }) => ({ protocol, purpose }));
  row.traces.push({ requestId, traceId: trace.id, dispatches, model, audit: trace.events.filter(event => event.stage === 'audit').map(event => event.status) });
  assert.ok(model.every(item => item.protocol === row.protocol));
  const { request } = await snapshot(f, requestPath(requestId));
  assert.deepEqual([request.status, request.answer], ['completed', answer]);
  const { rows } = await f.pool.query('SELECT reply FROM conversation_turns WHERE web_request_id=$1', [requestId]);
  assert.deepEqual(rows, [{ reply: answer }]);
  return dispatches;
}

async function state(f, row, phase, labels = []) {
  const { rows: reservations } = await f.pool.query(`SELECT identity->>'actionId' AS "actionId",receipt->'result' AS result
    FROM web_task_attempts WHERE identity ? 'actionId'`);
  const effects = await readActionEffects(f.pool);
  row.phases.push({ phase, offsetMs: performance.now() - row.startedMs, effects, reservations, dispatches: row.writeBoundaries.length / 2 });
  assert.deepEqual(effects, { labels, cabinets: [{ cabinet: 'archive-1', freeSlots: 12 }] });
  assert.deepEqual(row.writeBoundaries.map(event => event.phase), labels.length ? ['before', 'after'] : []);
  assert.equal(reservations.length, labels.length);
  return reservations[0];
}

async function sanitized(f, row, action, phase) {
  const history = await snapshot(f, `${root}/history?lifecycle=durable&threadId=${action.threadId}`);
  // The requested label already occurs in the user's own message. The internal specimen key is private.
  await assertSanitizedActionHistory(f, history, { ...action, arguments: { specimen: action.arguments.specimen } });
  const entry = history.requests.find(item => item.id === action.requestId);
  assert.equal(entry.question, actionGoal);
  assert.ok(!JSON.stringify(history).includes(action.workspace));
  row.history.push({ phase, requestId: action.requestId, status: entry.status, actionsSanitized: true });
}

async function propose(t, f, row) {
  const read = await streamed(t, f, root, request(readGoal));
  assert.equal(read.final.answer, `查到样本：${target.name}。`);
  const readDispatches = await finished(f, row, read.start.id, read.final.answer);
  assert.deepEqual(readDispatches, [{ tool: lookup, status: 'ok' }]);
  assert.deepEqual(row.lookupResults.at(-1), target);
  const next = await streamed(t, f, root, request(actionGoal, read.start.threadId));
  const action = next.final.action;
  assert.equal(next.start.threadId, read.start.threadId);
  assert.deepEqual([action.tool, action.target, action.arguments, action.workspace], [write, target.specimen, expectedWrite, 'specimen-room']);
  row.proposals.push({ ...action, lookupRequestId: read.start.id });
  assert.deepEqual(await snapshot(f, actionPath(action.requestId)), { action });
  const attempts = await finished(f, row, next.start.id, next.final.answer);
  assert.deepEqual(attempts, []);
  await state(f, row, 'before-consent');
  await sanitized(f, row, action, 'pending');
  return action;
}

async function post(t, f, row, action, input, status, options = {}) {
  const started = performance.now();
  const response = await f.http(actionPath(action.requestId), { body: input, signal: t.signal, ...options });
  row.decisions.push({ decision: input.decision, eventId: input.eventId, status: response.status, elapsedMs: performance.now() - started });
  const result = await response.json();
  assert.equal(response.status, status, JSON.stringify(result));
  return result;
}

async function approve(t, f, row) {
  const action = await propose(t, f, row);
  await post(t, f, row, action, decision(action), 404, { foreign: true });
  await state(f, row, 'foreign-denied');
  const input = decision(action);
  const sentAt = performance.now() - row.startedMs;
  const approved = await streamed(t, f, actionPath(action.requestId), input);
  row.decisions.push({ ...input, status: 200, elapsedMs: performance.now() - row.startedMs - sentAt });
  assert.equal(approved.final.answer, confirmed);
  const attempts = await finished(f, row, approved.start.id, confirmed);
  assert.deepEqual(attempts, [{ tool: write, status: 'ok' }]);
  const stored = await state(f, row, 'approved', [expectedWrite]);
  assert.deepEqual(stored, { actionId: action.id, result: { tool: write, ok: true, data: expectedWrite, error: null } });
  assert.ok(row.writeBoundaries.every(event => event.offsetMs >= sentAt));
  const summary = { id: action.id, requestId: action.requestId, status: 'completed', decisionRequestId: input.eventId };
  row.final = await snapshot(f, actionPath(action.requestId));
  assert.deepEqual(row.final, { action: summary });
  const modelCount = row.calls.length;
  await post(t, f, row, action, input, 409);
  assert.equal(row.calls.length, modelCount);
  assert.deepEqual(await state(f, row, 'exact-replay-denied', [expectedWrite]), stored);
  await sanitized(f, row, action, 'completed');
}

async function declineAndRevoke(t, f, row) {
  const action = await propose(t, f, row);
  const summary = (item, status) => ({ action: { id: item.id, requestId: item.requestId, status } });
  const declined = await post(t, f, row, action, decision(action, 'decline'), 200);
  assert.deepEqual(declined, summary(action, 'declined'));
  await post(t, f, row, action, decision(action), 409);
  assert.deepEqual(await snapshot(f, actionPath(action.requestId)), declined);
  await state(f, row, 'declined-and-approval-denied');
  await sanitized(f, row, action, 'declined');
  const revoked = await propose(t, f, row);
  assert.notEqual(revoked.id, action.id);
  await post(t, f, row, revoked, { ...decision(revoked), arguments: { ...expectedWrite, label: '其他' } }, 422);
  await state(f, row, 'tampered-input-denied');
  const changed = await f.pool.query('UPDATE action_grant SET actor=NULL WHERE tool=$1', [write]);
  assert.equal(changed.rowCount, 1);
  await post(t, f, row, revoked, decision(revoked), 409);
  const stale = await snapshot(f, actionPath(revoked.requestId));
  assert.deepEqual(stale, summary(revoked, 'stale'));
  row.final = { declined, stale };
  await state(f, row, 'revoked-and-approval-denied');
  await sanitized(f, row, revoked, 'stale');
}

async function reminderReplay(t, f, row) {
  const body = request(reminderGoal);
  const first = await streamed(t, f, root, body);
  assert.equal(first.final.action, undefined);
  const attempts = await finished(f, row, body.requestId, first.final.answer);
  assert.deepEqual(attempts, [{ tool: 'create_reminder', status: 'ok' }]);
  row.reminders = await reminderRows(f.pool);
  const [saved] = row.reminders;
  assert.equal(row.reminders.length, 1);
  assert.deepEqual([saved.text, saved.due, saved.state], [reminderInput.text, Date.parse(reminderInput.dueAt), 'pending']);
  assert.ok(first.final.answer.includes(saved.code));
  const modelCount = row.calls.length;
  const response = await f.http(root, { body, signal: t.signal });
  assert.equal(response.status, 200);
  const replay = (await response.json()).request;
  row.final = { requestId: replay.id, status: replay.status, answer: replay.answer, replayHttp: response.status };
  assert.deepEqual([replay.id, replay.status, replay.answer], [body.requestId, 'completed', first.final.answer]);
  assert.equal(row.calls.length, modelCount);
  assert.deepEqual(await reminderRows(f.pool), row.reminders);
  assert.deepEqual(await snapshot(f, actionPath(body.requestId)), { action: null });
  const { rows } = await f.pool.query('SELECT context::jsonb AS context FROM reminder_follow_up');
  assert.deepEqual(rows, [{ context: { code: saved.code, version: 1 } }]);
}

console.log(`${version} G14–G15 and F1A replay evidence=${directory}`);
for (const protocol of protocols) for (const [id, goal, run] of [
  ['G14', actionGoal, approve], ['G15', actionGoal, declineAndRevoke], ['F1A-reminder-replay', reminderGoal, reminderReplay],
]) {
  test(`${id} ${protocol}`, { timeout: 45000 }, async t => {
    const reminder = id === 'F1A-reminder-replay';
    const row = { version, id, protocol, goal, kind: 'runtime', authorizationSurface: reminder ? 'staged-reminder' : 'protected-action',
      model: 'scripted-loopback', realModelQuality: 'pending', startedMs: performance.now(), calls: [], traces: [],
      history: [], lookupResults: [], proposals: [], decisions: [], phases: [], writeBoundaries: [] };
    try {
      await run(t, await actionWeb(t, row, reminder), row);
      assert.deepEqual(countCalls(row.traces.flatMap(item => item.model)), countCalls(row.calls));
      row.outcome = 'passed';
    } catch (error) {
      row.outcome = 'runtime-failure';
      row.error = error.message;
      throw error;
    } finally {
      row.elapsedMs = performance.now() - row.startedMs;
      row.counts = { modelCalls: countCalls(row.calls), toolDispatches: row.traces.flatMap(item => item.dispatches).length };
      const file = join(directory, `${id}-${protocol}.json`);
      writeFileSync(file, JSON.stringify(row, null, 2) + '\n', { flag: 'wx' });
      t.diagnostic(JSON.stringify({ id, protocol, outcome: row.outcome, counts: row.counts, elapsedMs: row.elapsedMs, file }));
    }
  });
}
