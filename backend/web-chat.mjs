import { flushTraceWrites, record, traced, traceId, traceScope, TraceCleanupUnavailable } from './agent-trace.mjs';
import { createHmac, randomUUID } from 'node:crypto';
import { localTerminalEnabled, shellLog } from './console-listener.mjs';
import { jobSubscribers, safetyNotice } from './web-stream.mjs';
import { problem } from './http-errors.mjs';
import { conversationId } from './conversation.mjs';
import { isUuid, webConversation } from './web-threads.mjs';
import { canRetryWebRequest, requireWebRetry } from './web-requests.mjs';
import { travelDemoUnavailable, travelDraftMode, travelInterrupted } from './travel-demo.mjs';
import { routeDurableWebIntent } from './web-intent-routing.mjs';
import { admissionCheck, assertAdmissionLive } from './web-intent-context.mjs';
import { isTravelRequest, publicWebRequest } from './web-history.mjs';
import { progressFailure, publicProgress, trackWebProgress } from './web-progress.mjs';
import { legacyAnswer } from './web-legacy-answer.mjs';
import { createModelTurn } from './reply.mjs';
import { webTaskTurn } from './web-task-turn.mjs';
import { assertTemporaryAccount, interviewReplySettings } from './temporary-access-state.mjs';
import { webActionRoutes } from './web-task-action-http.mjs';

const lifecycleStates = new WeakMap();
const lifecycleLevels = { failed: 'ERROR', interrupted: 'WARN', disconnected: 'WARN' };
const lifecycleLabels = { saved: '任务已保存', completed: '任务已完成', failed: '任务失败', cancelled: '任务已停止',
  interrupted: '任务已中断', disconnected: '订阅已断开' };

function streamTurn(res, signal, messageId, streaming, previous, viewer, progress) {
  const emit = (type, data) => {
    signal.throwIfAborted();
    viewer?.assertLive();
    if (blocked && !['replace', 'error', 'progress'].includes(type)) throw problem(422, safetyNotice);
    res.write(JSON.stringify({ type, ...data }) + '\n');
  };
  let blocked = false;
  if (!streaming) return { emit };
  const turn = { memory: { id: messageId }, signal, previous,
    progress: progress ? trackWebProgress(1, () => true, data => emit('progress', data)) : undefined,
    step: progress ? undefined : text => emit('step', { text }),
    beforeSave() { signal.throwIfAborted(); viewer?.assertLive(); },
    block() {
      blocked = true;
      emit('replace', { text: safetyNotice });
      throw problem(422, safetyNotice);
    },
  };
  return { turn, emit };
}

async function serveAnswer(res, signal, turn, emit, viewer, prepare) {
  try {
    const generate = await prepare();
    signal.throwIfAborted();
    viewer?.assertLive();
    if (turn) {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'X-Accel-Buffering': 'no' });
      emit('start', { id: turn.memory.id });
    }
    const result = await generate();
    signal.throwIfAborted();
    if (res.destroyed) return;
    await viewer?.check?.();
    viewer?.assertLive();
    record('delivery', 'http_response', {}, result);
    if (!turn) return result;
    emit('done', result);
  } catch (error) {
    await turn?.progress?.settle(progressFailure(signal, error));
    if (signal.aborted) return;
    const failure = failureFor(error);
    if (!res.headersSent) throw failure;
    emit('error', { message: failure.message });
  }
}

function ndjson(req) {
  return req.headers.accept?.includes('application/x-ndjson');
}

function wantsProgress(req) {
  return /application\/x-ndjson\s*;\s*progress=1(?:\s*[;,]|\s*$)/iu.test(req.headers.accept ?? '');
}

function failureFor(error) {
  if (error instanceof TraceCleanupUnavailable) return problem(503, '本次偏好未遗忘，诊断正文清理失败，请稍后重试。');
  return [401, 403, 409, 422, 503].includes(error.status) ? error : problem(502, '模型暂时无法回答，请重试。');
}

const jobKey = (accountId, id) => JSON.stringify([accountId, id]);

