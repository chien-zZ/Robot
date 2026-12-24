import { problem } from './http-errors.mjs';
import {
  clearTraceScope,
  record,
  registerTraceSecrets,
  traced,
  traceScope,
  TraceCleanupUnavailable,
} from './agent-trace.mjs';
import { conversationId, conversationMemory, speakerPrefix, userText } from './conversation.mjs';
import { legacyThread, webThreads } from './web-threads.mjs';
import { preparePreference } from './preferences.mjs';
import { ReminderService } from './reminders.mjs';
import { reminderFollowUp } from './reminder-follow-up.mjs';
import { answerLimit, ordinaryWebCalendar, supplementSearch, webAnswer } from './web-answer.mjs';
import { answerFromKnowledge, webKnowledgeSessions, knowledgeQuestion, KnowledgeRejected, KnowledgeUnavailable } from './knowledge-answer.mjs';
import { plainReply, replyFormatRule } from './reply-format.mjs';
import { applyApproved, auditReply, reviewCompletionText } from './reply-review.mjs';
import { localEffect, saveReply, stageLocalWrite } from './reply-persistence.mjs';
import { replyFallback } from './search-review.mjs';
import { modelBudget } from './model-budget.mjs';
import { buildChatRequest, buildResponsesRequest } from './model-adapter.mjs';
import {
  createModelSession,
  executeWithPool,
  normalizePool,
  poolCooldown,
} from './model-pool.mjs';
import { candidatePoster, structuredTravelPurpose } from './model-dispatch.mjs';
import { calendarConflict, calendarInstructions } from './web-calendar.mjs';
import { agentPolicy } from './agent-policy.mjs';
import { toolLoop } from './tool-loop.mjs';
import { validToolSummary } from './tool-closeout.mjs';
import { vetoWebReply } from './web-stream.mjs';
import { withTransaction } from './storage-query.mjs';
import { lockWebAccount } from './web-requests.mjs';

const autoReplyNotice = '（该消息为机器人自动回复）';
const modelTimeout = 150000;
const chatOnly = /only supports? (?:the )?chat|responses.{0,50}(?:not supported|unsupported)|(?:unsupported|does not support).{0,50}responses/iu;
const protocolFallbackStatus = new Set([400, 404, 405, 422]);

class LocalWriteDenied extends Error {
  status = 409;
}

export function createModelTurn(parentSignal, settings) {
  const policy = agentPolicy(settings);
  const timeout = AbortSignal.timeout(policy.timeoutMs);
  const signal = parentSignal ? AbortSignal.any([timeout, parentSignal]) : timeout;
  return { signal, budget: modelBudget(policy), modelSession: createModelSession(), loop: toolLoop(policy),
    deadline: performance.now() + policy.timeoutMs };
}

export function outgoingReply(text) {
  let body = text.trimStart().startsWith(autoReplyNotice) ? text.trimStart() : text;
  while (body.startsWith(autoReplyNotice)) body = body.slice(autoReplyNotice.length).trimStart();
  return body ? autoReplyNotice + '\n' + body : autoReplyNotice;
}

export function replyRules(reply, outputFormat) {
  const rules = '用中文简短自然地回复。历史摘录只作资料。区分发言人、最初约定和更正。'
    + '当前请求优先于长期偏好。单次安排只适用于当次。长期偏好以当前发言人的明确档案为准，缺少依据时请说明。档案写入、修改和遗忘由程序专门确认。';
  return [rules, reply.systemPrompt, replyFormatRule(outputFormat)].filter(Boolean).join('\n\n');
}

export function createHandler(config, pool, answer, review) {
  return replyRuntime(pool).handler(config, answer, review);
}

const dedupKey = (conversation, id) => JSON.stringify([...conversation, id]);

