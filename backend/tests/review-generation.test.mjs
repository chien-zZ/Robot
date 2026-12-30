import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { installTracing } from '../agent-trace.mjs';
import { modelBudget, ModelBudgetExceeded } from '../model-budget.mjs';
import { resetPoolCooldown } from '../model-pool.mjs';
import { responder } from '../reply.mjs';
import { traceExecution } from '../trace-execution.mjs';
import { webTaskTurn } from '../web-task-turn.mjs';
import { accountClient } from './account-fixtures.mjs';
import { durableReview } from './knowledge-handoff-fixture.mjs';
import { completionFixture } from './web-completion-fixture.mjs';

test.afterEach(resetPoolCooldown);

async function loopback(t, program) {
  const requests = [], errors = [];
  let unavailable;
  const server = createServer(async (req, res) => {
    try {
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
      requests.push({ path: req.url, key: req.headers.authorization, body });
      if (body.model === 'cold' || body.model === 'judge' && unavailable) return res.writeHead(503).end();
      const response = await program.handle(body);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(await response.text());
    } catch (error) {
      errors.push(error);
      res.writeHead(500).end();
    }
  });
  const { origin } = await accountClient(t, server);
  return { requests, errors, origin, outage(value) { unavailable = value; } };
}

for (const protocol of ['chat', 'responses']) for (const planned of [true, false]) {
  test(protocol + ' generation owns intent, repair and checklist through delivery, planned=' + planned, async t => {
    const events = [];
    t.after(await installTracing(() => ({
      async start() {}, async end() {},
      async begin() { return { id: 'suite', secrets: new Set(), pending: Promise.resolve() }; },
      write(_trace, stage, status, detail) { return () => events.push({ stage, status, detail }); },
    })));
    const program = completionFixture(protocol, { planned, subjects: ['Tray-A', 'Tray-B'], values: [12, 28], domain: '容量' });
    const http = await loopback(t, program);
    const candidate = model => ({ id: model, base: http.origin + '/' + model, model, protocol, apiKey: model });
    const pool = [candidate('cold'), candidate('writer')];
    const purposes = planned ? ['answer', 'answer', 'task_intent', 'tool_summary', 'completion_check', 'completion_repair', 'completion_check']
      : ['answer', 'answer', 'answer', 'completion_check', 'task_intent', 'completion_repair', 'completion_check'];
    let baseline;
    for (const scenario of ['on', 'off', 'inherited', 'empty', 'outage']) {
      resetPoolCooldown();
      program.dispatches.length = program.modelCalls.length = http.requests.length = events.length = 0;
      const deliveryReviewEnabled = ['on', 'outage'].includes(scenario);
      const settings = { mode: 'model', deliveryReviewEnabled };
      const reviewPool = scenario === 'empty' ? [] : scenario === 'inherited' ? null : [candidate('judge')];
      http.outage(scenario === 'outage');
      const answer = responder({ reply: settings }, { pool, reviewPool });
      const steps = [];
      const progress = { begin(kind) {
        const step = { kind };
        steps.push(step);
        return { finish(status) { step.status = status; } };
      } };
      const tasks = { actions: true, pending: () => [], mayRepairDirect: true,
        open: graph => ({ graph, checkpoint: { attempts: new Map(), reserve: () => true, settle: () => true },
          signal: t.signal, deadline: job.modelTurn.deadline }) };
      const job = durableReview(t, (text, history, rules, options) => answer(text, history, rules, {
        ...options, ...(!rules && { tasks, localToolRegistrations: program.registrations }),
      }), { settings, progress });
      const run = job.ask(program.goal);
      if (scenario === 'outage') {
        await assert.rejects(run, /审核服务/u);
        assert.deepEqual(job.saved, []);
      } else {
        await run;
        assert.deepEqual(job.saved, [[program.goal, program.final, 'request']]);
        assert.deepEqual(job.events.filter(([kind]) => kind === 'send'), [['send', program.final]]);
      }
      assert.deepEqual(http.errors, []);
      assert.equal(program.dispatches.length, 2);
      assert.deepEqual(program.writes, []);
      const execution = traceExecution(events, true);
      const expected = deliveryReviewEnabled ? [...purposes, 'reaudit'] : purposes;
      assert.deepEqual(execution.attempts.map(row => row.purpose), expected);
      const models = expected.map((_, i) => !i ? 'cold' : i < purposes.length ? 'writer' : 'judge');
      assert.deepEqual(http.requests.map(row => row.key), models.map(id => 'Bearer ' + id));
      assert.deepEqual(execution.attempts.map(row => row.candidateId), models);
      assert.equal(execution.stages.generation.attempts, purposes.length);
      assert.equal(execution.stages.review?.attempts ?? 0, Number(deliveryReviewEnabled));
      const usage = job.modelTurn.budget.taskUsage();
      assert.deepEqual([usage.generated, usage.reviewed, usage.repaired], [purposes.length, Number(deliveryReviewEnabled), true]);
      const verdicts = events.filter(row => row.stage === 'review.result');
      assert.deepEqual(verdicts.slice(0, -1).map(row => row.detail.role), ['generation', 'generation', 'generation']);
      assert.equal(verdicts.at(-1).status, scenario === 'outage' ? 'error' : deliveryReviewEnabled ? 'pass' : 'skipped');
      assert.equal(steps.filter(step => step.kind === 'review').length, Number(deliveryReviewEnabled));
      assert.equal(steps.filter(step => step.kind === 'generation').length, purposes.length);
      const generation = {
        requests: JSON.stringify(http.requests.slice(0, purposes.length)).replace(/[a-f0-9]{64}|[a-f0-9-]{36}/gu, '<id>'),
        steps: steps.filter(step => step.kind !== 'review'),
        checks: verdicts.slice(0, -1).map(({ detail, status }) => [detail.purpose, detail.attempt, status]),
      };
      baseline ??= generation;
      assert.deepEqual(generation, baseline);
    }
  });
}

test('historical review attempts retain their original accounting', () => {
  const attempts = ['task_intent', 'completion_check'].map((purpose, i) => ({
    stage: 'model.request', status: 'submitted', detail: { role: 'review', purpose, attempt: i + 1 },
  }));
  assert.deepEqual(traceExecution(attempts, true).attempts.map(row => row.stage), ['decision', 'review']);
});

test('resumed intent needs generation and summary capacity even with all review slots unused', () => {
  const budget = modelBudget({ generationRequests: 5, finalizeWithEvidence: true });
  budget.take('answer');
  const modelTurn = { budget, loop: { policy: { timeoutMs: 30000 } } };
  const task = webTaskTurn({}, { request: {}, authority: {}, modelTurn }, {});
  const resume = (generated, reviewed) => task.assertIntentBudget({
    activeMs: 0, budget: { model: { generated, reviewed, limit: 5 } },
  });
  assert.throws(() => resume(3, 0), { status: 422 });
  resume(2, 5);
  const usage = { generated: 3, reviewed: 5, limit: 5, finalized: false };
  budget.bindTask(usage, () => {});
  budget.take('task_intent');
  assert.throws(() => budget.take('completion_check'), ModelBudgetExceeded);
  budget.take('tool_summary');
  assert.equal(budget.taskUsage().generated, 5);
  assert.throws(() => budget.take('audit'), ModelBudgetExceeded);
});
