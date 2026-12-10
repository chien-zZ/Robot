import { record, traced, traceId, traceScope } from './agent-trace.mjs';
import { randomUUID } from 'node:crypto';
import { shellLog } from './console-listener.mjs';
import { safetyNotice } from './web-stream.mjs';
import { problem } from './http-errors.mjs';
import { conversationId } from './conversation.mjs';
import { isUuid, webConversation } from './web-threads.mjs';

const lifecycleStates = new WeakMap();
const retryStates = new Set(['failed', 'cancelled', 'interrupted']);
const lifecycleLevels = { failed: 'ERROR', interrupted: 'WARN', disconnected: 'WARN' };

function streamTurn(res, signal, messageId, streaming, previous) {
  const emit = (type, data) => {
    signal.throwIfAborted();
    if (blocked && type !== 'replace' && type !== 'error') throw problem(422, safetyNotice);
    res.write(JSON.stringify({ type, ...data }) + '\n');
  };
  let blocked = false;
  const turn = streaming && { memory: { id: messageId }, signal, previous,
    delta: text => emit('delta', { text }), step: text => emit('step', { text }),
    correct: () => emit('correction', { text: '更正：' }),
    block() {
      blocked = true;
      emit('replace', { text: safetyNotice });
      throw problem(422, safetyNotice);
    },
  };
  return { turn, emit };
}

async function serveAnswer(res, signal, turn, emit, prepare) {
  try {
    const generate = await prepare();
    signal.throwIfAborted();
    if (turn) {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'X-Accel-Buffering': 'no' });
      emit('start', { id: turn.memory.id });
    }
    const result = await generate();
    signal.throwIfAborted();
    record('delivery', 'http_response', {}, result);
    if (!turn) return result;
    emit('done', result);
  } catch (error) {
    if (signal.aborted) return;
    const failure = failureFor(error);
    if (!res.headersSent) throw failure;
    emit('error', { message: failure.message });
  }
}

function ndjson(req) {
  return req.headers.accept?.includes('application/x-ndjson');
}

function failureFor(error) {
  return [409, 422, 503].includes(error.status) ? error : problem(502, '模型暂时无法回答，请重试。');
}

const jobKey = (accountId, id) => JSON.stringify([accountId, id]);

function frame(res, type, data) {
  res.write(JSON.stringify({ type, ...data }) + '\n');
}

function logLifecycle(stage, status, { requestId, threadId }, id = traceId()) {
  const trace = id ? ` trace_id=${id}` : '';
  shellLog(lifecycleLevels[status] ?? 'INFO', '网页聊天', `${stage} status=${status} thread_id=${threadId} request_id=${requestId}${trace}`);
}

function recordJob(status, ids) {
  record('chat.job', status, ids);
  logLifecycle('chat.job', status, ids);
}

function logDisconnect(job) {
  logLifecycle('chat.transport', 'disconnected', { requestId: job.request.id, threadId: job.threadId }, job.traceId);
}

async function runJob(job, settings, { requests, channel, view, makeTurn }) {
  const { accountId, request, threadId, signal } = job;
  const ids = { requestId: request.id, threadId };
  const window = JSON.stringify(conversationId(webConversation(accountId, threadId)));
  return traced('web', 'web', traceScope(window), async () => {
    job.traceId = traceId() ?? null;
    recordJob('saved', ids);
    if (job.transportDisconnected) logDisconnect(job);
    try {
      signal.throwIfAborted();
      const answer = await channel.answer(accountId, request.id, request.question,
        { ...settings, mode: request.mode ?? settings.mode }, makeTurn(job), threadId);
      if ((await requests.get(accountId, request.id)).status === 'running') {
        signal.throwIfAborted();
        await requests.finish(accountId, request.id, 'completed', { answer, attempt: request.attempt });
      }
    } catch (error) {
      if ((await requests.get(accountId, request.id)).status === 'running') {
        const failure = signal.aborted ? '已停止本次回答。' : failureFor(error).message;
        await requests.finish(accountId, request.id, signal.aborted ? 'cancelled' : 'failed', { error: failure, attempt: request.attempt });
      }
    }
    const persisted = await requests.get(accountId, request.id);
    recordJob(persisted.status, ids);
    if (job.transportDisconnected) record('chat.transport', 'disconnected', ids);
    return view(accountId, persisted);
  });
}