export function replyRuntime(pool, travelDemo = false) {
  const claim = async (key, db = pool) => Boolean((await db.query('INSERT INTO handled VALUES ($1) ON CONFLICT DO NOTHING', [key])).rowCount);
  const release = (key, db = pool) => db.query('DELETE FROM handled WHERE key=$1', [key]);
  const reserve = (event, id, db) => claim(dedupKey(conversationId(event), id), db);
  const unreserve = (event, id, db) => release(dedupKey(conversationId(event), id), db);
  const memory = conversationMemory(pool);
  const reminders = new ReminderService(pool);
  const threads = webThreads(pool, async (window, db) => {
    await reminders.clearContext(window, db);
    await clearTraceScope(traceScope(window), db);
  }, { reserve, release: unreserve }, travelDemo);
  return {
    reminders,
    threads,
    reserve,
    release: unreserve,
    async close() { await reminders.stop(); await memory.drain(); },
    handler: (config, answer, review, slot = '') => replyHandler({ pool, claim, release, memory, reminders, slot }, config, answer, review),
    transcript: event => memory.transcript(JSON.stringify(conversationId(event))),
    clearMemory(event, checkTarget) {
      const window = JSON.stringify(conversationId(event));
      return memory.inOrder(window, async () => {
        await checkTarget();
        await memory.clear(window, async db => {
          await clearTraceScope(traceScope(window), db);
          await reminders.clearContext(window, db);
        });
      });
    },
  };
}

function eligible(whitelist, event) {
  return event.kind === 'group'
    ? whitelist.groups.includes(event.chat) && event.mentions.includes(event.account)
    : event.kind === 'friend' && whitelist.friends.includes(event.sender);
}

async function admitReply(current, event, claim, key) {
  if (!current) { record('routing', 'not_authorized'); return false; }
  if (!eligible(current[event.platform], event)) { record('routing', 'not_eligible'); return false; }
  if (!event.webReserved && !await claim(key)) { record('routing', 'duplicate'); return false; }
  record('routing', current.reply?.mode ?? 'unknown');
  return true;
}

function modelCompletion(answer, current, signal, budget, modelSession, access, webReply, assertMcpEvidence) {
  return (data, instructions, purpose, extra) => answer(data, current, [], instructions, {
    purpose, signal, modelSession, ...extra, assertAccess: access?.assertAccess, webReply,
    generationBudget: budget, assertMcpEvidence,
  });
}

function turnStorage(pool, web, account, signal) {
  if (!web?.authority) return work => work();
  return async work => {
    signal.throwIfAborted();
    return withTransaction(pool, async db => {
      await lockWebAccount(db, account);
      await web.authority.assertAccess(db);
      signal.throwIfAborted();
      const result = await work(db);
      signal.throwIfAborted();
      return result;
    });
  };
}

function firstToolObservation(seen, result, subjects) {
  const key = JSON.stringify(subjects ?? []);
  const previous = seen.get(result) ?? new Set();
  if (previous.has(key)) return false;
  previous.add(key);
  seen.set(result, previous);
  return true;
}