function logLifecycle(stage, status, { requestId, threadId, attempt }, id = traceId()) {
  const trace = id ? ` trace_id=${id}` : '';
  const label = localTerminalEnabled ? `${lifecycleLabels[status]} ` : '';
  const run = localTerminalEnabled && Number.isSafeInteger(attempt) ? ` request_attempt=${attempt}` : '';
  const level = localTerminalEnabled && status === 'completed' ? 'SUCCESS' : lifecycleLevels[status] ?? 'INFO';
  shellLog(level, '网页聊天', `${label}${stage} status=${status} thread_id=${threadId} request_id=${requestId}${run}${trace}`);
}

function recordJob(status, ids) {
  record('chat.job', status, ids);
  logLifecycle('chat.job', status, ids);
}

const jobIds = ({ id, threadId, attempt }) => ({ requestId: id, threadId, attempt });

function logDisconnect(job) {
  logLifecycle('chat.transport', 'disconnected', jobIds(job.request), job.traceId);
}

async function runJob(job, settings, { store, requests, channel, view, makeTurn, travelDemo, publish }) {
  const { accountId, request, threadId, signal } = job;
  const ids = jobIds(request);
  const window = JSON.stringify(conversationId(webConversation(accountId, threadId)));
  const finish = (status, outcome) => job.continuation
    ? requests.finishNaturalTravel(accountId, request, job.continuation.request, status, outcome)
    : requests.finish(accountId, request.id, status, { ...outcome, attempt: request.attempt,
      beforeComplete: !isTravelRequest(request) ? job.authority?.assertAccess : undefined });
  return traced('web', 'web', traceScope(window), async () => {
    job.traceId = traceId() ?? null;
    recordJob('saved', ids);
    if (job.transportDisconnected) logDisconnect(job);
    try {
      signal.throwIfAborted();
      const { intentAuth, ...replySettings } = settings;
      const allowTravel = travelDemo && !intentAuth?.viewer?.temporary;
      if (!allowTravel && (job.travelOwner || isTravelRequest(request))) throw travelDemoUnavailable();
      const route = await routeDurableWebIntent(store, replySettings, job, intentAuth, allowTravel);
      let result = route;
      if (route.continuation || request.mode === travelDraftMode) {
        const { webTravelAnswer } = await import('./web-travel.mjs');
        if (route.continuation) {
          job.continuation = await requests.startNaturalTravel(accountId, request, route.continuation, () => {
            signal.throwIfAborted();
            intentAuth.viewer.assertLive();
          });
        }
        result = await webTravelAnswer(store, replySettings, job.continuation ? { ...job, ...job.continuation } : job);
      } else if (route.answer === undefined) {
        job.modelTurn ??= createModelTurn(signal, replySettings.agentPolicy);
        if (job.authority && intentAuth?.viewer) {
          const actions = store.localToolRegistrations?.some(tool => tool.authorization) || Boolean(store.mcp && !intentAuth.viewer.temporary);
          job.tasks = webTaskTurn(store.pool, job, intentAuth.viewer, intentAuth.credentialVersion, actions);
        }
        const mcpAccess = intentAuth && { ...intentAuth, delivery: assert => { job.mcpDelivery = assert; } };
        result = { answer: await channel.answer(accountId, request.id, request.question,
          { ...replySettings, mode: job.actionDecision ? 'model' : request.mode ?? route.mode ?? replySettings.mode },
          makeTurn(job, route.knowledgeHandoff), threadId, mcpAccess) };
      }
      if (job.publish) {
        await flushTraceWrites();
        await job.publish();
        record('reply', 'ready', {}, result.answer);
        recordJob('completed', ids);
        if (job.transportDisconnected) record('chat.transport', 'disconnected', ids);
        await publish(job, { answer: result.answer, progress: publicProgress(request.attempt, job.progress.current, 'completed') });
        return;
      }
      if (job.assertKnowledge) throw problem(503, '未能保存经审核的知识库答复。');
      if ((await requests.get(accountId, request.id)).status === 'running') {
        if (!result.uncertain) (job.modelTurn?.signal ?? signal).throwIfAborted();
        await finish('completed', { answer: result.answer });
      }
    } catch (error) {
      await job.progress.settle(progressFailure(signal, error));
      if ((await requests.get(accountId, request.id)).status === 'running') {
        const stopped = request.mode === travelDraftMode || job.continuation ? travelInterrupted : '已停止本次回答。';
        const failure = signal.aborted ? stopped : failureFor(error).message;
        if (job.actionDecision && /^WEB_ACTION_/u.test(error.details?.code)) job.actionError = error.details.code;
        await finish(signal.aborted ? 'cancelled' : 'failed', { error: failure });
      }
    } finally { job.tasks?.dispose(); }
    const persisted = await requests.get(accountId, request.id);
    if (persisted.attempt !== request.attempt) {
      recordJob('interrupted', ids);
      throw problem(409, '请求状态已变化，请刷新后重试。');
    }
    recordJob(persisted.status, ids);
    if (job.transportDisconnected) record('chat.transport', 'disconnected', ids);
    return view(accountId, persisted);
  }, { requestAttempt: request.attempt, webAccountId: settings.intentAuth?.viewer?.temporary ? accountId : undefined });
}

