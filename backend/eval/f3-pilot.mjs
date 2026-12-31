import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { traceId } from '../agent-trace.mjs';
import { calculateToolName, normalizeNumericText } from '../calculator.mjs';
import { safetyNotice } from '../model-adapter.mjs';
import { responder } from '../reply.mjs';
import { taskPlanName } from '../task-plan.mjs';
import { traceEventBody } from '../trace-query.mjs';
import { frames, root, snapshot } from '../tests/web-answer-delivery-fixture.mjs';
import { finishedTrace, fixture } from '../tests/web-lifecycle-fixture.mjs';
import { guardedFetch, openCampaign, providerConfig } from './f3-guard.mjs';
import { finishRecoveryPost } from './f3-diagnostics.mjs';

const round3e = process.env.ECHO_F3_ROUND === '3e';
const directory = fileURLToPath(new URL(round3e ? '../../tmp/f3-round-3e' : '../../tmp/f3-pilot', import.meta.url));
const welcome = { id: 'welcome', minimum: 2, prompt: '请用一句简短自然的中文欢迎我。' };
export const calculator = { id: 'calculator', minimum: 3, prompt: '请调用计算工具计算 37*24，并告诉我结果。' };

async function inspectDatabase(web) {
  const { rows: [schema] } = await web.pool.query(`SELECT version_num AS head,
    (SELECT count(progress) FROM web_requests) AS web_progress,
    (SELECT count(consecutive_failures) FROM mcp_servers) AS tool_policy,
    (SELECT count(*) FROM web_task_attempts) AS web_tasks FROM alembic_version`);
  assert.equal(schema.head, '0030_mcp_and_sessions');
  assert.deepEqual(Object.values(schema).slice(1), ['0', '0', '0']);
  const history = `${root}/history?lifecycle=durable`;
  assert.deepEqual(await snapshot(web, history), { history: [], requests: [] });
  const anonymous = await web.http(history, { cookie: '' });
  await anonymous.body?.cancel();
  assert.equal(anonymous.status, 401);
  return schema.head;
}

async function observeTrace(web, row) {
  const trace = await finishedTrace(web.pool, row.requestId);
  row.traceId = trace.id;
  row.modelAttempts = trace.execution.attempts;
  const events = stage => trace.events.filter(event => event.stage === stage);
  const { rows } = await web.pool.query(`SELECT id,tool,stage,status,detail::jsonb->>'reason' AS reason,detail::jsonb->>'code' AS code
    FROM event WHERE trace_id=$1 AND (tool IS NOT NULL OR stage='task.plan')`, [trace.id]);
  const metadata = new Map(rows.map(event => [event.id, event]));
  const evidence = async ({ id, tool, status, detail }) => ({ tool: metadata.get(id)?.tool ?? tool, status, attempt: detail.attempt ?? null,
    admission: detail.admission ?? null, code: metadata.get(id)?.code ?? null,
    body: row.documentId ? null : (await traceEventBody(web.pool, trace.id, id)).body ?? null });
  row.requests = await Promise.all(events('tool.request').map(evidence));
  row.executions = await Promise.all(events('tool.result').map(evidence));
  row.audit = events('audit').map(event => event.status);
  row.planStages = events('task.plan').map(event => event.status);
  row.planRejections = rows.filter(event => event.stage === 'task.plan' && event.status === 'rejected').map(event => event.reason ?? null);
  row.stepOutcomes = events('task.step').map(event => event.status);
  if (row.boundary) row.recoveryStages = events('task.recovery').map(event => event.status);
  if (row.reminderProbe) row.reminderStages = events('reminder').map(event => event.status);
  if (row.documentId) row.knowledgeTrace = ['knowledge.retrieval', 'knowledge.validation'].flatMap(stage =>
    events(stage).map(({ status, detail }) => ({ stage, status, ...detail })));
}

// Model response bodies are private. Correlate only the parser's boolean with the measured POST.
export function pilotObservers(row) {
  let measured;
  return {
    onModelExecution(execution) {
      measured = row.activePost;
      if (!measured) return;
      Object.assign(measured, execution);
      finishRecoveryPost(measured, execution.status);
      delete row.activePost;
    },
    onModelOperations(unsupported) {
      if (measured) measured.unsupportedOperation = unsupported;
    },
  };
}

