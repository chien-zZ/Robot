import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { installTracing, openTraceStore } from '../../../agent-trace.mjs';
import { executionMetadata, executionStatus } from '../../../trace-execution.mjs';
import { fixture } from '../../../tests/web-lifecycle-fixture.mjs';
import { runtime } from './cluster.mjs';
import { observeKnowledge } from './evidence.mjs';
import { chatBody, fixtureAnswer, guarded, noteRequest } from './transport.mjs';
import { previews } from './citations.mjs';
import { digest } from './catalog.mjs';

const stages = new Set(['audit', 'reply.correction', 'reply.review', 'model.request', 'model.response', 'model.budget',
  'knowledge.retrieval', 'knowledge.validation', 'tool.request', 'tool.result', 'chat.job']);

export function observeEvent(row, stage, status, detail, payload) {
  if (!stages.has(stage)) return;
  if (stage === 'model.request') noteRequest(row, detail, payload);
  const event = { stage, status: executionStatus(stage, status), ...executionMetadata(detail, stage) };
  if (stage === 'audit' && ['INCOMPLETE_TASK', 'COMPLETE_TASK'].includes(status)) event.status = status;
  if (stage === 'tool.request') Object.assign(event, { round: detail.round, attempt: detail.attempt });
  if (Number.isInteger(detail.ms)) event.ms = detail.ms;
  if (stage.startsWith('tool.')) event.knowledge = detail.tool === 'consult_knowledge';
  if (stage.startsWith('model.')) {
    event.attempt = detail.attempt;
    event.protocol = detail.protocol;
    event.http = detail.http;
  }
  row.events.push(event);
}

async function trace(pool, current) {
  const store = openTraceStore(pool);
  return installTracing(() => ({
    ...store,
    write(active, stage, status, detail, payload) {
      const ctx = current();
      if (ctx) observeEvent(ctx.row, stage, status, detail, payload);
      return store.write(active, stage, status, detail);
    },
  }));
}

async function observe(ctx, service) {
  const { http, pool, origin } = service;
  const { item, row, requestId } = ctx;
  row.origin = origin;
  const response = await http('/api/chat', { body: chatBody(ctx), progress: true, signal: AbortSignal.timeout(330000) });
  row.http = response.status;
  if (!response.ok || !response.headers.get('content-type')?.includes('application/x-ndjson')) {
    row.failure = 'admission';
    return;
  }
  const frames = (await response.text()).trim().split('\n').map(line => JSON.parse(line));
  ctx.thread = frames[0].threadId;
  if (frames[0].id !== requestId || !/^[a-f0-9-]{36}$/u.test(ctx.thread)) throw Error('会话不一致');
  const terminal = frames.at(-1);
  row.terminal = terminal.type;
  row.answer = terminal.answer ?? null;
  if (/知识库中未找到依据/u.test(terminal.message)) row.message = 'no_evidence';
  if (/资料存在冲突/u.test(terminal.message)) row.message = 'conflict';
  if (/没有知识库读取权限/u.test(terminal.message)) row.message = 'acl';
  const read = await http('/api/chat/history?lifecycle=durable&threadId=' + ctx.thread);
  const { requests, history } = await read.json();
  const saved = requests?.[0];
  row.readback = { http: read.status, status: saved?.status, answerHash: digest(saved?.answer ?? null),
    count: requests?.length, mode: saved?.mode, questionHash: digest(saved?.question ?? null) };
  row.history = read.ok && history?.length === 0 && requests?.length === 1 && saved.id === requestId &&
    saved.mode === (item.fault ? 'knowledge' : null) && saved.threadId === ctx.thread &&
    saved.question === item.question && saved.answer === row.answer && !saved.citationStates &&
    (row.terminal === 'done' ? saved.status === 'completed' : saved.status === 'failed');
  row.previews = await previews(row, http);
  for (let i = 0; i < 100; i++) {
    const found = await pool.query("SELECT 1 FROM trace t JOIN event e ON e.trace_id=t.id WHERE t.ended IS NOT NULL " +
      "AND e.stage='chat.job' AND e.detail::jsonb->>'requestId'=$1 LIMIT 1", [requestId]);
    if (found.rowCount) return;
    await delay(25);
  }
  row.failure = 'trace';
}

async function closeAll(hooks) {
  let failed = false;
  for (const hook of hooks) {
    try { await hook(); } catch { failed = true; }
  }
  if (failed) throw Error('临时服务清理失败');
}

export async function web(config, passages, ingest, work) {
  const hooks = [];
  const t = { after: hook => hooks.push(hook) };
  let active, mapping;
  const current = () => active;
  const original = globalThis.fetch;
  const secrets = config.secrets ??= new Set();
  const transport = guarded(config, current);
  globalThis.fetch = transport;
  try {
    const service = await fixture(t, async (directory, store) => {
      mapping = await ingest(store.pool, passages);
      secrets.add(store.pool.options.password);
      const worker = runtime(store.pool, directory, secrets);
      t.after(() => worker.close());
      await worker.prewarm();
      t.after(await trace(store.pool, current));
      const knowledge = observeKnowledge(worker, current);
      store.knowledge = knowledge;
      store.model = () => ({ mode: 'model', agentPolicy: config.policy });
      store.answer = (reply, ...args) => fixtureAnswer(config, active.row, knowledge, reply, ...args);
    }, { databaseAuth: true, tracing: false, foreignLogin: false });
    secrets.add(service.cookies[0].split('=').slice(1).join('='));
    await work(async (item, row) => {
      active = { item, row, mapping, requestId: randomUUID() };
      try {
        await observe(active, service);
      } catch (error) {
        row.failure = error.name === 'TimeoutError' ? 'timeout' : 'observation';
      } finally {
        active = undefined;
      }
    });
  } finally {
    try { await closeAll(hooks); } finally { globalThis.fetch = original; }
  }
}