function jobStreams(store, channel, requests, view, travelDemo) {
  const jobs = new Map();
  const { attach, emit, endSubscribers, checkSubscribers } = jobSubscribers(logDisconnect);

  async function publish(job, { answer, progress, travelRequestId }) {
    await checkSubscribers(job);
    job.progress.sync(progress);
    if (job.reviewedDelta && answer && !(job.modelTurn?.signal ?? job.signal).aborted) emit(job, 'delta', { text: answer });
    emit(job, 'done', { answer, ...(travelRequestId && { travelRequestId }), ...(job.taskPlan && { taskPlan: job.taskPlan }),
      ...(job.action && { action: job.action }) });
  }

  function makeTurn(job, knowledgeHandoff) {
    const signal = job.modelTurn?.signal ?? job.signal;
    const event = (type, data) => {
      signal.throwIfAborted();
      emit(job, type, data);
    };
    job.modelTurn?.budget.bindRequest(() =>
      requests.claimRepair(job.accountId, job.request.id, job.request.attempt, job.authority.assertAccess));
    return { attempt: job.request.attempt, memory: { id: job.request.id }, signal, modelTurn: job.modelTurn,
      authority: job.authority, knowledgeHandoff, progress: job.progress,
      step: text => event('step', { text }),
      bindEvidenceDelivery: validate => { job.assertKnowledge = validate; },
      acceptTaskPlan: plan => { job.taskPlan = plan; },
      tasks: job.tasks,
      actionDecision: Boolean(job.actionDecision),
      localToolRegistrations: job.tasks?.actions ? store.localToolRegistrations : undefined,
      deferPublication(save, usesMcp, hasTaskDecision, localWrite) {
        if (!localWrite && !job.assertKnowledge && !usesMcp && !hasTaskDecision && !job.tasks?.active) return false;
        job.publish = save;
        return true;
      },
      bindLocalWrite(effect) {
        const { id, attempt } = job.request;
        const digest = effect ? createHmac('sha256', store.key ?? id).update(JSON.stringify([job.accountId, id, effect])).digest('hex') : null;
        return requests.bindLocalWrite(job.accountId, id, attempt, digest, job.authority.assertAccess);
      },
      allowReviewedDelta: () => { job.reviewedDelta = Boolean(knowledgeHandoff); },
      block() {
        event('replace', { text: safetyNotice });
        throw problem(422, safetyNotice);
      },
      async beforeSave(db) {
        await requests.guardSave(job.accountId, job.request.id, job.request.attempt, db);
        await job.tasks?.beforeSave(db);
        signal.throwIfAborted();
      },
      beforeWrite: db => job.assertKnowledge?.('save', { db }),
      async completeSaved(row, db, answer) {
        signal.throwIfAborted();
        await requests.completeSaved(job.accountId, job.request.id, job.threadId, row, db, answer);
        if (!job.publish) return;
        await job.authority.assertAccess(db, 'completed');
        await job.mcpDelivery?.(db);
        await job.assertKnowledge?.('delivery', { db, status: 'completed' });
        await job.tasks?.complete(db);
        signal.throwIfAborted();
      },
    };
  }

  function startJob(accountId, request, settings, travelOwner, actionDecision) {
    const key = jobKey(accountId, request.id);
    const controller = new AbortController();
    const job = { accountId, request, travelOwner, actionDecision, threadId: request.threadId, controller, signal: controller.signal,
      subscribers: new Set(), transportDisconnected: false };
    const viewer = settings.intentAuth?.viewer;
    const unobserve = viewer?.temporary ? viewer.observe(() => controller.abort(viewer.failure())) : undefined;
    job.progress = trackWebProgress(request.attempt, steps => requests.saveProgress?.(accountId, request, steps),
      data => emit(job, 'progress', data));
    jobs.set(key, job);
    job.promise = Promise.resolve().then(async () => {
      try {
        const result = await runJob(job, settings, { store, requests, channel, view, makeTurn, travelDemo, publish });
        if (!result) return;
        const link = result.travelRequestId ? { travelRequestId: result.travelRequestId } : {};
        if (result.status === 'completed') {
          try {
            await job.mcpDelivery?.();
            if (!job.continuation && !isTravelRequest(job.request)) await job.authority?.assertAccess(undefined, 'completed');
            await publish(job, result);
          } catch (error) {
            emit(job, 'error', { message: failureFor(error).message });
          }
        }
        else {
          job.progress.sync(result.progress);
          emit(job, 'error', { message: result.error, status: result.status, ...link, ...(job.actionError && { code: job.actionError }) });
        }
      } catch (error) {
        emit(job, 'error', { message: error.status ? failureFor(error).message : '后台暂时无法保存回答状态。' });
      } finally {
        unobserve?.();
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
        recordJob('interrupted', jobIds(item));
      }).catch(() => {});
    }
  }
}