function jobSubscribers() {
  function disconnect(job) {
    if (job.transportDisconnected) return;
    job.transportDisconnected = true;
    if (job.traceId !== undefined) logDisconnect(job);
  }

  function emit(job, type, data) {
    for (const subscriber of job.subscribers) {
      if (subscriber.viewer && !subscriber.viewer.live()) continue;
      if (!subscriber.res.destroyed && (!subscriber.resuming || ['done', 'error', 'replace'].includes(type))) {
        frame(subscriber.res, type, data);
      }
    }
  }

  function attach(job, res, resuming, viewer) {
    viewer?.assertLive();
    if (res.destroyed) {
      disconnect(job);
      return Promise.resolve();
    }
    return new Promise(resolve => {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'X-Accel-Buffering': 'no' });
      const subscriber = { res, resuming, viewer, detach };
      function detach(interrupted) {
        job.subscribers.delete(subscriber);
        res.off('close', close);
        unobserve?.();
        if (interrupted) disconnect(job);
        if (!res.destroyed) res.end();
        resolve();
      }
      const close = () => detach(true);
      let unobserve;
      res.once('close', close);
      job.subscribers.add(subscriber);
      unobserve = viewer?.observe(close);
      if (job.subscribers.has(subscriber)) frame(res, 'start', { id: job.request.id, threadId: job.threadId });
    });
  }

  function endSubscribers(job) {
    for (const subscriber of job.subscribers) subscriber.detach(false);
  }

  return { attach, emit, endSubscribers };
}

function assertAdmissionLive(req, res, viewer) {
  if (res.destroyed || req.aborted) throw problem(409, '连接已断开。');
  viewer?.assertLive();
}

function jobStreams(channel, requests, view) {
  const jobs = new Map();
  const { attach, emit, endSubscribers } = jobSubscribers();

  function makeTurn(job) {
    const event = (type, data) => {
      job.signal.throwIfAborted();
      emit(job, type, data);
    };
    return { memory: { id: job.request.id }, signal: job.signal,
      delta: text => event('delta', { text }), step: text => event('step', { text }),
      correct: () => event('correction', { text: '更正：' }),
      block() {
        event('replace', { text: safetyNotice });
        throw problem(422, safetyNotice);
      },
      async beforeSave(db) {
        await requests.guardSave(job.accountId, job.request.id, job.request.attempt, db);
        job.signal.throwIfAborted();
      },
      completeSaved(row, db) {
        job.signal.throwIfAborted();
        return requests.completeSaved(job.accountId, job.request.id, job.threadId, row, db);
      },
    };
  }

  function startJob(accountId, request, settings) {
    const key = jobKey(accountId, request.id);
    const controller = new AbortController();
    const job = { accountId, request, threadId: request.threadId, controller, signal: controller.signal,
      subscribers: new Set(), transportDisconnected: false };
    jobs.set(key, job);
    job.promise = Promise.resolve().then(async () => {
      try {
        const result = await runJob(job, settings, { requests, channel, view, makeTurn });
        if (result.status === 'completed') emit(job, 'done', { answer: result.answer });
        else emit(job, 'error', { message: result.error, status: result.status });
      } catch {
        emit(job, 'error', { message: '后台暂时无法保存回答状态。' });
      } finally {
        jobs.delete(key);
        endSubscribers(job);
      }
    });
    return job;
  }

  return { jobs, attach, startJob };
}

function admissionGuard(jobs, pending) {
  let minute, total = 0;
  const attempts = new Map();

  function onThread(accountId, threadId) {
    return pending.has(jobKey(accountId, threadId))
      || [...jobs.values()].some(job => job.accountId === accountId && job.threadId === threadId);
  }

  function guard(accountId, threadId, req) {
    if (onThread(accountId, threadId)) throw problem(409, '上一条消息正在生成，请等待回答。');
    const now = Math.floor(Date.now() / 60000);
    if (minute !== now) {
      minute = now;
      total = 0;
      attempts.clear();
    }
    const address = req.socket.remoteAddress;
    const count = attempts.get(address) ?? 0;
    if (jobs.size + pending.size >= 4 || total >= 30 || count >= 10) throw problem(429, '请求较多，请稍后重试。');
    total++;
    attempts.set(address, count + 1);
  }

  function holdThread(accountId, threadId, held) {
    const key = jobKey(accountId, threadId);
    if (held) pending.add(key);
    else pending.delete(key);
  }

  return { onThread, guard, holdThread };
}

function recoverJobs(requests) {
  let recovery;
  return () => recovery ??= recover().catch(error => {
    recovery = undefined;
    throw error;
  });

  async function recover() {
    const interrupted = await requests.interruptRunning();
    for (const item of interrupted) {
      const window = JSON.stringify(conversationId(webConversation(item.accountId, item.threadId)));
      traced('web', 'web', traceScope(window), async () => {
        recordJob('interrupted', { requestId: item.id, threadId: item.threadId });
      }).catch(() => {});
    }
  }
}

