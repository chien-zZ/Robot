import { upstreamStream } from './web-stream.mjs';
import { clearTraceScope, modelPost, record, traced, traceScope, TraceCleanupUnavailable } from './agent-trace.mjs';
import { DatabaseSync } from 'node:sqlite';
import { conversationId, conversationMemory, speakerPrefix, userText } from './conversation.mjs';
import { preferenceIntent } from './preferences.mjs';
import { ReminderService } from './reminders.mjs';
import { reminderFollowUp } from './reminder-follow-up.mjs';
import { chatText, supplementSearch, unavailableToolReply, webAnswer } from './web-answer.mjs';
import { answerFromKnowledge, knowledgeQuestion, KnowledgeUnavailable } from './knowledge-answer.mjs';
import { plainReply, replyFormatRule } from './reply-format.mjs';
import { replyFallback } from './search-review.mjs';
import { modelBudget } from './model-budget.mjs';

const autoReplyNotice = '（该消息为机器人自动回复）';
const modelTimeout = 150000;
const currentDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' });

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

export function createHandler(config, database, answer, review) {
  return replyRuntime(database).handler(config, answer, review);
}

export function replyRuntime(database) {
  const db = new DatabaseSync(database);
  db.exec('PRAGMA busy_timeout=5000');
  db.exec('CREATE TABLE IF NOT EXISTS handled (key TEXT PRIMARY KEY)');
  const claim = db.prepare('INSERT OR IGNORE INTO handled VALUES (?)');
  const release = db.prepare('DELETE FROM handled WHERE key=?');
  const memory = conversationMemory(db);
  const reminders = new ReminderService(db);
  return {
    reminders,
    async close() { await reminders.stop(); await memory.drain(); if (db.isOpen) db.close(); },
    handler: (config, answer, review, slot = '') => replyHandler({ claim, release, memory, reminders, slot }, config, answer, review),
    transcript: event => memory.transcript(JSON.stringify(conversationId(event))),
    clearMemory(event, checkTarget) {
      const window = JSON.stringify(conversationId(event));
      return memory.inOrder(window, async () => {
        await checkTarget();
        clearTraceScope(traceScope(window));
        memory.clear(window);
        reminders.clearContext.run(window);
      });
    },
  };
}

function eligible(whitelist, event) {
  return event.kind === 'group'
    ? whitelist.groups.includes(event.chat) && event.mentions.includes(event.account)
    : event.kind === 'friend' && whitelist.friends.includes(event.sender);
}

function admitReply(current, event, claim, key) {
  if (!current) { record('routing', 'not_authorized'); return false; }
  if (!eligible(current[event.platform], event)) { record('routing', 'not_eligible'); return false; }
  if (!claim.run(key).changes) { record('routing', 'duplicate'); return false; }
  record('routing', current.reply?.mode ?? 'unknown');
  return true;
}

function commitReminder(session) {
  try {
    const code = session.commit();
    record('reminder', 'committed', { code: session.code });
    return { code };
  } catch {
    record('reminder', 'commit_failed', { code: session.code });
    return { text: '本次提醒更改未保存，请查看提醒后再试。' };
  }
}

async function auditReply(review, options, signal) {
  const started = performance.now();
  const approved = await review({ ...options, currentDate: currentDate.format(new Date()), outputFormat: options.turn ? 'markdown' : 'plain',
    supplement: query => options.complete(query, undefined, 'search_supplement', { supplement: true }) });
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
  preference?.();
  return reminder ? commitReminder(reminder) : {};
}

function modelCompletion(answer, current, signal, budget) {
  return (data, instructions, purpose, extra) => answer(data, current, [], instructions, {
    purpose, signal, ...extra, takeModelCall: purpose === 'preference' ? budget.generation : budget.review,
  });
}

async function preparePreference(event, window, memory, complete, authorized) {
  const prefix = speakerPrefix(event, window);
  const text = (event.text ?? '').trim();
  const input = prefix ? text.replace(/^@\S+\s+/u, '') : text;
  const prefs = memory.profiles.list(window, event.sender);
  const action = await preferenceIntent(input, prefs, () => memory.ownRecent(window, prefix),
    (data, instructions) => complete(data, instructions, 'preference'));
  if (!action) return { selected: memory.profiles.select(prefs, input) };
  const apply = () => memory.applyPreference(window, event.sender, prefix, event.id, prefs, action);
  if (action.op === 'set') return { action, pendingPreference: apply };
  if (action.op === 'forget' || action.op === 'clear') {
    if (authorized && !await authorized()) return { blocked: true };
    clearTraceScope(traceScope(window));
    apply();
  }
  return { action };
}

