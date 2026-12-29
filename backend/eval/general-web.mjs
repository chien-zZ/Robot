import { randomUUID } from 'node:crypto';
import { consoleServer } from '../console-api.mjs';
import { consoleAccounts } from '../console-accounts.mjs';
import { accountAuth } from '../console-auth.mjs';
import { responder } from '../reply.mjs';
import { provisionTravelBinding } from '../travel-bindings.mjs';
import { accountClient, loginCookie } from '../tests/account-fixtures.mjs';
import { travelWorker } from '../tests/travel-resume-fixture.mjs';
import { fixture } from '../tests/web-lifecycle-fixture.mjs';
import { scriptedCompletion } from './general-model.mjs';

const base = 'https://echo-general-eval.invalid/v1';
const document = '住宿费发票遗失的，须提供书面情况说明和发票复印件。';
const writeTables = {
  tasks: 'travel_tasks', drafts: 'travel_drafts', resumeEvents: 'travel_resume_events', reviewEvents: 'travel_review_events',
  tickets: 'travel_sandbox_tickets', reminders: 'private_reminders', preferences: 'preferences', documents: 'documents',
};

async function uploadKnowledge(t, { store, pool, channel }, document) {
  const auth = accountAuth(consoleAccounts(pool));
  const client = await accountClient(t, consoleServer({ auth, knowledge: store.knowledge, store, channel }));
  const cookie = await loginCookie(client.origin);
  const query = new URLSearchParams({ filename: document.filename, visibility: 'workspace' });
  const response = await client.request(`/api/knowledge/documents?${query}`, { method: 'POST', cookie,
    raw: document.text, headers: { 'Content-Type': 'application/octet-stream' } });
  const { id } = await response.json();
  if (response.status !== 200 || !/^[a-f0-9]{32}$/u.test(id)) throw Error(`Synthetic upload did not return a document ID (HTTP ${response.status})`);
  return { http: response.status, id, filename: document.filename };
}

export async function openWeb(t, scenario) {
  const db = JSON.parse(process.env.ECHO_TEST_POSTGRES ?? 'null');
  if (db?.host !== '127.0.0.1' || db.database !== 'postgres' || db.user !== 'postgres') {
    throw Error('Run through backend/tests/disposable_postgres.py with its loopback test cluster');
  }
  let script, modelState;
  const fetchHttp = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (url === `${base}/chat/completions` || url === `${base}/responses`) {
      return Promise.resolve(scriptedCompletion(JSON.parse(options.body), script, modelState));
    }
    if (new URL(url).hostname === '127.0.0.1') return fetchHttp(url, options);
    throw Error('Unexpected non-loopback eval transport');
  });
  const service = await fixture(t, async (directory, store, employee, approver) => {
    if (scenario.binding) await provisionTravelBinding(store.pool, 'grant', employee, approver);
    const id = randomUUID().replaceAll('-', '');
    await store.pool.query(`WITH doc AS (
      INSERT INTO documents(id,workspace,owner,visibility,acl_scope,filename,digest,original)
      VALUES ($1,'travel-web','editor','workspace','','合成住宿制度.md',$1,$2) RETURNING id
    ) INSERT INTO chunks(document_id,ordinal,text,terms) SELECT id,1,$3,ARRAY['遗失','报销'] FROM doc`,
    [id, Buffer.from(document), document]);
    const { travelStep, ...runtime } = travelWorker(store.pool, directory);
    t.after(() => runtime.close());
    const knowledge = scenario.travelStep === false ? runtime : { ...runtime, travelStep };
    store.knowledge = knowledge;
    store.model = () => ({ mode: scenario.defaultMode ?? 'model' });
    const pool = [{ id: 'general-eval', base, model: 'scripted', protocol: scenario.protocol ?? 'chat' }];
    store.answer = (reply, ...args) => responder({ reply }, { pool, knowledge })(...args);
  }, { databaseAuth: true });
  const upload = scenario.upload ? await uploadKnowledge(t, service, scenario.upload) : null;
  return { ...service, upload, select(value) {
    script = value;
    modelState = {};
  } };
}

async function writeCounts(pool) {
  const fields = Object.entries(writeTables).map(([key, table]) => `(SELECT count(*)::int FROM ${table}) AS "${key}"`);
  return (await pool.query(`SELECT ${fields.join(', ')}`)).rows[0];
}

