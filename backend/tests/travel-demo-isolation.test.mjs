import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { knowledgeRuntime } from '../knowledge-runtime.mjs';
import { provisionTravelBinding } from '../travel-bindings.mjs';
import { publicWebRequest } from '../web-history.mjs';
import { routeDurableWebIntent } from '../web-intent-routing.mjs';
import { canRetryWebRequest, requireWebRetry, webRequests } from '../web-requests.mjs';
import { applicationPool } from './application-postgres.mjs';

test('only the exact demo opt-in sends a signing key and exposes travel operations', async t => {
  const pool = { query: assert.fail };
  const inherited = { ROBOT_TRAVEL_DEMO: process.env.ROBOT_TRAVEL_DEMO, ROBOT_TRAVEL_SIGNING_KEY: process.env.ROBOT_TRAVEL_SIGNING_KEY };
  t.after(() => {
    for (const [name, value] of Object.entries(inherited)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  process.env.ROBOT_TRAVEL_SIGNING_KEY = 'unused-parent-key';
  for (const setting of [undefined, 'yes', ' 1', '1']) {
    if (setting === undefined) delete process.env.ROBOT_TRAVEL_DEMO;
    else process.env.ROBOT_TRAVEL_DEMO = setting;
    const enabled = setting === '1';
    const stopped = Error('Captured worker launch options');
    const runtime = knowledgeRuntime({ pool, connection: {}, launch(_python, { env }) {
      assert.equal(env.ROBOT_TRAVEL_DEMO, enabled ? '1' : '0');
      if (enabled) assert.match(env.ROBOT_TRAVEL_SIGNING_KEY, /^[a-f0-9]{64}$/u);
      else assert.equal(env.ROBOT_TRAVEL_SIGNING_KEY, undefined);
      throw stopped;
    } });
    assert.equal(runtime.travelDemo, enabled);
    assert.equal(typeof runtime.travelStep, enabled ? 'function' : 'undefined');
    assert.equal(typeof runtime.canDraftTravel, enabled ? 'function' : 'undefined');
    if (!enabled) await assert.rejects(runtime.manage({}, {}, new URL('http://localhost/v1/travel-ticket')), { status: 404 });
    await assert.rejects(runtime.prewarm(), error => error === stopped);
    await runtime.close();
  }
});

test('disabled startup recovery interrupts stale chat attempts using only chat storage', async () => {
  const [accountId, threadId, draftId, staleId, plainId] = Array.from({ length: 5 }, () => randomUUID());
  const requests = [
    { id: draftId, threadId, mode: 'travel_draft', attempt: 2 },
    { id: staleId, threadId, mode: null, naturalMode: true, attempt: 1 },
    { id: plainId, threadId, mode: null, attempt: 1 },
  ];
  const updates = new Map();
  const releases = [];
  let leaseReads = 0;
  const pool = {
    async query(sql) {
      assert.match(sql, /^SELECT DISTINCT account_id FROM web_requests/u);
      return { rows: [{ account_id: accountId }] };
    },
    async connect() {
      return { release() {}, async query(sql, params) {
        if (sql.includes('FROM travel_tasks')) {
          leaseReads++;
          assert.match(sql, /plan_version=\$2/u);
          assert.deepEqual(params, [`${accountId}:${draftId}`, 2]);
          return { rows: [{}] };
        }
        assert.doesNotMatch(sql, /\b(?:active_console_travel_bindings|travel_resume_events)\b/u);
        if (sql.startsWith('SELECT r.id')) return { rows: requests };
        if (sql.startsWith('UPDATE web_requests')) {
          assert.match(sql, /COALESCE\(\$6,r.display_reply\)/u);
          updates.set(params[1], [params[2], params[4]]);
        }
        return { rowCount: 1 };
      } };
    },
  };
  const storage = webRequests(pool, assert.fail, undefined, {
    release(account, thread, id) { releases.push([account, thread, id]); },
  });
  assert.equal(await storage.interruptRunning(accountId, draftId), 0);
  assert.equal((await storage.interruptRunning()).length, requests.length);
  assert.deepEqual(updates.get(draftId), ['interrupted', '差旅草稿结果尚未确认，请勿重新生成。']);
  assert.deepEqual(updates.get(staleId), ['interrupted', null]);
  assert.deepEqual(updates.get(plainId), ['interrupted', null]);
  assert.deepEqual(releases, requests.map(({ id }) => [accountId, threadId, id]));
  assert.equal(leaseReads, 0);
  assert.equal(storage.startTravel, undefined);
  assert.equal(storage.startNaturalTravel, undefined);
  await assert.rejects(storage.admit(accountId, { requestId: randomUUID(), question: '办理差旅', mode: 'travel_draft' }), { status: 404 });
  const demo = webRequests(pool, assert.fail, undefined, undefined, true);
  assert.deepEqual((await demo.interruptRunning()).map(({ id }) => id), [staleId, plainId]);
  assert.equal(leaseReads, 1);
});

test('disabled snapshots preserve ordinary history and block retry for actual travel and linked receipts', () => {
  for (const details of [{ mode: 'travel_draft' }, { mode: null, travelRequestId: 'prior' }]) {
    const request = { status: 'interrupted', question: '原始问题', answer: '已保存的回复', ...details };
    assert.deepEqual(publicWebRequest(request, false), {
      status: request.status, question: request.question, answer: request.answer, mode: null, retryable: false,
    });
    assert.throws(() => requireWebRetry(request, false), { status: 409 });
  }
  const ordinary = { status: 'failed', mode: null, answer: '已保存的回复', error: '模型暂时无法回答，请重试。' };
  assert.deepEqual(publicWebRequest({ ...ordinary, naturalMode: true }, false), ordinary);
  assert.equal(canRetryWebRequest({ ...ordinary, naturalMode: true }), true);
  assert.equal(publicWebRequest({ mode: null, travelRequestId: 'prior' }, true).travelRequestId, 'prior');
});

test('rolled-back travel admission preserves charged ordinary history and permits one explicit retry', async t => {
  const pool = await applicationPool(t);
  const [accountId, approver, requestId] = Array.from({ length: 3 }, () => randomUUID());
  await pool.query(`INSERT INTO console_accounts(id,email,password_hash)
    VALUES ($1,'employee@example.invalid','unused'),($2,'approver@example.invalid','unused')`, [accountId, approver]);
  await provisionTravelBinding(pool, 'grant', accountId, approver);
  const withDemo = webRequests(pool, () => 'fixture-window', undefined, undefined, true);
  const ordinary = webRequests(pool, () => 'fixture-window');
  const question = '请帮我办理这次差旅报销，遗失了住宿发票。';
  const input = { requestId, question };
  const { request } = await withDemo.admit(accountId, input);
  const store = { pool, knowledge: { travelDemo: true, travelStep: assert.fail },
    answer: (_settings, _input, _history, _rules, { runTravelModelAttempt, signal }) =>
      runTravelModelAttempt(() => JSON.stringify({ intent: 'prepare_travel', stance: 'explicit_handling', requestText: question,
        reference: null }), signal, 12000),
  };
  const revoked = Error('Session revoked before travel admission committed');
  let checks = 0;
  const viewer = { assertLive() { if (++checks === 3) throw revoked; } };
  const job = { accountId, request, signal: new AbortController().signal };
  await assert.rejects(routeDurableWebIntent(store, { mode: 'model' }, job, { viewer, credentialVersion: 0 }), error => error === revoked);
  assert.equal((await pool.query('SELECT 1 FROM travel_tasks WHERE request_id=$1', [requestId])).rowCount, 0);
  assert.equal(await ordinary.interruptRunning(accountId), 1);
  const recovered = await ordinary.get(accountId, requestId);
  assert.deepEqual([recovered.mode, recovered.travelRequestId, recovered.naturalMode, recovered.status], [null, null, true, 'interrupted']);
  assert.equal((await ordinary.outcome(accountId, recovered)).error, null);
  assert.equal((await ordinary.admit(accountId, input, assert.fail)).accepted, false);
  const attempts = await Promise.all([ordinary.start(accountId, requestId, 1), ordinary.start(accountId, requestId, 1)]);
  assert.equal(attempts.filter(attempt => attempt.started).length, 1);
  assert.deepEqual(attempts.map(attempt => attempt.request.attempt), [2, 2]);
});
