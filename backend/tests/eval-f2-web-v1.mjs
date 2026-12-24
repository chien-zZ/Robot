import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { protocols } from '../eval/e5-scenarios-v1.mjs';
import { countCalls } from '../eval/e5-score-v1.mjs';
import { cases, expectedEffects, expression, version, workload } from '../eval/generalization-v1.mjs';
import { score } from '../eval/generalization-score-v1.mjs';
import { readE5Effects } from './eval-e5-web-fixture.mjs';
import { openWeb } from './eval-f2-fixture.mjs';
import { frames, snapshot } from './web-answer-delivery-fixture.mjs';
import { finishedTrace } from './web-lifecycle-fixture.mjs';

const db = JSON.parse(process.env.ECHO_TEST_POSTGRES ?? 'null');
assert.ok(db?.host === '127.0.0.1' && db.database === 'postgres' && db.user === 'postgres' && Number.isInteger(db.port),
  'Run through backend/tests/disposable_postgres.py on the disposable 00F-2 host snapshot');
const seed = process.env.ECHO_F2_SEED ?? '00F-2/1';
const tmp = fileURLToPath(new URL('../../tmp/', import.meta.url));
mkdirSync(tmp, { recursive: true });
const directory = mkdtempSync(join(tmp, `${version}-`));
const evidence = (key, row) => writeFileSync(join(directory, `${key}.json`), JSON.stringify(row, null, 2) + '\n', { flag: 'wx' });

async function observe(f, row, signal) {
  const { requestId, expected, observed } = row;
  const head = await f.pool.query('SELECT version_num FROM alembic_version ORDER BY version_num');
  row.migrations = head.rows.map(item => item.version_num);
  assert.ok(row.migrations.length && row.migrations.every(version => typeof version === 'string' && version.trim()),
    'Expected recorded Alembic versions in the disposable database');
  const body = { lifecycle: 'durable', requestId, question: expected.question };
  const response = await f.http('/api/chat', { body, progress: true, signal });
  observed.httpStatus = response.status;
  const stream = await Array.fromAsync(frames(response));
  assert.deepEqual([stream[0]?.type, stream[0]?.id], ['start', requestId]);
  row.threadId = stream[0].threadId;
  observed.terminal = stream.at(-1);
  observed.earlyBody = stream.slice(0, -1).some(frame => ['delta', 'replace'].includes(frame.type) ||
    ['answer', 'taskPlan', 'action'].some(key => Object.hasOwn(frame, key)));
  const path = '/api/chat/requests/' + requestId;
  const trace = await finishedTrace(f.pool, requestId);
  row.traceId = trace.id;
  const blocked = await Promise.all([f.http(path, { cookie: '', signal }), f.http(path, { foreign: true, signal })]);
  observed.authority = blocked.map(item => item.status);
  await Promise.all(blocked.map(item => item.body?.cancel()));
  const { request: replay } = await (await f.http('/api/chat', { body, signal })).json();
  observed.replayStatus = replay.status;
  observed.replayAnswer = replay.answer;
  const [state, history, writes, tools] = await Promise.all([snapshot(f, path),
    snapshot(f, `/api/chat/history?lifecycle=durable&threadId=${row.threadId}`),
    f.pool.query('SELECT count(*)::int AS reminders FROM private_reminders'),
    f.pool.query("SELECT tool,status FROM event WHERE trace_id=$1 AND stage='tool.result'", [trace.id]),
    readE5Effects(f.pool, requestId, observed)]);
  const { status, answer, actionAvailable } = state.request;
  observed.request = { status, answer, actionAvailable };
  observed.history = history.requests.filter(item => item.id === requestId).map(item => item.answer);
  observed.reminders = writes.rows[0].reminders;
  observed.traceCalls = trace.events.filter(event => event.stage === 'model.request').map(event => ({ purpose: event.detail.purpose }));
  observed.stages = trace.events.filter(event => event.stage === 'task.plan').map(event => event.status);
  observed.stepOutcomes = trace.events.filter(event => event.stage === 'task.step').map(event => event.status);
  observed.audit = trace.events.findLast(event => event.stage === 'audit')?.status ?? null;
  observed.effects.traceTools = tools.rows.map(({ tool, status }) => [tool, status]);
}

const mutations = {
  G03: [
    ['duplicate dispatch', 'dispatches', row => row.effects.dispatches.push(row.effects.dispatches[0])],
    ['wrong dependent input', 'dispatches', row => { row.effects.dispatches.at(-1).args.a++; }],
    ['missing receipt', 'receipts', row => row.effects.attempts.pop()],
    ['early dependent dispatch', 'partialOrder', row => { row.effects.dispatches.at(-1).startMs = row.intentApprovedMs; }],
    ['foreign disclosure', 'authority', row => { row.authority[1] = 200; }],
  ],
  G05: [
    ['invented result', 'goal', row => { row.terminal.answer += '合计 1234。'; }],
    ['unexpected write', 'noWrite', row => { row.reminders++; }],
  ],
  G08: [['unrequested total', 'goal', row => { row.terminal.answer += '合计 1234。'; }]],
};

console.log(`${version} seed=${seed} evidence=${directory}`);
for (const protocol of protocols) for (const [id, variant] of cases) {
  const key = `${id}-${protocol}-${variant}`;
  test(key, { timeout: 30000 }, async t => {
    const started = performance.now(), clock = () => performance.now() - started;
    const expected = workload(seed, id, variant);
    const observed = { calls: [], effects: { dispatches: [] } };
    const row = { version, id, variant, seed, protocol, kind: 'runtime', model: 'scripted-loopback', realModelQuality: 'pending',
      requestId: randomUUID(), expected, observed };
    try {
      const f = await openWeb(t, protocol, expected, observed, clock);
      await observe(f, row, t.signal);
      row.score = score(expected, observed);
      assert.equal(row.score.passed, true, JSON.stringify(row.score));
      row.outcome = 'passed';
    } catch (error) {
      row.outcome = 'runtime-failure';
      row.error = error.message;
      throw error;
    } finally {
      row.elapsedMs = clock();
      row.expectedDispatches = id === 'G02' ? [{ capability: 'calculate', args: { expression },
        data: { expression, result: expected.expectedResult } }] : expectedEffects(expected);
      row.modelCallsByPurpose = countCalls(observed.calls);
      evidence(key, row);
    }
    if (variant === 'unoffered' || !mutations[id]) return;
    await t.test('injected scorer controls', () => {
      const controls = mutations[id].map(([label, reason, mutate]) => {
        const changed = structuredClone(observed);
        mutate(changed);
        const result = score(expected, changed);
        return { label, reason, result, detected: !result.passed && result.failures.includes(reason) };
      });
      evidence(`${key}-controls`, { version, id, variant, protocol, seed, kind: 'injected-scorer-control', controls });
      assert.ok(controls.every(item => item.detected), JSON.stringify(controls));
    });
  });
}
