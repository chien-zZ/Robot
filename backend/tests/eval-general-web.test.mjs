import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { catalogVersion, scenarios } from '../eval/general-scenarios-v3.mjs';
import { counts, score } from '../eval/general-score.mjs';
import { exhaustBudget, observe, openWeb } from '../eval/general-web.mjs';

const startedAt = new Date().toISOString();
const root = fileURLToPath(new URL('../../', import.meta.url));
const source = { adapter: 'durable-web-http', probe: 'backend/eval/general-web.mjs', fixture: 'backend/tests/disposable_postgres.py',
  transport: 'backend/eval/general-model.mjs' };

async function evaluate(t, scenario) {
  const results = [];
  const requests = new Map();
  let service, setupError, migration, threadId;
  try {
    service = await openWeb(t, scenario);
    migration = (await service.pool.query('SELECT version_num FROM alembic_version ORDER BY version_num')).rows.map(row => row.version_num);
  } catch (error) {
    setupError = error;
  }
  for (const turn of scenario.turns) {
    const id = `${scenario.id}.${turn.id}`;
    const row = { id, question: turn.question, expected: turn.expected,
      provenance: { ...source, selector: id, migration: migration ?? null,
        catalog: scenario.catalog, scenarioId: scenario.id, turnId: turn.id,
        binding: scenario.binding, travelStep: service ? typeof service.store.knowledge.travelStep === 'function' : null,
        protocol: scenario.protocol ?? 'chat', defaultMode: scenario.defaultMode ?? 'model', upload: service?.upload ?? null } };
    let observed = null;
    try {
      if (setupError) throw setupError;
      const inspect = turn.exhaust && await exhaustBudget(service, requests.get(turn.exhaust));
      const result = await observe(service, turn, threadId);
      threadId = result.threadId;
      observed = result.observed;
      requests.set(turn.id, observed.requestId);
      if (inspect) observed.target = await inspect();
      results.push({ ...row, observed, ...score(turn.expected, observed) });
      if (!threadId) setupError = Error('Prior turn did not establish a durable thread');
    } catch (error) {
      results.push({ ...row, observed, status: 'error', taskStatus: 'error', overheadStatus: 'error',
        failures: { execution: [{ id: 'observation-error', reason: `${error.name}: ${error.message}` }] } });
      setupError = Error('Prior turn or fixture could not be observed');
    }
  }
  return results;
}

function comparePair(results, controlId, treatmentId) {
  const [control, treatment] = [controlId, treatmentId].map(id => results.find(row => row.id === id)?.observed);
  const delta = control && treatment ? Object.fromEntries(['intentCalls', 'answerCalls', 'modelCalls'].map(key =>
    [key, treatment[key] - control[key]])) : null;
  return { controlId, treatmentId, delta };
}

test('00A records the general durable web baseline', { timeout: 240000 }, async t => {
  const results = [];
  for (const scenario of scenarios) {
    await t.test(scenario.id, async subtest => { results.push(...await evaluate(subtest, scenario)); });
  }
  const metrics = { overall: counts(results, 'status'), task: counts(results, 'taskStatus'), overhead: counts(results, 'overheadStatus') };
  const binding = comparePair(results, 'web-chat-unbound.answer', 'web-chat-bound.answer');
  const bindingComparison = { unboundId: binding.controlId, boundId: binding.treatmentId, boundMinusUnbound: binding.delta };
  const availabilityComparison = comparePair(results, 'web-greeting-travel-unavailable.greet', 'web-greeting-travel-available.greet');
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const run = { schemaVersion: 1, catalogVersion, startedAt, runtime: { node: process.version,
    gitHead: git(['rev-parse', 'HEAD']), dirty: Boolean(git(['status', '--porcelain'])) }, metrics, bindingComparison, availabilityComparison, results };
  const tmp = join(root, 'tmp');
  mkdirSync(tmp, { recursive: true });
  const output = join(mkdtempSync(join(tmp, 'eval-00a-')), 'results.json');
  writeFileSync(output, JSON.stringify(run, null, 2) + '\n');
  t.diagnostic(`00A report ${output}`);
  t.diagnostic(JSON.stringify(metrics));
  assert.equal(metrics.overall.error, 0, `See ${output} for execution errors`);
  if (process.argv.includes('--score')) assert.equal(metrics.overall.fail, 0, `See ${output} for scored failures`);
});
