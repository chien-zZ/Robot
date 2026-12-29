import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { protocols, scenarios, version } from '../eval/e5-scenarios-v1.mjs';
import { score } from '../eval/e5-score-v1.mjs';
import { openE5Web, readE5Effects } from './eval-e5-web-fixture.mjs';
import { frames, snapshot } from './web-answer-delivery-fixture.mjs';
import { finishedTrace } from './web-lifecycle-fixture.mjs';

const db = JSON.parse(process.env.ECHO_TEST_POSTGRES ?? 'null');
assert.ok(db?.host === '127.0.0.1' && db.database === 'postgres' && db.user === 'postgres' && Number.isInteger(db.port),
  'Run through backend/tests/disposable_postgres.py with its loopback test cluster');
const root = fileURLToPath(new URL('../../', import.meta.url));
mkdirSync(join(root, 'tmp'), { recursive: true });
const directory = mkdtempSync(join(root, 'tmp', `${version}-`));
const runId = basename(directory);
const registrationNonce = randomUUID().slice(0, 8);
const sources = ['eval/e5-scenarios-v1.mjs', 'eval/e5-score-v1.mjs', 'tests/eval-e5-web-v1.mjs', 'tests/eval-e5-web-fixture.mjs',
  'tests/disposable_postgres.py', 'tests/web-lifecycle-fixture.mjs', 'tests/web-task-admission-fixture.mjs',
  'web-task-decision.mjs', 'web-task-execution.mjs', 'web-task-turn.mjs'];
const sourceSha256 = Object.fromEntries(sources.map(name => [`backend/${name}`,
  createHash('sha256').update(readFileSync(join(root, 'backend', name))).digest('hex')]));

async function observe(t, f, row) {
  const { requestId, observed } = row;
  const path = '/api/chat/requests/' + requestId;
  const [unauthenticated, migrations] = await Promise.all([
    f.http(path, { cookie: '', signal: t.signal }), f.pool.query('SELECT version_num FROM alembic_version ORDER BY version_num'),
  ]);
  observed.anonymousStatus = unauthenticated.status;
  await unauthenticated.body?.cancel();
  row.provenance.migrations = migrations.rows.map(({ version_num }) => version_num);
  const response = await f.http('/api/chat', { progress: true, signal: t.signal,
    body: { lifecycle: 'durable', requestId, question: f.expected.question } });
  observed.httpStatus = response.status;
  const stream = await Array.fromAsync(frames(response));
  const start = stream[0];
  assert.equal(start?.type, 'start');
  assert.equal(start.id, requestId);
  row.threadId = start.threadId;
  observed.terminal = stream.at(-1);
  observed.earlyPlan = stream.slice(0, -1).some(frame => Object.hasOwn(frame, 'taskPlan') ||
    JSON.stringify(frame).includes('任务建议（尚未执行）'));
  const trace = await finishedTrace(f.pool, requestId);
  row.traceId = trace.id;
  observed.tracePurposes = trace.events.filter(event => event.stage === 'model.request').map(event => event.detail.purpose ?? 'unknown');
  observed.audit = trace.events.findLast(event => event.stage === 'audit')?.status ?? null;
  observed.stages = trace.events.filter(event => event.stage === 'task.plan').map(event => event.status);
  observed.effects.traceSteps = trace.events.filter(event => event.stage === 'task.step').map(event => [event.detail.taskStep, event.status]);
  observed.effects.traceTools = trace.events.filter(event => event.stage === 'tool.result').map(event => [event.tool, event.status]);
  const [state, history] = await Promise.all([snapshot(f, path),
    snapshot(f, '/api/chat/history?lifecycle=durable&threadId=' + start.threadId), readE5Effects(f.pool, requestId, observed)]);
  observed.request = state.request;
  observed.historyAnswer = history.requests.find(item => item.id === requestId)?.answer;
}

console.log(`E5 evidence ${directory}`);
for (const protocol of protocols) {
  for (const spec of scenarios) {
    test(`${protocol} ${spec.id}`, { timeout: 30000 }, async t => {
      const requestId = randomUUID();
      const start = performance.now();
      const observed = { calls: [], proposal: null, effects: { dispatches: [], mcp: null, attempts: null, savedAnswers: null } };
      const row = { runId, scenarioId: spec.id, protocol, requestId, threadId: null, traceId: null, observed,
        provenance: { version, mode: 'scripted-provider', transport: 'authenticated-loopback-web-http',
          injectedScorerControl: false, injectedToolFailure: Boolean(spec.fail), migrations: null, sourceSha256 },
        cost: { tokens: null, billedUsd: null, estimatedCny: null }, timing: { startedAt: new Date().toISOString() } };
      try {
        const f = await openE5Web(t, protocol, spec, observed, () => performance.now() - start, registrationNonce);
        row.expected = f.expected;
        await observe(t, f, row);
        row.score = score(row.expected, observed);
        assert.equal(row.score.passed, true, JSON.stringify(row.score.failures));
      } catch (error) {
        row.error = `${error.name}: ${error.message}`;
        throw error;
      } finally {
        row.timing.elapsedMs = performance.now() - start;
        writeFileSync(join(directory, `${protocol}-${spec.id}.json`), JSON.stringify(row, null, 2) + '\n', { flag: 'wx' });
      }
    });
  }
}