async function traceCounters(pool, requestId, admitted) {
  const { rows } = await pool.query(`SELECT trace_id,stage,status,tool,detail::jsonb AS detail FROM event
    WHERE trace_id=(SELECT trace_id FROM event WHERE stage='chat.job' AND status='saved' AND detail::jsonb->>'requestId'=$1)
    ORDER BY seq`, [requestId]);
  if (admitted && !rows.length) throw Error('Missing production job trace');
  const modelByPurpose = {};
  const toolOffers = [];
  const tools = {};
  const toolRequests = {};
  const rejectedTools = [];
  const retrievals = [];
  const audits = [];
  const add = (values, key) => { values[key] = (values[key] ?? 0) + 1; };
  for (const { stage, status, tool, detail } of rows) {
    if (stage === 'model.request') {
      add(modelByPurpose, detail.purpose);
      toolOffers.push({ purpose: detail.purpose, names: detail.tools ?? [] });
    }
    if ((stage === 'plan.step' && status === 'running') || stage === 'tool.result') add(tools, tool);
    if (stage === 'knowledge.retrieval') {
      add(tools, 'knowledge_retrieval');
      retrievals.push({ status, count: detail.count ?? null });
    }
    if (stage === 'audit') audits.push({ status, purpose: detail.purpose ?? null });
    if (stage === 'tool.request') add(toolRequests, tool);
    if (stage === 'tool.admission' && status !== 'validated') rejectedTools.push(tool);
  }
  return { traceId: rows[0]?.trace_id ?? null, route: rows.find(row => row.stage === 'routing')?.status ?? null,
    modelByPurpose, intentCalls: modelByPurpose.web_intent ?? 0, audits, retrievals, toolOffers,
    answerCalls: (modelByPurpose.answer ?? 0) + (modelByPurpose.knowledge_answer ?? 0),
    modelCalls: Object.values(modelByPurpose).reduce((total, count) => total + count, 0), tools, toolRequests, rejectedTools };
}

function checkpointPath(id) {
  return `/api/chat/requests/${id}/travel`;
}

export async function exhaustBudget({ pool, http }, id) {
  if (!id) throw Error('Missing budget fixture request');
  const response = await http(checkpointPath(id));
  if (response.status !== 200) throw Error(`Budget fixture returned HTTP ${response.status}`);
  const { checkpoint_version } = await response.json();
  await pool.query(`INSERT INTO travel_task_attempts(task_id,attempt_id,plan_version,checkpoint_version,execution_owner,
    kind,reserved_at,reserved_ms,settled_at,settled_ms)
    SELECT id,gen_random_uuid(),plan_version,checkpoint_version,execution_owner,'model',now(),10,now(),10
    FROM travel_tasks CROSS JOIN generate_series(1,5) WHERE request_id=$1`, [id]);
  return async () => {
    const checked = await http(checkpointPath(id));
    const after = await checked.json();
    return { http: checked.status, waiting: after.waiting_reason, modelCalls: after.budget?.model_calls,
      stepsUsed: after.budget?.steps_used, sameCheckpoint: checkpoint_version === after.checkpoint_version };
  };
}

async function readCitations({ http, origin, upload }, answer) {
  const citations = [];
  for (const match of (answer ?? '').matchAll(/\]\((https?:\/\/[^\s)]+)\)/gu)) {
    const link = new URL(match[1]);
    if (link.origin !== origin || !link.searchParams.has('citation')) continue;
    const response = await http(`/api/chat${link.search}`);
    const { document_id, filename, text } = await response.json();
    const start = Number(link.searchParams.get('start'));
    const end = Number(link.searchParams.get('end'));
    citations.push({ http: response.status, documentId: document_id ?? null, filename: filename ?? null,
      excerpt: text?.slice(start, end) ?? null, matchesUpload: Boolean(upload && upload.id === document_id) });
  }
  return citations;
}

export async function observe(service, turn, threadId) {
  const { http, pool } = service;
  const before = await writeCounts(pool);
  const id = randomUUID();
  service.select(turn.script);
  const body = { lifecycle: 'durable', requestId: id, question: turn.question, ...(threadId && { threadId }) };
  const response = await http('/api/chat', { body, ndjson: true, signal: AbortSignal.timeout(30000) });
  const ndjson = response.headers.get('content-type')?.includes('application/x-ndjson');
  const frames = ndjson ? (await response.text()).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [await response.json()];
  const terminal = frames.at(-1) ?? {};
  const nextThread = frames[0]?.threadId ?? threadId;
  const checkpoint = await http(checkpointPath(terminal.travelRequestId ?? id));
  const state = await checkpoint.json();
  const { rows: [task] } = await pool.query('SELECT case_question FROM travel_tasks WHERE request_id=$1', [id]);
  const after = await writeCounts(pool);
  const writes = Object.fromEntries(Object.keys(after).map(key => [key, after[key] - before[key]]));
  return { threadId: nextThread, observed: {
    http: response.status, requestId: id, terminal: terminal.type ?? null, answer: terminal.answer ?? null,
    error: terminal.message ?? null, linked: Boolean(terminal.travelRequestId), travelHttp: checkpoint.status,
    waiting: state.waiting_reason ?? null, budget: state.budget ?? null, draftStatus: state.draft_status ?? null,
    caseQuestion: task?.case_question ?? null, writes, citations: await readCitations(service, terminal.answer),
    ...await traceCounters(pool, id, ndjson),
  } };
}
