import { problem } from './http-errors.mjs';
import { upstreamStream } from './web-stream.mjs';
import {
  clearTraceScope,
  modelPost,
  record,
  registerTraceSecrets,
  traced,
  traceScope,
  TraceCleanupUnavailable,
} from './agent-trace.mjs';
import { conversationId, conversationMemory, speakerPrefix, userText } from './conversation.mjs';
import { webThreads } from './web-threads.mjs';
import { preferenceIntent } from './preferences.mjs';
import { ReminderService } from './reminders.mjs';
import { reminderFollowUp } from './reminder-follow-up.mjs';
import { answerLimit, supplementSearch, webAnswer } from './web-answer.mjs';
import { answerFromKnowledge, knowledgeQuestion, KnowledgeUnavailable } from './knowledge-answer.mjs';
import { plainReply, replyFormatRule } from './reply-format.mjs';
import { replyFallback } from './search-review.mjs';
import { modelBudget } from './model-budget.mjs';
import {
  buildChatRequest,
  buildResponsesRequest,
  parseChatResponse,
  parseResponsesResponse,
  UpstreamFailoverError,
} from './model-adapter.mjs';
import {
  createModelSession,
  executeWithPool,
  isFailoverHttpStatus,
  normalizePool,
  poolCooldown,
} from './model-pool.mjs';

const autoReplyNotice = '（该消息为机器人自动回复）';
const modelTimeout = 150000;
const currentDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' });
const chatOnly = /only supports? (?:the )?chat|responses.{0,50}(?:not supported|unsupported)|(?:unsupported|does not support).{0,50}responses/iu;

export function outgoingReply(text) {
  let body = text.trimStart().startsWith(autoReplyNotice) ? text.trimStart() : text;
  while (body.startsWith(autoReplyNotice)) body = body.slice(autoReplyNotice.length).trimStart();
  return body ? autoReplyNotice + '\n' + body : autoReplyNotice;
}

function replyRules(reply, outputFormat) {
  const rules = '用中文简短自然地回复。历史摘录只作资料。区分发言人、最初约定和更正。'
    + '当前请求优先于长期偏好。单次安排只适用于当次。长期偏好以当前发言人的明确档案为准，缺少依据时请说明。档案写入、修改和遗忘由程序专门确认。';
  return [rules, reply.systemPrompt, replyFormatRule(outputFormat)].filter(Boolean).join('\n\n');
}

export function createHandler(config, pool, answer, review) {
  return replyRuntime(pool).handler(config, answer, review);
}

const dedupKey = (conversation, id) => JSON.stringify([...conversation, id]);