async function requestView(requests, accountId, request, travelDemo) {
  const { answer, error, citationStates } = await requests.outcome(accountId, request) ?? {};
  return publicWebRequest({ ...request, answer, error, ...(citationStates && { citationStates }) }, travelDemo);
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
    if (result.accepted || result.started) {
      startJob(accountId, result.request, { ...settings, citationOrigin: req.headers.origin }, result.travelOwner, result.authorization);
    }
    return result;
  };
}

async function modelSettings(store) {
  const settings = await store.model();
  if (settings.mode === 'fixed') throw problem(503, '网页问答需要管理员先启用大模型。');
  return settings;
}

function travelResumeAction(requests, withAdmission, respond) {
  return async (accountId, requestId, input, req, res, viewer) => {
    const check = () => assertAdmissionLive(req, res, viewer);
    check();
    const { started, request } = await withAdmission(accountId, req, undefined,
      guard => requests.startTravel(accountId, requestId, input, guard, check));
    const response = await respond(accountId, request, req, res, viewer, !started);
    if (response !== undefined) check();
    return response;
  };
}

async function recoverTravelStatus(requests, accountId, requestId) {
  const request = await requests.get(accountId, requestId);
  if (request.travelRequestId && request.status === 'running') {
    await recoverTravelStatus(requests, accountId, request.travelRequestId);
    return requests.get(accountId, requestId);
  }
  if (request.mode === travelDraftMode && request.status === 'running' && await requests.interruptRunning(accountId, request.id)) {
    recordJob('interrupted', jobIds(request));
    return requests.get(accountId, request.id);
  }
  return request;
}