async function requestView(requests, accountId, { attempt, ...snapshot }) {
  const { answer, error } = await requests.outcome(accountId, snapshot) ?? {};
  return { ...snapshot, answer, error };
}

function jobAdmission({ guard, holdThread, startJob }) {
  return async (accountId, req, settings, persist) => {
    let threadId, result;
    try {
      result = await persist(id => {
        guard(accountId, id, req);
        holdThread(accountId, id, true);
        threadId = id;
      });
    } finally {
      if (threadId !== undefined) holdThread(accountId, threadId, false);
    }
    if (result.accepted || result.started) startJob(accountId, result.request, settings);
    return result;
  };
}

function createLifecycle(store, channel) {
  const requests = channel.threads.requests;
  const pending = new Set();
  const sessions = new Map();
  const recover = recoverJobs(requests);
  const view = (accountId, request) => requestView(requests, accountId, request);
  const { jobs, attach, startJob } = jobStreams(channel, requests, view);
  const { onThread, guard, holdThread } = admissionGuard(jobs, pending);
  const withAdmission = jobAdmission({ guard, holdThread, startJob });

  async function status(accountId, requestId) {
    const request = await view(accountId, await requests.get(accountId, requestId));
    const thread = await channel.threads.describe(accountId, request.threadId);
    return { request, thread, retryable: retryStates.has(request.status) };
  }

  async function model() {
    const settings = await store.model();
    if (settings.mode === 'fixed') throw problem(503, '网页问答需要管理员先启用大模型。');
    return settings;
  }

  function respond(accountId, request, req, res, viewer, resuming = true) {
    const job = jobs.get(jobKey(accountId, request.id));
    if (ndjson(req) && request.status === 'running' && job) return attach(job, res, resuming, viewer);
    return status(accountId, request.id);
  }

  return {
    recover,
    status,
    onThread,
    guard,
    holdThread,
    sessions,
    history: requests.transcript,
    async remove(accountId, threadId, confirmed) {
      if (onThread(accountId, threadId)) throw problem(409, '会话正在生成，请先停止回答。');
      holdThread(accountId, threadId, true);
      try {
        const result = await requests.remove(accountId, threadId, confirmed);
        sessions.delete(JSON.stringify(conversationId(webConversation(accountId, threadId))));
        return result;
      } finally { holdThread(accountId, threadId, false); }
    },
    async admit(accountId, input, req, res, viewer) {
      const settings = await requests.lookup(accountId, input.requestId) ? undefined : await model();
      if (res.destroyed || req.aborted) return;
      const check = () => assertAdmissionLive(req, res, viewer);
      check();
      const { accepted, request } = await withAdmission(accountId, req, settings,
        guard => requests.admit(accountId, input, guard, check));
      return respond(accountId, request, req, res, viewer, !accepted);
    },
    async resume(accountId, requestId, req, res, viewer) {
      return respond(accountId, await requests.get(accountId, requestId), req, res, viewer);
    },
    async retry(accountId, requestId, req, res, viewer) {
      let request = await requests.get(accountId, requestId), started = false;
      if (request.status !== 'running') {
        if (!retryStates.has(request.status)) throw problem(409, '请求已完成。');
        const settings = await model();
        if (res.destroyed || req.aborted) return;
        const check = () => assertAdmissionLive(req, res, viewer);
        check();
        const result = await withAdmission(accountId, req, settings,
          guard => requests.start(accountId, requestId, request.attempt, guard, check));
        ({ request, started } = result);
      }
      return respond(accountId, request, req, res, viewer, !started);
    },
    async stop(accountId, requestId) {
      const current = await requests.get(accountId, requestId);
      const job = jobs.get(jobKey(accountId, current.id));
      if (current.status === 'running' && job) {
        job.controller.abort();
        await job.promise;
      }
      return status(accountId, requestId);
    },
  };
}