function answerOptions(model, review, web, raw, event, session, signal, budget) {
  const evidence = { sources: [] };
  const options = { webSearch: model, includeKnowledge: true, knowledgeMessage: raw, userMessage: event.text, reminderSession: session,
    turn: web, outputFormat: web ? 'markdown' : 'plain', signal, takeModelCall: budget.generation,
    onSearch: model && review ? items => {
      evidence.excerpts = items;
      web?.step?.(`已检索到 ${items.length} 条资料`);
    } : undefined,
    onSources: (sources, sourceLabel) => Object.assign(evidence, { sources, sourceLabel }),
  };
  return { options, evidence };
}

function replyHandler({ claim, release, memory, reminders, slot }, config, answer, review) {
  async function finish(send, reply, window, context, turn) {
    // An interrupted send may already have reached the recipient. Keep the claim.
    if (await deliver(send, reply) === false) return;
    if (context) reminders.saveContext.run(window, slot, JSON.stringify(context));
    if (turn) {
      const row = memory.remember(window, turn.question, reply, turn.sender, turn.selected);
      if (turn.web) turn.web.memory.row = row;
    }
  }

  function rejected(reason, web, send, authorized, session, pendingReminder, previous, window) {
    if (web && reason === 'service') throw Error('审核服务暂时不可用');
    if (web && reason === 'policy') web.block();
    if (pendingReminder) record('reminder', 'audit_cancelled', { code: session.code });
    if (previous && reason === 'service') reminders.restoreContext.run(window, slot, previous.context);
    if (web) return deliver(send, '更正：' + (replyFallback[reason] ?? replyFallback.facts));
    return deliverFallback(send, authorized, reason);
  }

  async function respond(event, send, window, key, authorized, signal, budget) {
    const web = event.platform === 'web' && event.turn;
    if (web) signal.throwIfAborted();
    if (web?.previous?.row) memory.revise(window, web.previous.row);
    const current = typeof config === 'function' ? await config(event) : config;
    if (!admitReply(current, event, claim, key)) return;
    const model = ['model', 'knowledge'].includes(current.reply?.mode);
    const question = model ? userText(event, window) : event.text;
    let reply;
    let action;
    let pendingPreference;
    let selected = [];
    let reminderContext;
    let previous;
    const complete = modelCompletion(answer, current, signal, budget);
    try {
      if (model && review) signal.throwIfAborted();
      const raw = (event.text ?? '').trim().replace(/^@\S+\s+/u, '');
      const ownChat = event.kind === 'friend' && event.chat === event.sender;
      previous = ownChat ? reminders.takeContext.get(window, slot) : undefined;
      const session = model && ownChat ? reminders.session(event, slot) : undefined;
      const followUp = reminderFollowUp(session, raw, previous && JSON.parse(previous.context));
      const knowledge = model && !followUp && knowledgeQuestion(current.reply.mode, raw) !== undefined;
      if (model && !knowledge && !followUp) {
        const preference = await preparePreference(event, window, memory, complete, authorized);
        if (preference.blocked) return;
        ({ action, pendingPreference, selected = [] } = preference);
      }
      const history = model && !action ? memory.history(window, question, event.sender, selected) : [];
      const { options, evidence } = answerOptions(model, review, web, raw, event, session, signal, budget);
      try { reply = followUp?.reply ?? action?.reply ?? await answer(question, current, history, undefined, options); }
      catch (error) {
        if (web) throw error;
        if (error instanceof KnowledgeUnavailable) return deliver(send, error.message);
        if (model && review) return deliverFallback(send, authorized, 'service', signal.aborted);
        throw error;
      }
      let pendingReminder = session?.pending;
      if (followUp?.proposal) reminderContext = { proposal: followUp.proposal };
      if (model && review) {
        const approved = await auditReply(review, { turn: web, question, history, draft: reply, rules: replyRules(current.reply),
          preference: action?.op, ...evidence, complete }, signal);
        if (!approved?.text) {
          return rejected(approved?.fallback ?? 'service', web, send, authorized, session, pendingReminder, previous, window);
        }
        reply = knowledge && approved.rewritten ? '这次回答未通过审核，请换个方式提问。' : approved.text;
        if (approved.rewritten) {
          if (web) reply = '更正：' + reply;
          reminderContext = undefined;
          if (followUp?.proposal) reply = '本次改期确认未通过审核，请重新说明要改的提醒和时间。';
          pendingPreference = undefined;
          if (pendingReminder) {
            record('reminder', 'audit_cancelled', { code: session.code });
            reply = '本次提醒更改未通过审核。';
          }
          pendingReminder = false;
        }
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
        if (!authorized || await authorized()) return deliver(send, '本次偏好未遗忘，诊断正文清理失败，请稍后重试。');
        return;
      }
      if (!web && model && review && (signal.aborted || error.name === 'TimeoutError')) return deliverFallback(send, authorized, 'service', signal.aborted);
      release.run(key);
      if (previous) reminders.restoreContext.run(window, slot, previous.context);
      throw error;
    }
    const turn = model && !action ? { question, sender: event.sender, selected, web } : undefined;
    await finish(send, reply, window, reminderContext, turn);
  }

  return async (event, send, authorized) => {
    if (!event || !event.account || !event.sender || !event.chat || !event.id || event.sender === event.account) return;
    const id = conversationId(event);
    const window = JSON.stringify(id);
    const timeout = AbortSignal.timeout(modelTimeout);
    const signal = event.platform === 'web' && event.turn ? AbortSignal.any([timeout, event.turn.signal]) : timeout;
    return traced(event.platform, slot, traceScope(window), () =>
      memory.inOrder(window, () => respond(event, send, window, JSON.stringify([...id, event.id]), authorized, signal, modelBudget())));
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

export function responder(config, settings = process.env, timeoutMs = modelTimeout) {
  if (config.reply.mode === 'fixed') return async () => config.reply.text;
  const { LLM_BASE_URL, LLM_MODEL, LLM_API_KEY } = settings;
  if (!LLM_BASE_URL || !LLM_MODEL) throw Error('模型模式需要 LLM_BASE_URL 和 LLM_MODEL');
  const base = LLM_BASE_URL.replace(/\/+$/, '');
  return async (text, history = [], instructions, options = {}) => {
    const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
    signal.throwIfAborted();
    const takeModelCall = options.takeModelCall ?? modelBudget().generation;
    const post = async (path, data, purpose = options.purpose ?? 'answer') => {
      signal.throwIfAborted();
      takeModelCall(purpose);
      const stream = options.turn && ['knowledge_answer', 'answer', 'rewrite'].includes(purpose);
      return modelPost(path, data, purpose, async () => {
        const response = await fetch(base + path, {
          method: 'POST', redirect: 'error', signal,
          headers: { 'Content-Type': 'application/json', ...(LLM_API_KEY && { Authorization: 'Bearer ' + LLM_API_KEY }) },
          body: JSON.stringify(stream ? { ...data, stream: true } : data),
        });
        return stream ? upstreamStream(response, path, options.turn) : response;
      }, LLM_API_KEY);
    };
    if (options.supplement) {
      return new URL(base).origin === 'https://api.nbility.ai' ? supplementSearch(post, LLM_MODEL, text, signal) : [];
    }
    const input = [...history, { role: 'user', content: text || '对方在群里提到了你。' }];
    const rules = instructions ?? replyRules(config.reply, options.outputFormat);
    const complete = async (system, messages, purpose) => {
      const { runResponseAgent } = await import('./response-agent.mjs');
      return runResponseAgent({ messages, signal,
        generate: async () => chatText(await post('/chat/completions', {
          model: LLM_MODEL, messages: [{ role: 'system', content: system }, ...messages],
        }, purpose)),
      });
    };
    const question = !instructions && options.includeKnowledge && knowledgeQuestion(config.reply.mode, options.knowledgeMessage ?? text);
    if (typeof question === 'string') {
      return answerFromKnowledge({ question, history, rules, settings, signal, turn: options.turn,
        complete: (system, content) => complete(system, [{ role: 'user', content }], 'knowledge_answer') });
    }
    if (options.webSearch) {
      if (new URL(base).origin === 'https://api.nbility.ai') return webAnswer(post, LLM_MODEL, input, rules, { ...options, signal });
      const notice = unavailableToolReply(text, options);
      if (notice) return notice;
    }
    return complete(rules, input);
  };
}