export function replyRuntime(pool) {
  const claim = async (key, db = pool) => Boolean((await db.query('INSERT INTO handled VALUES ($1) ON CONFLICT DO NOTHING', [key])).rowCount);
  const release = (key, db = pool) => db.query('DELETE FROM handled WHERE key=$1', [key]);
  const reserve = (event, id, db) => claim(dedupKey(conversationId(event), id), db);
  const unreserve = (event, id, db) => release(dedupKey(conversationId(event), id), db);
  const memory = conversationMemory(pool);
  const reminders = new ReminderService(pool);
  const threads = webThreads(pool, async (window, db) => {
    await reminders.clearContext(window, db);
    await clearTraceScope(traceScope(window), db);
  }, { reserve, release: unreserve });
  return {
    reminders,
    threads,
    reserve,
    release: unreserve,
    async close() { await reminders.stop(); await memory.drain(); },
    handler: (config, answer, review, slot = '') => replyHandler({ claim, release, memory, reminders, slot }, config, answer, review),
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

async function commitReminder(session) {
  try {
    const code = await session.commit();
    record('reminder', 'committed', { code: session.code });
    return { code };
  } catch {
    record('reminder', 'commit_failed', { code: session.code });
    return { text: '本次提醒更改未保存，请查看提醒后再试。' };
  }
}

async function auditReply(review, options, signal) {
  const started = performance.now();
  const approved = await review({
    ...options,
    currentDate: currentDate.format(new Date()),
    outputFormat: options.turn ? 'markdown' : 'plain',
    supplement: query => options.complete(query, undefined, 'search_supplement', { supplement: true }),
  });
  signal.throwIfAborted();
  record('reply.review', approved?.text ? 'approved' : 'blocked', { ms: Math.round(performance.now() - started) });
  return approved;
}

async function commitActions(authorized, preference, reminder, signal) {
  if (authorized && !await authorized()) {
    record(reminder ? 'reminder' : 'preference', 'authorization_changed', { code: reminder?.code });
    return { blocked: true };
  }
  signal.throwIfAborted();
  await preference?.();
  return reminder ? commitReminder(reminder) : {};
}

function modelCompletion(answer, current, signal, budget, modelSession) {
  return (data, instructions, purpose, extra) => answer(data, current, [], instructions, {
    purpose, signal, modelSession, ...extra, takeModelCall: purpose === 'preference' ? budget.generation : budget.review,
  });
}

async function preparePreference(event, window, memory, complete, authorized) {
  const prefix = speakerPrefix(event, window);
  const text = (event.text ?? '').trim();
  const input = prefix ? text.replace(/^@\S+\s+/u, '') : text;
  const prefs = await memory.profiles.list(window, event.sender);
  const action = await preferenceIntent(input, prefs, () => memory.ownRecent(window, prefix, event.turn?.previous?.row),
    (data, instructions) => complete(data, instructions, 'preference'));
  if (!action) return { selected: memory.profiles.select(prefs, input) };
  const apply = () => memory.applyPreference(window, event.sender, prefix, event.id, action);
  if (action.op === 'set') return { action, pendingPreference: apply };
  if (action.op === 'forget' || action.op === 'clear') {
    if (authorized && !await authorized()) return { blocked: true };
    await clearTraceScope(traceScope(window));
    await apply();
  }
  return { action };
}

function answerOptions(model, review, web, raw, event, session, signal, budget, modelSession) {
  const evidence = { sources: [] };
  const options = {
    webSearch: model, includeKnowledge: true, knowledgeMessage: raw, userMessage: event.text, reminderSession: session,
    turn: web, outputFormat: web ? 'markdown' : 'plain', signal, modelSession, takeModelCall: budget.generation,
    onSearch: model && review ? items => {
      evidence.excerpts = items;
      web?.step?.(`已检索到 ${items.length} 条资料`);
    } : undefined,
    onSources: (sources, sourceLabel) => Object.assign(evidence, { sources, sourceLabel }),
  };
  return { options, evidence };
}

function applyApproved(approved, { knowledge, web, followUp, session, pendingReminder }) {
  let text = knowledge && approved.rewritten ? '这次回答未通过审核，请换个方式提问。' : approved.text;
  let reminderContext = followUp?.proposal ? { proposal: followUp.proposal } : undefined;
  let keepPreference = true;
  let keepReminder = Boolean(pendingReminder);
  if (approved.rewritten) {
    if (web) text = '更正：' + text;
    reminderContext = undefined;
    if (followUp?.proposal) text = '本次改期确认未通过审核，请重新说明要改的提醒和时间。';
    keepPreference = false;
    if (keepReminder) {
      record('reminder', 'audit_cancelled', { code: session.code });
      text = '本次提醒更改未通过审核。';
    }
    keepReminder = false;
  }
  return { reply: text, reminderContext, keepPreference, keepReminder };
}

function replyHandler({ claim, release, memory, reminders, slot }, config, answer, review) {
  async function finish(send, reply, window, context, turn) {
    // An interrupted send may already have reached the recipient. Keep the claim.
    if (await deliver(send, reply) === false) return;
    if (context) await reminders.saveContext(window, slot, JSON.stringify(context));
    if (turn) {
      const row = await memory.remember(window, turn.question, reply, turn.sender, turn.selected, {
        replaced: turn.web?.previous?.row, beforeSave: turn.web?.beforeSave,
        saved: turn.saved, requestId: turn.web?.completeSaved ? turn.web.memory.id : undefined,
      });
      if (turn.web) turn.web.memory.row = row;
    }
  }

  async function rejected(reason, web, send, authorized, session, pendingReminder, previous, window) {
    if (web && reason === 'service') throw Error('审核服务暂时不可用');
    if (web && reason === 'policy') web.block();
    if (pendingReminder) record('reminder', 'audit_cancelled', { code: session.code });
    if (previous && reason === 'service') await reminders.restoreContext(window, slot, previous.context);
    if (web) {
      const notice = '更正：' + (replyFallback[reason] ?? replyFallback.facts);
      if (web.completeSaved) throw problem(422, notice);
      return deliver(send, notice);
    }
    return deliverFallback(send, authorized, reason);
  }

  async function respond(event, send, window, key, authorized, signal, budget) {
    const web = event.platform === 'web' && event.turn;
    if (web) signal.throwIfAborted();
    if (web?.previous?.row != null) web.memory.row = web.previous.row;
    const current = typeof config === 'function' ? await config(event) : config;
    if (!await admitReply(current, event, claim, key)) return;
    const model = ['model', 'knowledge'].includes(current.reply?.mode);
    const question = model ? userText(event, window) : event.text;
    const modelSession = createModelSession();
    let reply, action, pendingPreference, selected = [], reminderContext, previous;
    const complete = modelCompletion(answer, current, signal, budget, modelSession);
    try {
      if (model && review) signal.throwIfAborted();
      const raw = (event.text ?? '').trim().replace(/^@\S+\s+/u, '');
      const ownChat = event.kind === 'friend' && event.chat === event.sender;
      previous = ownChat ? await reminders.takeContext(window, slot) : undefined;
      const session = model && ownChat ? reminders.session(event, slot) : undefined;
      const followUp = await reminderFollowUp(session, raw, previous && JSON.parse(previous.context));
      const knowledge = model && !followUp && knowledgeQuestion(current.reply.mode, raw) !== undefined;
      let evidence;
      let history = [];
      try {
        if (model && !knowledge && !followUp) {
          const preference = await preparePreference(event, window, memory, complete, authorized);
          if (preference.blocked) return;
          ({ action, pendingPreference, selected = [] } = preference);
        }
        history = model && !action ? await memory.history(window, question, event.sender, selected, web?.previous?.row) : [];
        const opt = answerOptions(model, review, web, raw, event, session, signal, budget, modelSession);
        evidence = opt.evidence;
        reply = followUp?.reply ?? action?.reply ?? await answer(question, current, history, undefined, opt.options);
      } catch (error) {
        if (web || error instanceof TraceCleanupUnavailable) throw error;
        if (error instanceof KnowledgeUnavailable) return deliver(send, error.message);
        if (model && review) return deliverFallback(send, authorized, 'service', signal.aborted);
        throw error;
      }
      let pendingReminder = session?.pending;
      if (followUp?.proposal) reminderContext = { proposal: followUp.proposal };
      if (model && review) {
        const approved = await auditReply(review, {
          turn: web, question, history, draft: reply, rules: replyRules(current.reply),
          preference: action?.op, ...evidence, complete,
        }, signal);
        if (!approved?.text) {
          return rejected(approved?.fallback ?? 'service', web, send, authorized, session, pendingReminder, previous, window);
        }
        const next = applyApproved(approved, { knowledge, web, followUp, session, pendingReminder });
        reply = next.reply;
        reminderContext = next.reminderContext;
        if (!next.keepPreference) pendingPreference = undefined;
        pendingReminder = next.keepReminder;
      }
      if (!web && model && (!action || reply !== action.reply)) reply = plainReply(reply);
      if (pendingPreference || pendingReminder) {
        const committed = await commitActions(authorized, pendingPreference, pendingReminder ? session : undefined, signal);
        if (committed.blocked) return;
        reply = committed.text ?? reply;
        if (committed.code) reminderContext = { code: committed.code };
      }
    } catch (error) {
      if (error instanceof TraceCleanupUnavailable) {
        record('preference', 'cleanup_failed');
        if (web?.completeSaved) throw problem(503, '本次偏好未遗忘，诊断正文清理失败，请稍后重试。');
        if (!authorized || await authorized()) return deliver(send, '本次偏好未遗忘，诊断正文清理失败，请稍后重试。');
        return;
      }
      if (!web && model && review && (signal.aborted || error.name === 'TimeoutError')) {
        return deliverFallback(send, authorized, 'service', signal.aborted);
      }
      if (event.webReserved) await event.release?.();
      else await release(key);
      if (previous) await reminders.restoreContext(window, slot, previous.context);
      throw error;
    }
    const turn = model && !action ? { question, sender: event.sender, selected, web, saved: event.saved } : undefined;
    await finish(send, reply, window, reminderContext, turn);
  }

  return async (event, send, authorized) => {
    if (!event || !event.account || !event.sender || !event.chat || !event.id || event.sender === event.account) return;
    const id = conversationId(event);
    const window = JSON.stringify(id);
    const timeout = AbortSignal.timeout(modelTimeout);
    const signal = event.platform === 'web' && event.turn ? AbortSignal.any([timeout, event.turn.signal]) : timeout;
    return memory.inOrder(window, () => traced(event.platform, slot, traceScope(window), () =>
      respond(event, send, window, dedupKey(id, event.id), authorized, signal, modelBudget())));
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

function createPoolClient({ pool, secrets, session, signal, cooldown, now, takeModelCall, turn }) {
  async function postCandidate(candidate, path, data, purpose, attemptCtx, { stream = false } = {}) {
    attemptCtx.signal.throwIfAborted();
    const wireBody = stream ? { ...data, stream: true } : data;
    const response = await modelPost(path, data, purpose, async () => {
      const res = await fetch(candidate.base + path, {
        method: 'POST', redirect: 'error', signal: attemptCtx.signal,
        headers: {
          'Content-Type': 'application/json',
          ...(candidate.apiKey && { Authorization: 'Bearer ' + candidate.apiKey }),
        },
        body: JSON.stringify(wireBody),
      });
      if (!res.ok) return res;
      if (stream) {
        return upstreamStream(res, path, turn, {
          ttftTimeoutMs: attemptCtx.ttftTimeoutMs,
          idleTimeoutMs: attemptCtx.idleTimeoutMs,
          onConnected: () => { attemptCtx.clearTtft(); attemptCtx.pin(); },
        });
      }
      attemptCtx.clearTtft();
      return res;
    }, secrets, { candidateId: candidate.id, protocol: candidate.protocol });
    if (!response.ok) {
      if (isFailoverHttpStatus(response.status)) {
        response.body?.cancel?.().catch(() => {});
        throw new UpstreamFailoverError('模型请求失败 HTTP ' + response.status, {
          code: 'http_' + response.status,
          status: response.status,
          retryAfter: response.headers?.get('retry-after'),
          hasOutput: false,
        });
      }
      attemptCtx.clearTtft();
      attemptCtx.pin();
      return { response, parsed: null };
    }
    let raw;
    try { raw = await response.json(); }
    catch (error) {
      if (stream || session.pinned || error?.name === 'UpstreamFailoverError' || error?.name === 'TimeoutError' ||
          error?.name === 'AbortError' || error?.status === 422) throw error;
      throw new UpstreamFailoverError('上游响应格式异常', { code: 'invalid_json', hasOutput: false, cause: error });
    }
    const parsed = path === '/responses' ? parseResponsesResponse(raw) : parseChatResponse(raw);
    return { response, parsed };
  }

  return {
    pool,
    session,
    postCandidate,
    select(runCandidate, { purpose, stream = false, candidates = pool }) {
      signal.throwIfAborted();
      if (session.pinned && !candidates.some(c => c.id === session.candidate?.id)) return Promise.resolve(null);
      if (!candidates.length) return Promise.resolve(null);
      takeModelCall(purpose);
      return executeWithPool({ pool: candidates, session, parentSignal: signal, cooldown, now, stream, runCandidate });
    },
    postPinned(candidate, path, body, purpose, { stream = false } = {}) {
      signal.throwIfAborted();
      takeModelCall(purpose);
      return executeWithPool({
        pool: [candidate], session, parentSignal: signal, cooldown, now, stream,
        runCandidate: (c, attemptCtx) => postCandidate(c, path, body, purpose, attemptCtx, { stream }),
      });
    },
  };
}

async function runPlainCompletion(client, system, messages, purpose, { turn, signal }) {
  const { runResponseAgent } = await import('./response-agent.mjs');
  const stream = Boolean(turn && ['knowledge_answer', 'answer', 'rewrite'].includes(purpose));
  return runResponseAgent({
    messages,
    signal,
    generate: () => client.select(async (candidate, attemptCtx) => {
      let result;
      if (candidate.protocol === 'responses') {
        const req = buildResponsesRequest(candidate.model, system, messages);
        result = await client.postCandidate(candidate, req.path, req.body, purpose, attemptCtx, { stream });
        if (purpose !== 'connection_test' && !result.response.ok && [400, 404, 405, 422].includes(result.response.status)) {
          const details = await result.response.json().catch(() => ({}));
          const err = [details.error?.code, details.error?.param, details.error?.message].join(' ');
          if ([404, 405].includes(result.response.status) || chatOnly.test(err)) {
            const fallback = buildChatRequest(candidate.model, system, messages);
            result = await client.postCandidate(candidate, fallback.path, fallback.body, purpose, attemptCtx, { stream });
          }
        }
      } else {
        const req = buildChatRequest(candidate.model, system, messages);
        result = await client.postCandidate(candidate, req.path, req.body, purpose, attemptCtx, { stream });
      }
      if (!result.response.ok) throw Error('模型请求失败 HTTP ' + result.response.status);
      if (result.parsed.refused) {
        turn?.block?.();
        throw Error('模型回复被安全策略拦截');
      }
      if (result.parsed.protocol === 'responses' && result.parsed.finishReason !== 'completed') {
        throw Error('模型回答未完成');
      }
      if (!result.parsed.text) throw Error('模型回复为空');
      return result.parsed.text.slice(0, answerLimit);
    }, { purpose, stream }),
  });
}

export function responder(config, settings = process.env, timeoutMs = modelTimeout) {
  if (config.reply.mode === 'fixed') return async () => config.reply.text;
  const pool = normalizePool(settings);
  if (!pool.length) throw Error('模型模式需要 LLM_BASE_URL 和 LLM_MODEL');
  const secrets = pool.map(candidate => candidate.apiKey).filter(Boolean);
  return async (text, history = [], instructions, options = {}) => {
    const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
    signal.throwIfAborted();
    registerTraceSecrets(secrets);
    const takeModelCall = options.takeModelCall ?? modelBudget().generation;
    const session = options.modelSession ?? createModelSession();
    const cooldown = options.cooldown ?? poolCooldown;
    const now = options.now ?? Date.now;
    const client = createPoolClient({ pool, secrets, session, signal, cooldown, now, takeModelCall, turn: options.turn });
    if (options.supplement) {
      if (session.pinned && (session.candidate.protocol !== 'responses' || !session.candidate.webSearch)) return [];
      return supplementSearch(client, text, signal);
    }
    const input = [...history, { role: 'user', content: text || '对方在群里提到了你。' }];
    const rules = instructions ?? replyRules(config.reply, options.outputFormat);
    const complete = (system, messages, purpose = options.purpose ?? 'answer') =>
      runPlainCompletion(client, system, messages, purpose, { turn: options.turn, signal });
    const question = !instructions && options.includeKnowledge && knowledgeQuestion(config.reply.mode, options.knowledgeMessage ?? text);
    if (typeof question === 'string') {
      return answerFromKnowledge({
        question, history, rules, settings, signal, turn: options.turn,
        complete: (system, content) => complete(system, [{ role: 'user', content }], 'knowledge_answer'),
      });
    }
    if (options.webSearch) {
      return webAnswer(client, input, rules, { ...options, signal });
    }
    return complete(rules, input, options.purpose ?? 'answer');
  };
}