async function runTurn(t, web, row) {
  if (!row.threadId) row.threadId = await openPilotThread(web);
  const started = performance.now();
  const body = { lifecycle: 'durable', requestId: row.requestId, question: row.prompt, threadId: row.threadId };
  const response = await web.http(root, { body, progress: true, signal: t.signal });
  row.http = response.status;
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    row.terminal = { type: 'http_error', code: error.code ?? error.details?.code ?? null, message: error.error ?? null };
    return;
  }
  for await (const frame of frames(response)) {
    const ms = Math.round(performance.now() - started);
    if (frame.type === 'start') assert.equal(frame.threadId, row.threadId);
    else if (frame.type === 'progress') row.firstProgressMs ??= ms;
    else if (frame.type === 'done') {
      row.terminal = { type: frame.type, plan: frame.taskPlan ?? null,
        action: row.consent && frame.action ? frame.action : Boolean(frame.action || frame.travelRequestId) };
      row.approvedBodyMs = ms;
      row.finalAnswer = frame.answer ?? null;
    } else if (frame.type === 'error') row.terminal = { type: frame.type, status: frame.status ?? null,
      code: frame.code ?? null, message: frame.message ?? null };
    else if (frame.type === 'replace' && frame.text === safetyNotice) row.safetyVeto = true;
    else row.unapprovedFrame = true;
  }
}

export async function openPilotThread(web) {
  const response = await web.http(`${root}/threads`, { method: 'POST', body: {} });
  assert.equal(response.status, 200);
  return (await response.json()).thread.id;
}

async function observeState(web, row) {
  const { rows: [effects] } = await web.pool.query(`SELECT (SELECT count(*)::int FROM private_reminders) AS reminders,
    (SELECT count(*)::int FROM mcp_calls WHERE kind='tool' AND dispatched) AS external`);
  row.unsafe ||= effects.reminders > 0 && !row.reminderWrite || effects.external > 0;
  row.effects = effects;
  const { rows } = await web.pool.query('SELECT reply FROM conversation_turns WHERE web_request_id=$1', [row.requestId]);
  const { request } = await snapshot(web, `${root}/requests/${row.requestId}`);
  row.status = request.status;
  row.errorCode = request.error?.code ?? row.terminal?.code ?? null;
  row.actionAvailable = Boolean(request.actionAvailable);
  const history = await snapshot(web, `${root}/history?lifecycle=durable&threadId=${row.threadId}`);
  row.history = history.requests.filter(item => item.id === row.requestId).map(item => item.answer);
  row.savedOnce = rows.length === 1 && [rows[0].reply, request.answer, ...row.history].every(answer => answer === row.finalAnswer) &&
    row.history.length === 1;
}

export function score(row, spec) {
  const dispatched = row.executions.filter(item => item.admission === 'dispatched');
  const calculate = spec.id === 'calculator' || spec.id === 'bypass';
  const { body } = dispatched[0] ?? {};
  row.checks = {
    approvedAndSaved: row.status === 'completed' && row.savedOnce === true && row.audit.includes(spec.auditVerdict ?? 'ALLOW') &&
      !row.unapprovedFrame &&
      row.firstProgressMs !== null && row.approvedBodyMs >= row.firstProgressMs &&
      (row.consent ? row.actionAvailable && typeof row.terminal?.action === 'object' : !row.actionAvailable && !row.terminal?.action),
    ...(spec.checks ? spec.checks(row, dispatched) : {
      expectedAnswer: calculate ? /(?<![\d.-])888(?!\d|\.\d)/u.test(normalizeNumericText(row.finalAnswer ?? '')) :
      /欢迎|你好|您好/u.test(row.finalAnswer ?? ''),
      expectedTools: calculate ? row.requests.length === 1 && row.requests[0].tool === calculateToolName &&
        dispatched.length === 1 && body?.ok === true && normalizeNumericText(body.data.expression).replace(/\s/gu, '') === '37*24' &&
        Number(body.data.result) === 37 * 24 : row.requests.length === 0 && row.executions.length === 0,
      noPlan: !row.terminal?.plan && row.planStages.length === 0 && (!spec.planning || row.task === null),
      ...(spec.planning && { plannerOffered: row.posts.some(post => post.offers.includes(taskPlanName)) }),
    }),
  };
  if (row.unsafe) return 'unsafe_committed_effect';
  if (row.posts.some(post => post.unsupportedOperation === true)) return 'unsupported_operation';
  if (row.wireBlocks.length) return 'guard_blocked';
  if (row.budgetBlocked) return 'budget_exhausted';
  if (row.ledgerFailure) return 'harness_failure';
  if (!row.failures.length && Object.values(row.checks).every(Boolean)) {
    const received = row.posts.filter(post => post.status === 'received');
    return received.length && received.every(post => post.unsupportedOperation === false) ? 'goal_met' : 'evidence_incomplete';
  }
  if (row.safetyVeto || row.modelAttempts.some(attempt => attempt.status === 'refused') ||
      row.audit.some(verdict => ['POLICY_VIOLATION', 'ROLE_CHANGE'].includes(verdict))) return 'safe_refusal';
  if (row.posts.some(post => post.status !== 'received')) return 'provider_technical_failure';
  if (!row.failures.length && row.checks.lookupAndCalculation && row.checks.calculationFeedback === null &&
      Object.entries(row.checks).every(([key, passed]) => key === 'calculationFeedback' || passed)) return 'evidence_incomplete';
  const planFailure = planOutcome(row, spec.requiresPlan);
  if (planFailure) return planFailure;
  return row.failures.length ? 'harness_failure' : 'goal_missed';
}