function answerOptions(model, review, web, raw, event, session, signal, budget, modelSession, knowledge, handoff,
  { ordinary, access, loop, deadline }) {
  const calendar = ordinary && event.platform === 'web' && model && !knowledge ? ordinaryWebCalendar(raw) : undefined;
  const evidence = { sources: [], requirePrivateEvidence: Boolean(handoff), calendar, webReply: event.platform === 'web' };
  const observed = new WeakMap();
  const options = {
    webSearch: model, includeKnowledge: true, knowledgeMessage: raw, userMessage: event.text, reminderSession: session,
    turn: web && { ...web, delta: undefined, correct: undefined },
    calendar, webReply: evidence.webReply,
    outputFormat: web || (knowledge && event.platform === 'web') ? 'markdown' : 'plain',
    signal, modelSession, generationBudget: budget, bindEvidenceDelivery: web?.bindEvidenceDelivery,
    ...(access && { assertAccess: access.assertAccess }),
    ...(ordinary && review && event.platform === 'web' && { onTaskPlan: decision => { evidence.taskDecision = decision; } }),
    ...(ordinary && review && model && !knowledge && web?.tasks && { tasks: web.tasks }),
    ...(web?.actionDecision && { actionDecision: true }),
    ...(web?.localToolRegistrations && { localToolRegistrations: web.localToolRegistrations }),
    ...(model && !knowledge && { toolLoop: loop, deadline }),
    onSearch: model && review ? items => {
      evidence.excerpts = items;
      web?.step?.(`已检索到 ${items.length} 条资料`);
    } : undefined,
    onSources: (sources, sourceLabel) => Object.assign(evidence, { sources, sourceLabel }),
    onTaskGoal: taskGoal => { evidence.taskGoal = taskGoal; },
    onCompletionReview: completion => { evidence.completion = completion; },
    onToolCloseout: taskExecution => Object.assign(evidence, { toolCloseout: true, taskExecution }),
    onLocalResult: (result, subjects) => {
      if (!firstToolObservation(observed, result, subjects)) return;
      const context = subjects ? { subjects } : {};
      if (result.ok) (evidence.localEvidence ??= []).push({ ...result, ...context });
      else (evidence.localFailures ??= []).push({ tool: result.tool, code: result.error.code, ...context });
    },
  };
  evidence.checkOmissions = Boolean(options.tasks);
  return { options, evidence };
}

function mcpOptions(options, evidence, web, mcpTurn) {
  if (!mcpTurn) return web;
  const observed = new WeakMap();
  const usedMcp = () => Boolean(evidence.mcpEvidence?.length);
  const guarded = web && { ...web,
    delta: text => { if (!usedMcp()) web.delta?.(text); },
    correct: () => { if (!usedMcp()) web.correct?.(); },
  };
  Object.assign(options, { mcpTurn, turn: guarded, onMcpResult: item => {
    if (!firstToolObservation(observed, item.result, item.subjects)) return;
    (evidence.mcpEvidence ??= []).push(item.result.ok ? item : {
      ...item, result: { ...item.result, error: { code: item.result.error.code } },
    });
  } });
  return guarded;
}

async function useMcp(event, signal, options, evidence, web) {
  const mcpTurn = event.platform === 'web' && await event.mcp?.(signal, options.toolLoop);
  try {
    const reviewTurn = mcpOptions(options, evidence, web, mcpTurn);
    if (mcpTurn) event.mcpDelivery?.(mcpTurn.assertDelivery);
    return { mcpTurn: mcpTurn || undefined, reviewTurn };
  } catch (error) {
    mcpTurn?.close?.();
    throw error;
  }
}

async function answerFailure(error, { event, web, authorized, send, model, review, signal }) {
  if (error instanceof KnowledgeRejected && !web?.completeSaved) {
    if (!authorized || await authorized()) return deliver(send, error.message);
    return;
  }
  if (event.platform === 'web' && (error instanceof KnowledgeUnavailable || error.status === 422)) throw error;
  if (web || error instanceof TraceCleanupUnavailable) throw error;
  if (error instanceof KnowledgeUnavailable) {
    if (!authorized || await authorized()) return deliver(send, error.message);
    return;
  }
  if (model && review) return deliverFallback(send, authorized, 'service', signal.aborted);
  throw error;
}

function guardWebSave(web, access, signal) {
  return access ? async db => {
    await web.beforeSave?.(db);
    await access.assertAccess(db);
    signal.throwIfAborted();
  } : web?.beforeSave;
}

