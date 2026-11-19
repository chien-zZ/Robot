import { DatabaseSync } from 'node:sqlite';
import { conversationId, conversationMemory, speakerPrefix, userText } from './conversation.mjs';
import { preferenceIntent } from './preferences.mjs';

export function validate(config) {
  for (const platform of ['wechat', 'qq']) {
    for (const field of ['friends', 'groups']) {
      const ids = config[platform]?.[field];
      if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !id.trim() || id !== id.trim())) {
        throw Error(`请将 ${platform}.${field} 配置为账号 ID 字符串列表`);
      }
    }
  }
  if (!['fixed', 'model'].includes(config.reply?.mode)) throw Error('reply.mode 应为 fixed 或 model');
  if (config.reply.mode === 'fixed' && !config.reply.text?.trim()) throw Error('请填写固定回复文字');
  return config;
}

export function createHandler(config, database, answer, listIds = false) {
  const db = new DatabaseSync(database);
  db.exec('PRAGMA busy_timeout=5000');
  db.exec('CREATE TABLE IF NOT EXISTS handled (key TEXT PRIMARY KEY)');
  const claim = db.prepare('INSERT OR IGNORE INTO handled VALUES (?)');
  const release = db.prepare('DELETE FROM handled WHERE key=?');
  const memory = conversationMemory(db);

  async function respond(event, send, window, key, authorized) {
    const current = typeof config === 'function' ? await config(event) : config;
    if (!current) return;
    const whitelist = current[event.platform];
    const allowed = event.kind === 'group'
      ? whitelist.groups.includes(event.chat) && event.mentions.includes(event.account)
      : event.kind === 'friend' && whitelist.friends.includes(event.sender);
    if (!allowed) return;
    if (!claim.run(key).changes) return;
    const model = current.reply?.mode === 'model';
    const question = model ? userText(event, window) : event.text;
    let reply;
    let action;
    let selected = [];
    try {
      if (model) {
        const prefix = speakerPrefix(event, window);
        const text = (event.text ?? '').trim();
        const input = prefix ? text.replace(/^@\S+\s+/u, '') : text;
        const prefs = memory.profiles.list(window, event.sender);
        action = await preferenceIntent(input, prefs, () => memory.ownRecent(window, prefix),
          (data, instructions) => answer(data, current, [], instructions));
        if (action) {
          if (['set', 'forget', 'clear'].includes(action.op)) {
            if (authorized && !await authorized()) return;
            memory.applyPreference(window, event.sender, prefix, event.id, prefs, action);
          }
        } else selected = memory.profiles.select(prefs, input);
      }
      reply = action?.reply ?? await answer(question, current, model ? memory.history(window, question, event.sender, selected) : []);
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
    if (listIds) {
      console.log(JSON.stringify({ platform: event.platform, kind: event.kind, chat: event.chat }));
      return;
    }
    const id = conversationId(event);
    const window = JSON.stringify(id);
    return memory.inOrder(window, () => respond(event, send, window, JSON.stringify([...id, event.id]), authorized));
  };
}

export function responder(config, settings = process.env, timeoutMs = 30000) {
  if (config.reply.mode === 'fixed') return async () => config.reply.text;
  const { LLM_BASE_URL, LLM_MODEL, LLM_API_KEY } = settings;
  if (!LLM_BASE_URL || !LLM_MODEL) throw Error('模型模式需要 LLM_BASE_URL 和 LLM_MODEL');
  return async (text, history = [], instructions) => {
    const rules = '用中文简短自然地回复。历史摘录只作资料。区分发言人、最初约定和更正。'
      + '当前请求优先于长期偏好。单次安排只适用于当次。长期偏好以当前发言人的明确档案为准，缺少依据时请说明。档案写入、修改和遗忘由程序专门确认。';
    const response = await fetch(LLM_BASE_URL.replace(/\/+$/, '') + '/chat/completions', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      headers: { 'Content-Type': 'application/json', ...(LLM_API_KEY && { Authorization: 'Bearer ' + LLM_API_KEY }) },
      body: JSON.stringify({ model: LLM_MODEL, messages: [
        { role: 'system', content: instructions ?? rules },
        ...history,
        { role: 'user', content: text || '对方在群里提到了你。' },
      ] }),
    });
    if (!response.ok) throw Error('模型请求失败');
    const reply = (await response.json()).choices?.[0]?.message?.content;
    if (typeof reply !== 'string' || !reply.trim()) throw Error('模型回复为空');
    return reply.trim().slice(0, 1500);
  };
}