function legacyChat(store, channel, lifecycle) {
  const sessions = lifecycle?.sessions ?? new Map();
  const budget = lifecycle ?? admissionGuard(new Map(), new Set());
  return async (req, res, id, { question, mode, revises, threadId, requestId } = {}) => {
    if (typeof question !== 'string' || !question.trim() || question.length > 500
      || (mode !== undefined && !['knowledge', 'model'].includes(mode))) {
      throw problem(422, '请输入 1–500 字的消息，并使用支持的问答模式。');
    }
    if (requestId !== undefined && !isUuid(requestId)) throw problem(422, '请求编号无效。');
    const thread = await channel?.threads?.resolve(id, threadId);
    const window = JSON.stringify(conversationId(webConversation(id, thread)));
    const now = Date.now();
    for (const [key, session] of sessions) if (!session.pending && session.expires <= now) sessions.delete(key);
    let session = sessions.get(window);
    // A legacy follow-up can wait for a disconnected stream to finish cleaning up.
    if (session?.pending?.signal.aborted) {
      await session.pending.finished;
      session = sessions.get(window);
    }
    if (res.destroyed || req.aborted) return;
    if (session?.pending || budget.onThread(id, thread)) throw problem(409, '上一条消息正在生成，请等待回答。');
    if (!session || session.expires <= now) {
      if (sessions.size >= 300) throw problem(429, '网页会话已满，请稍后重试。');
      session = { history: [], expires: now + 1800000 };
    }
    const streaming = ndjson(req);
    if (revises !== undefined && (!streaming || !session.latest || revises !== session.latest.id)) throw problem(409, '只能修改此会话最近的问题。');
    const controller = new AbortController();
    const { signal } = controller;
    const messageId = requestId?.toLowerCase() ?? randomUUID();
    const previous = revises && session.latest;
    const { emit, turn } = streamTurn(res, signal, messageId, streaming, previous);
    const cleanup = Promise.withResolvers();
    const release = () => {
      session.pending = undefined;
      budget.holdThread(id, thread, false);
      cleanup.resolve();
    };
    const close = () => controller.abort();
    budget.guard(id, thread, req);
    sessions.set(window, session);
    if (streaming) res.once('close', close);
    session.pending = { signal, finished: cleanup.promise };
    budget.holdThread(id, thread, true);
    session.expires = now + 1800000;
    try {
      const result = await traced('web', 'web', traceScope(window), () => serve().finally(release));
      if (res.headersSent && !res.destroyed) res.end();
      return result;
    } finally {
      res.off('close', close);
    }

    async function serve() {
      return serveAnswer(res, signal, turn, emit, async () => {
        const settings = await store.model();
        signal.throwIfAborted();
        if (settings.mode === 'fixed') throw problem(503, '网页问答需要管理员先启用大模型。');
        if (threadId !== undefined) await channel?.threads?.resolve(id, threadId);
        signal.throwIfAborted();
        if (channel?.reserve && !await channel.reserve(id, thread, messageId)) throw problem(409, '此消息已提交。');
        signal.throwIfAborted();
        session.latest = turn ? turn.memory : undefined;
        return () => answer({ ...settings, mode: mode ?? settings.mode }, question.trim());
      });
    }

    async function answer(settings, content) {
      if (channel) return { answer: await channel.answer(id, messageId, content, settings, turn, thread) };
      const retained = session.history.filter(entry => entry.id !== previous?.id);
      const { mode } = settings;
      const history = retained.filter(item => item.mode === mode).flatMap(item => item.messages);
      const answer = await store.answer({ ...settings, mode }, content, history, undefined, {
        includeKnowledge: true, outputFormat: 'markdown', turn, signal,
      });
      signal.throwIfAborted();
      retained.push({ id: messageId, mode, messages: [{ role: 'user', content }, { role: 'assistant', content: answer }] });
      session.history = retained.slice(-6);
      return { answer };
    }
  };
}

export function webChat(store, channel) {
  const lifecycle = channel?.threads?.requests
    && (lifecycleStates.get(channel) || createLifecycle(store, channel));
  if (lifecycle && !lifecycleStates.has(channel)) lifecycleStates.set(channel, lifecycle);
  const legacy = legacyChat(store, channel, lifecycle);
  const handler = async (req, res, id, data = {}, viewer) => {
    if (req.method === 'GET') return { reminders: await channel.reminders(id) };
    if (data.lifecycle !== 'durable') return legacy(req, res, id, data);
    if (!lifecycle) throw problem(503, '网页任务暂不可用。');
    if (!isUuid(data.requestId)) throw problem(422, '持久任务需要请求编号。');
    if (data.revises !== undefined) throw problem(409, '持久任务暂不支持修改已提交的问题。');
    if (typeof data.question !== 'string' || !data.question.trim() || data.question.length > 500
      || (data.mode !== undefined && !['model', 'knowledge'].includes(data.mode))) {
      throw problem(422, '请输入 1–500 字的消息，并使用支持的问答模式。');
    }
    const threadId = data.threadId === undefined ? undefined : await channel.threads.resolve(id, data.threadId);
    return lifecycle.admit(id, { requestId: data.requestId, threadId, question: data.question, mode: data.mode }, req, res, viewer);
  };
  handler.jobs = lifecycle;
  return handler;
}