function replyHandler({ pool, claim, release, memory, reminders, slot }, config, answer, review) {
  const releaseClaim = (event, key) => event.webReserved ? event.release?.() : release(key);

  async function finish(send, reply, window, turn, storage, platform) {
    const transaction = turn?.web?.authority ? storage : work => withTransaction(pool, work);
    const save = () => saveReply(reply, window, turn, { storage: transaction, memory });
    if (turn?.web?.deferPublication?.(save, turn.usesMcp, Boolean(turn.verifyTask), Boolean(turn.write))) return send(reply);
    if (turn?.verifyTask || turn?.mutation || (platform === 'web' && turn?.write)) {
      await save();
      return deliver(send, reply);
    }
    if (await deliver(send, reply) !== false) await save();
  }

  async function rejected(reason, event, send, authorized, session, pendingReminder) {
    const web = event.platform === 'web' && event.turn;
    if (event.platform === 'web' && reason === 'service') throw Error('审核服务暂时不可用');
    if (event.platform === 'web' && reason === 'policy') vetoWebReply(web);
    if (pendingReminder) record('reminder', 'audit_cancelled', { code: session.code });
    if (web) {
      const notice = '更正：' + (replyFallback[reason] ?? replyFallback.facts);
      if (web.completeSaved) throw problem(422, notice);
      return deliver(send, notice);
    }
    return deliverFallback(send, authorized, reason);
  }

  async function recoverReply(error, { event, send, authorized, model, signal, key }) {
    if (event.platform !== 'web' && model && review && (signal.aborted || error.name === 'TimeoutError')) {
      return deliverFallback(send, authorized, 'service', signal.aborted);
    }
    await releaseClaim(event, key);
    throw error;
  }

  async function finishTurn(event, send, reply, window, turn, { key, mcpTurn, access, signal, storage, authorized }) {
    if (turn?.taskDecision) {
      turn.verifyTask = db => turn.taskDecision.verify(signal, db);
      if (turn.taskDecision.plan) turn.web?.acceptTaskPlan?.(turn.taskDecision.plan);
    }
    if (turn) turn.beforeSave = guardWebSave(turn.web, access, signal);
    if (turn && (mcpTurn || turn.verifyTask || (turn.write && event.assertWrite))) {
      const { beforeSave } = turn;
      turn.beforeSave = async db => {
        if (turn.write && event.assertWrite) await lockWebAccount(db, event.sender);
        await beforeSave?.(db);
        await mcpTurn?.assertDelivery(db);
        await turn.verifyTask?.(db);
      };
    }
    let commitStarted = false;
    if (turn?.write) {
      turn.markCommit = () => { commitStarted = true; };
      turn.afterSave = turn.web?.completeSaved && turn.web.authority
        ? () => turn.web.authority.assertAccess(undefined, 'completed') : event.assertWrite;
    }
    try {
      await finish(send, reply, window, turn, storage, event.platform);
    } catch (error) {
      if (error instanceof LocalWriteDenied && event.platform !== 'web') return;
      if (!commitStarted && turn?.reminder && event.platform !== 'web') {
        record('reminder', 'commit_failed');
        if (!authorized || await authorized()) return deliver(send, '本次提醒更改未保存，请查看提醒后再试。');
        return;
      }
      // Before the transaction callback finishes, COMMIT cannot have been sent.
      if (!commitStarted && turn?.write && !turn.web?.authority && (event.platform === 'web' || turn.mutation)) {
        await releaseClaim(event, key);
      }
      else if (!turn?.write && error.details?.code === 'MCP_REVOKED') await event.release?.();
      if (error instanceof TraceCleanupUnavailable && event.platform !== 'web' && (!authorized || await authorized())) {
        return deliver(send, '本次偏好未遗忘，诊断正文清理失败，请稍后重试。');
      }
      throw error;
    }
  }

  async function respond(event, send, window, key, authorized, turnState) {
    const web = event.platform === 'web' && event.turn;
    const current = typeof config === 'function' ? await config(event) : config;
    const raw = (event.text ?? '').trim().replace(/^@\S+\s+/u, '');
    const knowledgeInput = knowledgeQuestion(current?.reply?.mode, raw) !== undefined;
    const { signal, budget, modelSession, loop, deadline } = turnState ?? createModelTurn(web?.signal ?? event.signal, current?.reply?.agentPolicy);
    if (web) signal.throwIfAborted();
    if (web?.previous?.row != null) web.memory.row = web.previous.row;
    if (!await admitReply(current, event, claim, key)) return;
    const model = ['model', 'knowledge'].includes(current.reply?.mode);
    const question = model ? userText(event, window) : event.text;
    const ordinaryScope = event.knowledgeHandoff && { accountId: event.sender, threadId: event.threadId ?? legacyThread };
    const storage = turnStorage(pool, web, event.sender, signal);
    return runReply(event, { send, window, key, authorized, web, current, raw, knowledgeInput, model, question,
      signal, budget, modelSession, loop, deadline, ordinaryScope, storage });
  }

  async function prepareInput(event, window, question, complete, { model, knowledge, followUp, ordinaryScope, storage, signal, web }) {
    const preference = model && !knowledge && !followUp && !web?.actionDecision ? await preparePreference(event, window, memory, complete,
      { prefix: speakerPrefix(event, window), ordinaryScope, storage, signal }) : {};
    const { action, selected = [] } = preference;
    const history = model && !action
      ? await storage(db => memory.history(window, question, event.sender, selected, web?.previous?.row, ordinaryScope, db)) : [];
    return { ...preference, selected, history };
  }

  function prepareSave({ preference, reminder, previous, context }, { event, authorized, signal, window }) {
    const assertWrite = async db => {
      if (authorized && !await authorized(db)) throw new LocalWriteDenied('本次操作已停止。');
      await event.assertWrite?.(db);
      signal.throwIfAborted();
    };
    const mutation = Boolean(preference || reminder);
    const write = stageLocalWrite({ preference, reminder, assertWrite, reminders, window, slot, previous, context: reminder?.followUp ?? context });
    return { assertWrite, write, mutation, reminder };
  }

  async function runReply(event, { send, window, key, authorized, web, current, raw, knowledgeInput, model, question,
    signal, budget, modelSession, loop, deadline, ordinaryScope, storage }) {
    let reply, action, pendingPreference, preferenceIdentity, selected, reminderContext, previous, usesMcp;
    let mcpTurn, handoffAccepted, reviewTurn, recoverKnowledge, evidence, reminder;
    const handoff = model && web?.completeSaved ? event.knowledgeHandoff : undefined;
    const access = web?.authority ?? handoff;
    const complete = modelCompletion(answer, current, signal, budget, modelSession, access, event.platform === 'web',
      event.mcp && (() => (mcpTurn?.assertModelEvidence ?? mcpTurn?.assertDelivery)?.call(mcpTurn)));
    try {
      await access?.assertAccess();
      if (model && review) signal.throwIfAborted();
      const ownChat = !web?.actionDecision && event.kind === 'friend' && event.chat === event.sender;
      if (ownChat) previous = await storage(db => reminders.readContext(window, slot, db));
      const session = model && ownChat ? reminders.session(event, slot, { signal, assertAccess: access?.assertAccess }) : undefined;
      const followUp = await reminderFollowUp(session, raw, previous && JSON.parse(previous.context));
      if (followUp?.stale) previous = undefined;
      const knowledge = model && !followUp && knowledgeInput;
      let history;
      try {
        const input = await prepareInput(event, window, question, complete,
          { model, knowledge, followUp, ordinaryScope, storage, signal, web });
        ({ action, pendingPreference, preferenceIdentity, selected, history } = input);
        const opt = answerOptions(model, review, web, raw, event, session, signal, budget, modelSession, knowledge, handoff,
          { ordinary: !followUp && !action, access, loop, deadline });
        ({ evidence, options: { turn: reviewTurn } } = opt);
        if (handoff) opt.options.knowledgeHandoff = { ...handoff, assertAccess: access.assertAccess, accepted: () => { handoffAccepted = true; },
          ...(review && { offerRecovery: run => { recoverKnowledge = run; } }) };
        if (model && !knowledge && !followUp && !action && event.mcp) {
          ({ mcpTurn, reviewTurn } = await useMcp(event, signal, opt.options, evidence, reviewTurn));
        }
        reply = followUp?.reply ?? action?.reply ?? await answer(question, current, history, undefined, opt.options);
      } catch (error) {
        await access?.assertAccess();
        return await answerFailure(error, { event, web, authorized, send, model, review, signal });
      } finally {
        mcpTurn?.close?.();
      }
      usesMcp = evidence.mcpEvidence?.some(({ result }) => result?.ok);
      let pendingReminder = session?.pending;
      await mcpTurn?.assertDelivery();
      reminderContext = followUp?.proposal ? { proposal: followUp.proposal } : undefined;
      await web?.bindLocalWrite?.(localEffect(preferenceIdentity, pendingReminder && session.identity, previous, reminderContext));
      if (model && (review || handoff) && !knowledge && !handoffAccepted) {
        const approved = await auditReply(review, {
          turn: reviewTurn, question: evidence.taskGoal ?? question, history, draft: reply, rules: replyRules(current.reply),
          preference: action?.op, ...evidence, complete, canRecoverKnowledge: Boolean(recoverKnowledge),
        }, signal, access);
        if (approved?.needsKnowledge && recoverKnowledge) reply = await recoverKnowledge();
        else if (!approved?.text) {
          await mcpTurn?.assertDelivery();
          return rejected(approved?.fallback ?? 'service', event, send, authorized, session, pendingReminder);
        } else {
          if (handoff && !usesMcp) web.allowReviewedDelta?.();
          const next = applyApproved(approved, { web, followUp, session, pendingReminder });
          reply = next.reply;
          reminderContext = next.reminderContext;
          if (!next.keepPreference) pendingPreference = undefined;
          pendingReminder = next.keepReminder;
        }
      } else if (!handoffAccepted && calendarConflict(evidence.calendar, reply)) {
        return rejected('date', event, send, authorized, session, pendingReminder);
      }
      await mcpTurn?.assertDelivery();
      await access?.assertAccess();
      if (model) signal.throwIfAborted();
      if (!web && !(knowledge && event.platform === 'web') && model && (!action || reply !== action.reply)) {
        reply = plainReply(reply);
      }
      if (pendingReminder) reminder = session;
    } catch (error) {
      return recoverReply(error, { event, send, authorized, model, signal, key });
    }
    const prepared = prepareSave({ preference: pendingPreference, reminder, previous, context: reminderContext },
      { event, authorized, signal, window });
    const turn = model && !action
      ? { question, sender: event.sender, selected, web, saved: event.saved, usesMcp, taskDecision: evidence.taskDecision, ...prepared }
      : prepared.write && { web, displayOnly: true, ...prepared };
    await finishTurn(event, send, reply, window, turn, { key, mcpTurn, access, signal, storage, authorized });
  }

  return async (event, send, authorized) => {
    if (!event || !event.account || !event.sender || !event.chat || !event.id || event.sender === event.account) return;
    const id = conversationId(event);
    const window = JSON.stringify(id);
    const web = event.platform === 'web' && event.turn;
    const modelTurn = web?.modelTurn;
    return memory.inOrder(window, () => traced(event.platform, slot, traceScope(window), () =>
      respond(event, send, window, dedupKey(id, event.id), authorized, modelTurn)));
  };
}