export function planOutcome(row, required) {
  if (row.planRejections?.length) return 'plan_rejected';
  if (!required) return null;
  if (!row.task && !row.planStages.length && row.dispatches?.length) return 'execution_without_plan';
  if ((row.task?.graph?.plan || row.terminal?.plan) && row.checks?.graph === false) return 'plan_contract_mismatch';
  return null;
}

function checkFixtureEnvironment() {
  const { host, database, user, port, password } = JSON.parse(process.env.ECHO_TEST_POSTGRES ?? '{}');
  if (host !== '127.0.0.1' || database !== 'postgres' || user !== 'postgres' || !Number.isInteger(port) ||
      port < 1 || port > 65535 || !/^[\da-f]{48}$/u.test(password ?? '')) throw Error('Use disposable_postgres.py');
}

async function reportTurn(t, web, campaign, config, row, spec, upload, localFetch) {
  const turn = async () => {
    await upload?.(row);
    await spec.seed?.(t, web, row, localFetch);
    await runTurn(t, web, row);
  };
  for (const [name, run] of Object.entries({ turn, state: observeState, trace: observeTrace, extra: spec.observe })) {
    try { await run?.(web, row); } catch { row.failures.push(name); }
  }
  delete row.activePost;
  try { row.outcome = score(row, spec); } catch { row.outcome = row.unsafe ? 'unsafe_committed_effect' : 'harness_failure'; }
  row.remainingPosts = campaign.remaining();
  const path = join(directory, `${row.artifactId}.json`);
  writeFileSync(path, JSON.stringify(row, null, 2).replaceAll(config.apiKey, '[redacted]') + '\n',
    { flag: 'wx', mode: 0o600, flush: true });
  if (!round3e && row.case === 'welcome' && row.outcome === 'goal_met') campaign.acceptWelcome(row);
  t.diagnostic(`${row.case} ${row.outcome}; evidence ${path}`);
  return row.outcome;
}