function createLifecycle(store, channel, travelDemo) {
  const requests = channel.threads.requests;
  const pending = new Set();
  const sessions = new Map();
  const recover = recoverJobs(requests);
  const view = (accountId, request) => requestView(requests, accountId, request, travelDemo);
  const { jobs, attach, startJob } = jobStreams(store, channel, requests, view, travelDemo);
  const { onThread, guard, holdThread } = admissionGuard(jobs, pending);
  const withAdmission = jobAdmission({ guard, holdThread, startJob });

  async function status(accountId, requestId) {
    const snapshot = travelDemo ? await recoverTravelStatus(requests, accountId, requestId) : await requests.get(accountId, requestId);
    const request = await view(accountId, snapshot);
    const thread = await channel.threads.describe(accountId, request.threadId);
    return { request, thread, retryable: canRetryWebRequest(snapshot) };
  }

  function respond(accountId, request, req, res, viewer, resuming = true) {
    const job = jobs.get(jobKey(accountId, request.id));
    if (ndjson(req) && request.status === 'running' && job?.request.attempt === request.attempt) {
      return attach(job, res, resuming, viewer, wantsProgress(req));
    }
    return status(accountId, request.id);
  }

  const effects = store?.pool && webActionRoutes(store, requests, withAdmission, respond, modelSettings);

  return {
    ...effects,
    recover,
    async recoverRead(accountId, scope) {
      if (!await requests.hasTaskLinks(accountId, scope)) await recover();
    },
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
    async admit(accountId, input, req, res, viewer, credentialVersion) {
      const settings = await requests.lookup(accountId, input.requestId) ? undefined : await modelSettings(store);
      if (res.destroyed || req.aborted) return;
      const check = admissionCheck(req, res, viewer, accountId, credentialVersion);
      await check();
      const reply = interviewReplySettings(settings, viewer, accountId);
      const { accepted, request } = await withAdmission(accountId, req, { ...reply, intentAuth: { viewer, credentialVersion } },
        guard => requests.admit(accountId, input, guard, check));
      return respond(accountId, request, req, res, viewer, !accepted);
    },
    async resume(accountId, requestId, req, res, viewer) {
      return respond(accountId, await requests.get(accountId, requestId), req, res, viewer);
    },
    ...(travelDemo && { resumeTravel: travelResumeAction(requests, withAdmission, respond) }),
    async retry(accountId, requestId, req, res, viewer, credentialVersion) {
      let request = await requests.get(accountId, requestId), started = false;
      if (request.status !== 'running' || (!travelDemo && isTravelRequest(request))) {
        requireWebRetry(request, travelDemo);
        const settings = await modelSettings(store);
        if (res.destroyed || req.aborted) return;
        const check = admissionCheck(req, res, viewer, accountId, credentialVersion);
        await check();
        const reply = interviewReplySettings(settings, viewer, accountId);
        const result = await withAdmission(accountId, req, { ...reply, intentAuth: { viewer, credentialVersion } },
          guard => requests.start(accountId, requestId, request.attempt, guard, check));
        ({ request, started } = result);
      }
      return respond(accountId, request, req, res, viewer, !started);
    },
    async stop(accountId, requestId) {
      let current = await requests.get(accountId, requestId);
      const decisionRequest = current.actionAvailable && await effects?.cancelAction(accountId, current.id);
      if (decisionRequest && decisionRequest !== current.id) current = await requests.get(accountId, decisionRequest);
      const job = jobs.get(jobKey(accountId, current.id)) ?? [...jobs.values()].find(active =>
        active.accountId === accountId && active.continuation?.request.id === current.id);
      if (current.status === 'running' && job) {
        job.controller.abort();
        await job.promise;
      } else if (current.status === 'running' && current.taskLinked) await requests.stopLinkedTask(accountId, current.id);
      return status(accountId, requestId);
    },
  };
}