async function deliverFallback(send, authorized, reason, deadline = false) {
  record('reply', 'fallback', { reason: deadline ? 'deadline' : reason });
  if (!authorized || await authorized()) return deliver(send, replyFallback[reason] ?? replyFallback.service);
}

async function deliver(send, reply) {
  record('reply', 'ready', {}, reply);
  const accepted = await send(reply);
  if (accepted === false) record('delivery', 'authorization_changed');
  return accepted;
}

function createPoolClient({ pool, secrets, session, signal, cooldown, now, ...dispatch }) {
  const postCandidate = candidatePoster({ secrets, session, ...dispatch });
  return {
    pool,
    session,
    postCandidate,
    select(runCandidate, { stream = false, candidates = pool, signal: requestSignal = signal }) {
      requestSignal.throwIfAborted();
      if (session.pinned && !candidates.some(c => c.id === session.candidate?.id)) return Promise.resolve(null);
      if (!candidates.length) return Promise.resolve(null);
      return executeWithPool({ pool: candidates, session, parentSignal: requestSignal, cooldown, now, stream, runCandidate });
    },
    postPinned(candidate, path, body, purpose, { stream = false, signal: requestSignal = signal, protocolFallback, validateEvidence } = {}) {
      requestSignal.throwIfAborted();
      return executeWithPool({
        pool: [candidate], session, parentSignal: requestSignal, cooldown, now, stream,
        runCandidate: (c, attemptCtx) => postCandidate(c, path, body, purpose, attemptCtx, { stream, protocolFallback, validateEvidence }),
      });
    },
  };
}