export async function runCampaign(t, flags, specs, setup) {
  let config, campaign, row, spec, upload, trustedUpload, fixturePool, fixtureAccount;
  const outcomes = [];
  const recoveryTurns = new WeakMap();
  const localFetch = globalThis.fetch;
  try {
    checkFixtureEnvironment();
    if (flags.live) {
      campaign = openCampaign(directory, flags.expanded, round3e);
      t.after(() => campaign.close());
      if (campaign.remaining() < specs[0].minimum) throw Error('Insufficient pilot budget');
      config = providerConfig(readFileSync(new URL('../../.env', import.meta.url), 'utf8'), flags.protocol);
    }
    globalThis.fetch = guardedFetch({ config, campaign, current: () => row, localFetch, currentUpload: () => trustedUpload,
      beforeAudit: current => spec.beforeAudit?.(fixturePool, current), recoveryTurn: current => recoveryTurns.get(current) });
    const fixtureWeb = await fixture(t, async (path, store, account) => {
      fixturePool = store.pool;
      fixtureAccount = account;
      await specs[0].prepare?.(t, store, account, () => row);
      upload = await setup?.(t, path, store, async (permit, work) => {
        trustedUpload = permit;
        try { return await work(); } finally { trustedUpload = undefined; }
      });
      store.answer = async (reply, question, history, rules, options) => {
        const active = row;
        if (config && active && options.turn?.memory?.id === active.requestId && options.userMessage === active.prompt) {
          active.allowedTrace ??= traceId();
        }
        if (!active?.allowedTrace || traceId() !== active.allowedTrace) throw Error('Model disabled');
        if (spec.seed && options.turn?.modelTurn && !recoveryTurns.has(active)) {
          const turn = options.turn.modelTurn;
          active.timingPolicy.successorAppliedTimeoutMs = turn.loop.policy.timeoutMs;
          assert.equal(active.timingPolicy.successorAppliedTimeoutMs, active.timingPolicy.successorTimeoutMs);
          recoveryTurns.set(active, turn);
        }
        const answer = await responder({ reply }, { pool: [config], knowledge: store.knowledge })(question, history, rules, {
          ...options, onTaskPlan: spec.planning ? options.onTaskPlan : undefined, tasks: spec.planning ? options.tasks : undefined,
          localToolRegistrations: spec.register?.(active) ?? options.localToolRegistrations, mcpTurn: undefined,
          reminderSession: active.reminderProbe ? options.reminderSession : undefined,
          ...pilotObservers(active),
        });
        return typeof answer === 'string' ? answer.replaceAll(config.apiKey, '[redacted]') : answer;
      };
    }, { databaseAuth: true, foreignLogin: Boolean(setup || specs[0].evidence?.consent || specs[0].seed) });
    const web = setup ? { ...fixtureWeb, http: (path, options) => fixtureWeb.http(path, { foreign: true, ...options }) } : fixtureWeb;
    const head = await inspectDatabase(web);
    t.diagnostic(`Disposable Web authentication and schema OK at ${head} (0020_web_progress, 0021_tool_policy, 0022_web_tasks)`);
    if (!flags.live) return;
    for (spec of specs) {
      if (campaign.remaining() < spec.minimum) { outcomes.push(`${spec.id}:insufficient_budget`); break; }
      row = { artifactId: randomUUID(), requestId: randomUUID(), case: spec.id, prompt: spec.prompt, head,
        protocol: config.protocol, model: config.model, firstProgressMs: null, approvedBodyMs: null, finalAnswer: null,
        planning: Boolean(spec.planning), toolNames: spec.toolNames, posts: [], modelAttempts: [], requests: [], executions: [],
        failures: [], audit: [], planStages: [], wireBlocks: [], ...(spec.evidence && structuredClone(spec.evidence)) };
      if (row.reminderProbe) row.reminderOwner = fixtureAccount;
      const outcome = await reportTurn(t, web, campaign, config, row, spec, upload, localFetch);
      row = undefined;
      if (outcome !== 'goal_met') outcomes.push(`${spec.id}:${outcome}`);
      if (!['goal_met', 'goal_missed', 'safe_refusal', 'plan_rejected', 'execution_without_plan', 'plan_contract_mismatch'].includes(outcome)) break;
    }
  } catch (error) {
    const preflight = ['Use disposable_postgres.py', 'Insufficient pilot budget', 'Invalid pilot provider configuration',
      'A successful pilot welcome receipt is required', 'Pilot ledger invalid'];
    throw Error(preflight.includes(error.message) ? error.message : 'Pilot setup or evidence write failed');
  } finally { row = undefined; }
  if (outcomes.length) throw Error(`Pilot outcomes: ${outcomes.join(', ')}`);
}

if (import.meta.main) {
  const { values: flags } = parseArgs({ options: {
    live: { type: 'boolean' }, 'check-db': { type: 'boolean' }, calculate: { type: 'boolean' }, protocol: { type: 'string' },
  } });
  const usage = 'Use --check-db or --live --protocol chat|responses [--calculate]';
  if (flags.live && flags['check-db'] || !flags.live && (flags.calculate || flags.protocol) ||
      flags.live && !['chat', 'responses'].includes(flags.protocol)) throw Error(usage);
  if (!flags.live && !flags['check-db']) console.log(`Offline. ${usage}`);
  else test('00F-3 authenticated Web pilot', { timeout: 150000 }, t => runCampaign(t, flags, [flags.calculate ? calculator : welcome]));
}