function legacyChat(store, channel, lifecycle) {
  const sessions = lifecycle?.sessions ?? new Map();
  const budget = lifecycle ?? admissionGuard(new Map(), new Set());
  return async (req, res, id, { question, mode, revises, threadId, requestId } = {}, viewer, credentialVersion) => {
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
    viewer?.assertLive();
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
    const { emit, turn } = streamTurn(res, signal, messageId, streaming, previous, viewer, wantsProgress(req));
    const cleanup = Promise.withResolvers();
    const release = () => {
      session.pending = undefined;
      budget.holdThread(id, thread, false);
      cleanup.resolve();
    };
    const close = () => controller.abort();
    budget.guard(id, thread, req);
    sessions.set(window, session);
    res.once('close', close);
    session.pending = { signal, finished: cleanup.promise };
    budget.holdThread(id, thread, true);
    session.expires = now + 1800000;
    let unobserve;
    try {
      unobserve = viewer?.observe(reason => {
        const failure = viewer.temporary || reason === 'account_revoked' ? viewer.failure() : undefined;
        controller.abort(failure);
        if (res.headersSent && !res.destroyed && !res.writableEnded) {
          if (failure) res.write(JSON.stringify({ type: 'error', message: failure.message, code: failure.details?.code }) + '\n');
          res.end();
        }
      });
      if (unobserve) signal.addEventListener('abort', unobserve, { once: true });
      const result = await traced('web', 'web', traceScope(window), () => serve().finally(release),
        { webAccountId: viewer?.temporary ? id : undefined });
      if (res.headersSent && !res.destroyed && !res.writableEnded) res.end();
      return result;
    } finally {
      res.off('close', close);
      if (unobserve) signal.removeEventListener('abort', unobserve);
      unobserve?.();
    }

    async function serve() {
      return serveAnswer(res, signal, turn, emit, viewer, async () => {
        signal.throwIfAborted();
        const settings = interviewReplySettings(await store.model(), viewer, id);
        signal.throwIfAborted();
        if (settings.mode === 'fixed') throw problem(503, '网页问答需要管理员先启用大模型。');
        if (threadId !== undefined) await channel?.threads?.resolve(id, threadId);
        signal.throwIfAborted();
        if (viewer?.temporary) await assertTemporaryAccount(store.pool, id, credentialVersion);
        if (channel?.reserve && !await channel.reserve(id, thread, messageId)) throw problem(409, '此消息已提交。');
        signal.throwIfAborted();
        session.latest = turn ? turn.memory : undefined;
        const reply = { ...settings, mode: mode ?? settings.mode, citationOrigin: req.headers.origin };
        return () => legacyAnswer(store, channel, id, thread, reply, question.trim(),
          { session, previous, messageId, turn, signal, viewer }, credentialVersion);
      });
    }
  };
}

export function webChat(store, channel, travelDemo) {
  const lifecycle = channel?.threads?.requests
    && ((store && lifecycleStates.get(channel)) || createLifecycle(store, channel, travelDemo));
  if (store && lifecycle && !lifecycleStates.has(channel)) lifecycleStates.set(channel, lifecycle);
  const legacy = legacyChat(store, channel, lifecycle);
  const handler = async (req, res, id, data = {}, viewer, credentialVersion) => {
    if (viewer?.temporary && data.mode === travelDraftMode) throw problem(403, '当前账号无权办理差旅。');
    if (!travelDemo && data.mode === travelDraftMode) throw travelDemoUnavailable();
    if (req.method === 'GET') {
      await lifecycle?.recoverRead(id);
      return { reminders: await channel.reminders(id) };
    }
    await lifecycle?.recover();
    if (data.lifecycle !== 'durable') return legacy(req, res, id, data, viewer, credentialVersion);
    if (!lifecycle) throw problem(503, '网页任务暂不可用。');
    if (!isUuid(data.requestId)) throw problem(422, '持久任务需要请求编号。');
    if (data.revises !== undefined) throw problem(409, '持久任务暂不支持修改已提交的问题。');
    if (typeof data.question !== 'string' || !data.question.trim() || data.question.length > 500
      || (data.mode !== undefined && !['model', 'knowledge', travelDraftMode].includes(data.mode))) {
      throw problem(422, '请输入 1–500 字的消息，并使用支持的问答模式。');
    }
    if (data.mode === travelDraftMode) {
      const { requireTravelBinding, requireTravelRequest } = await import('./web-travel.mjs');
      await requireTravelBinding(store, id);
      requireTravelRequest(data.question);
    }
    const threadId = data.threadId === undefined ? undefined : await channel.threads.resolve(id, data.threadId);
    return lifecycle.admit(id, { requestId: data.requestId, threadId, question: data.question, mode: data.mode }, req, res, viewer, credentialVersion);
  };
  handler.jobs = lifecycle;
  return handler;
}