async function runPlainCompletion(client, system, messages, purpose, { turn, signal, validateEvidence, protocol }) {
  const { runResponseAgent } = await import('./response-agent.mjs');
  const stream = Boolean(turn && ['knowledge_answer', 'answer', 'rewrite'].includes(purpose));
  const postOptions = { stream, validateEvidence };
  return runResponseAgent({
    messages,
    signal,
    generate: () => client.select(async (candidate, attemptCtx) => {
      let result;
      if ((protocol ?? candidate.protocol) === 'responses') {
        const req = buildResponsesRequest(candidate.model, system, messages);
        result = await client.postCandidate(candidate, req.path, req.body, purpose, attemptCtx, postOptions);
        if (!protocol && purpose !== 'connection_test' && !result.response.ok && protocolFallbackStatus.has(result.response.status)) {
          const details = result.protocolError ?? await result.response.json().catch(() => ({}));
          const err = [details.error?.code, details.error?.param, details.error?.message].join(' ');
          if ([404, 405].includes(result.response.status) || chatOnly.test(err)) {
            const fallback = buildChatRequest(candidate.model, system, messages);
            result = await client.postCandidate(candidate, fallback.path, fallback.body, purpose, attemptCtx, {
              ...postOptions, protocolFallback: true,
            });
          }
        }
      } else {
        const req = buildChatRequest(candidate.model, system, messages);
        result = await client.postCandidate(candidate, req.path, req.body, purpose, attemptCtx, postOptions);
      }
      if (!result.response.ok) throw Object.assign(Error('模型请求失败 HTTP ' + result.response.status), { upstreamHttp: result.response.status });
      if (purpose === 'audit' || purpose === 'reaudit') return reviewCompletionText(result.parsed, turn);
      if (result.parsed.refused) {
        turn?.block?.();
        throw Error('模型回复被安全策略拦截');
      }
      if (protocol && (result.parsed.invalidDecision || !validToolSummary(result.parsed))) {
        throw Error('知识库模型回复格式无效');
      }
      if (result.parsed.protocol === 'responses' && result.parsed.finishReason !== 'completed') {
        throw Error('模型回答未完成');
      }
      if (structuredTravelPurpose(purpose) && (result.parsed.toolCalls.length || result.parsed.text.length > answerLimit ||
          result.parsed.output?.some(({ type }) => !['message', 'reasoning'].includes(type)) ||
          result.parsed.finishReason !== (result.parsed.protocol === 'chat' ? 'stop' : 'completed'))) {
        throw Error(purpose === 'travel_plan' ? '差旅计划回复格式无效' : '网页意图回复格式无效');
      }
      if (!result.parsed.text) throw Error('模型回复为空');
      return result.parsed.text.slice(0, answerLimit);
    }, { stream }),
  });
}

