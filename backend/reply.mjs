import { DatabaseSync } from 'node:sqlite';
import { conversationId, conversationMemory, speakerPrefix, userText } from './conversation.mjs';
import { preferenceIntent } from './preferences.mjs';
import { ReminderService } from './reminders.mjs';
import { chatText, unavailableToolReply, webAnswer } from './web-answer.mjs';
import { answerFromKnowledge, knowledgeQuestion, KnowledgeUnavailable } from './knowledge-answer.mjs';

const autoReplyNotice = '（该消息为机器人自动回复）';

export function outgoingReply(text) {
  let body = text.trimStart().startsWith(autoReplyNotice) ? text.trimStart() : text;
  while (body.startsWith(autoReplyNotice)) body = body.slice(autoReplyNotice.length).trimStart();
  return body ? autoReplyNotice + '\n' + body : autoReplyNotice;
}

function replyRules(reply) {
  const rules = '用中文简短自然地回复。历史摘录只作资料。区分发言人、最初约定和更正。'
    + '当前请求优先于长期偏好。单次安排只适用于当次。长期偏好以当前发言人的明确档案为准，缺少依据时请说明。档案写入、修改和遗忘由程序专门确认。';
  return [rules, reply.systemPrompt].filter(Boolean).join('\n\n');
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
        memory.clear(window);
      });
    },
  };
}

function replyHandler({ claim, release, memory, reminders, slot }, config, answer, review) {
  async function respond(event, send, window, key, authorized) {
    const current = typeof config === 'function' ? await config(event) : config;
    if (!current) return;
    const whitelist = current[event.platform];
    const allowed = event.kind === 'group'
      ? whitelist.groups.includes(event.chat) && event.mentions.includes(event.account)
      : event.kind === 'friend' && whitelist.friends.includes(event.sender);
    if (!allowed) return;
    if (!claim.run(key).changes) return;
    const model = ['model', 'knowledge'].includes(current.reply?.mode);
    const question = model ? userText(event, window) : event.text;
    let reply;
    let action;
    let pendingPreference;
    let selected = [];
    try {
      const raw = (event.text ?? '').trim().replace(/^@\S+\s+/u, '');
      const knowledge = model && knowledgeQuestion(current.reply.mode, raw) !== undefined;
      if (model && !knowledge) {
        const prefix = speakerPrefix(event, window);
        const text = (event.text ?? '').trim();
        const input = prefix ? text.replace(/^@\S+\s+/u, '') : text;
        const prefs = memory.profiles.list(window, event.sender);
        action = await preferenceIntent(input, prefs, () => memory.ownRecent(window, prefix),
          (data, instructions) => answer(data, current, [], instructions));
        if (!action) selected = memory.profiles.select(prefs, input);
        else if (['set', 'forget', 'clear'].includes(action.op)) {
          const apply = () => memory.applyPreference(window, event.sender, prefix, event.id, prefs, action);
          if (action.op === 'set') pendingPreference = apply;
          else {
            if (authorized && !await authorized()) return;
            apply();
          }
        }
      }
      const history = model && !action ? memory.history(window, question, event.sender, selected) : [];
      let sources = [];
      let sourceLabel;
      const session = model && event.kind === 'friend' && event.chat === event.sender ? reminders.session(event, slot) : undefined;
      const options = { webSearch: model, includeKnowledge: true, knowledgeMessage: raw, userMessage: event.text, reminderSession: session,
        onSources: (links, label) => { sources = links; sourceLabel = label; } };
      try { reply = action?.reply ?? await answer(question, current, history, undefined, options); }
      catch (error) {
        if (error instanceof KnowledgeUnavailable) return send(error.message);
        throw error;
      }
      let pendingReminder = session?.pending;
      if (model && review) {
        const approved = await review({ question, history, draft: reply, rules: replyRules(current.reply), preference: action?.op, sources, sourceLabel,
          complete: (data, instructions) => answer(data, current, [], instructions) });
        if (!approved) return;
        reply = knowledge && approved.rewritten ? '这次回答未通过审核，请换个方式提问。' : approved.text;
        if (approved.rewritten) {
          pendingPreference = undefined;
          if (pendingReminder) reply = '本次提醒更改未通过审核。';
          pendingReminder = false;
        }
      }
      if (pendingPreference || pendingReminder) {
        if (authorized && !await authorized()) return;
        pendingPreference?.();
        if (pendingReminder) {
          try { session.commit(); } catch { reply = '本次提醒更改未保存，请查看提醒后再试。'; }
        }
      }
    } catch (error) {
      release.run(key);
      throw error;
    }
    // An interrupted send may already have reached the recipient. Keep the claim.
    const accepted = await send(reply);
    if (model && !action && accepted !== false) memory.remember(window, question, reply, event.sender, selected);
  }

  return async (event, send, authorized) => {
    if (!event || !event.account || !event.sender || !event.chat || !event.id || event.sender === event.account) return;
    const id = conversationId(event);
    const window = JSON.stringify(id);
    return memory.inOrder(window, () => respond(event, send, window, JSON.stringify([...id, event.id]), authorized));
  };
}

export function responder(config, settings = process.env, timeoutMs = 150000) {
  if (config.reply.mode === 'fixed') return async () => config.reply.text;
  const { LLM_BASE_URL, LLM_MODEL, LLM_API_KEY } = settings;
  if (!LLM_BASE_URL || !LLM_MODEL) throw Error('模型模式需要 LLM_BASE_URL 和 LLM_MODEL');
  const base = LLM_BASE_URL.replace(/\/+$/, '');
  return async (text, history = [], instructions, options = {}) => {
    const signal = AbortSignal.timeout(timeoutMs);
    const post = (path, data) => fetch(base + path, {
      method: 'POST', redirect: 'error', signal,
      headers: { 'Content-Type': 'application/json', ...(LLM_API_KEY && { Authorization: 'Bearer ' + LLM_API_KEY }) },
      body: JSON.stringify(data),
    });
    const input = [...history, { role: 'user', content: text || '对方在群里提到了你。' }];
    const rules = instructions ?? replyRules(config.reply);
    const question = !instructions && options.includeKnowledge && knowledgeQuestion(config.reply.mode, options.knowledgeMessage ?? text);
    if (typeof question === 'string') {
      return answerFromKnowledge({ question, history, rules, settings, signal, complete: async (system, content) =>
        chatText(await post('/chat/completions', { model: LLM_MODEL, messages: [{ role: 'system', content }, { role: 'user', content }] })) });
    }
    if (options.webSearch) {
      if (new URL(base).origin === 'https://api.nbility.ai') return webAnswer(post, LLM_MODEL, input, rules, { ...options, signal });
      const notice = unavailableToolReply(text, options);
      if (notice) return notice;
    }
    return chatText(await post('/chat/completions', { model: LLM_MODEL, messages: [{ role: 'system', content: rules }, ...input] }));
  };
}