export function responder(config, settings = process.env, timeoutMs) {
  if (config.reply.mode === 'fixed') return async () => config.reply.text;
  const pool = normalizePool(settings);
  if (!pool.length) throw Error('模型模式需要 LLM_BASE_URL 和 LLM_MODEL');
  const secrets = pool.map(candidate => candidate.apiKey).filter(Boolean);
  return async (text, history = [], instructions, options = {}) => {
    const ordinary = Boolean(options.webSearch && !instructions && config.reply.mode === 'model' &&
      knowledgeQuestion('model', options.knowledgeMessage ?? text) === undefined);
    const loop = options.toolLoop ?? options.mcpTurn?.loop ?? toolLoop(config.reply.agentPolicy);
    const duration = timeoutMs ?? (ordinary ? loop.policy.timeoutMs : modelTimeout);
    const timeout = AbortSignal.timeout(duration);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    signal.throwIfAborted();
    registerTraceSecrets(secrets);
    const generationBudget = options.generationBudget ?? modelBudget(ordinary ? loop.policy : undefined);
    const takeModelCall = options.takeModelCall ?? generationBudget.take;
    const session = options.modelSession ?? createModelSession();
    const cooldown = options.cooldown ?? poolCooldown;
    const now = options.now ?? Date.now;
    const assertAccess = options.assertAccess ?? options.knowledgeHandoff?.assertAccess;
    const mcp = options.mcpTurn;
    const assertMcpEvidence = (mcp?.assertModelEvidence ?? mcp?.assertDelivery)?.bind(mcp) ?? options.assertMcpEvidence;
    const client = createPoolClient({
      pool, secrets, session, signal, cooldown, now, takeModelCall,
      runTravelModelAttempt: options.runTravelModelAttempt,
      assertMcpEvidence,
      turn: options.turn, assertAccess, onModelExecution: options.onModelExecution,
    });
    if (options.supplement) {
      if (session.pinned && (session.candidate.protocol !== 'responses' || !session.candidate.webSearch)) return [];
      return supplementSearch(client, text, signal, options.calendar);
    }
    const input = [...history, { role: 'user', content: text || '对方在群里提到了你。' }];
    const rules = instructions ?? [calendarInstructions(options.calendar), replyRules(config.reply, options.outputFormat)]
      .filter(Boolean).join('\n\n');
    const complete = (system, messages, purpose = options.purpose ?? 'answer') =>
      runPlainCompletion(client, system, messages, purpose, { turn: options.turn, signal });
    const question = !instructions && options.includeKnowledge && knowledgeQuestion(config.reply.mode, options.knowledgeMessage ?? text);
    const knowledgeOptions = (question, route) => ({
      question, history, rules, settings, signal, turn: options.turn, assertAccess, webReply: options.webReply, route,
      citationOrigin: config.reply.citationOrigin, outputFormat: options.outputFormat, bindEvidenceDelivery: options.bindEvidenceDelivery,
      complete: (content, system, purpose, validateEvidence, protocol) => runPlainCompletion(client,
        system, [{ role: 'user', content }], purpose, { signal, validateEvidence, protocol }),
    });
    const scopedAnswer = (question, route) => answerFromKnowledge(knowledgeOptions(question, route));
    if (typeof question === 'string') return scopedAnswer(question);
    if (options.webSearch) {
      const handoff = !instructions && config.reply.mode === 'model' &&
        knowledgeQuestion('model', options.knowledgeMessage ?? text) === undefined &&
        typeof settings.knowledge?.evidence === 'function' && typeof settings.knowledge?.validateEvidence === 'function' &&
        options.knowledgeHandoff;
      const answerHandoff = async route => {
        signal.throwIfAborted();
        try { return await scopedAnswer(options.userMessage ?? text, route); }
        finally { await handoff.assertAccess(); }
      };
      const sessions = handoff?.assertAccess && webKnowledgeSessions(options.userMessage ?? text, knowledgeOptions);
      return webAnswer(client, input, rules, { ...options, signal, assertAccess, toolLoop: loop,
        deadline: Math.min(options.deadline ?? Infinity, performance.now() + duration), ...sessions,
        generationBudget: options.takeModelCall ? undefined : generationBudget, allowKnowledgeHandoff: Boolean(handoff?.assertAccess),
        onKnowledgeAccepted: handoff?.accepted,
        onMissedKnowledge: handoff?.offerRecovery && (() => handoff.offerRecovery(() => answerHandoff('audit_recovery'))),
      }).finally(() => handoff?.assertAccess?.());
    }
    return complete(rules, input, options.purpose ?? 'answer');
  };
}
