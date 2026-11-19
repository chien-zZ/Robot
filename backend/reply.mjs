import { DatabaseSync } from 'node:sqlite';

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
  return async (event, send) => {
    if (!event || !event.account || !event.sender || !event.chat || !event.id || event.sender === event.account) return;
    if (listIds) {
      console.log(JSON.stringify({ platform: event.platform, kind: event.kind, chat: event.chat }));
      return;
    }
    const current = typeof config === 'function' ? await config(event) : config;
    if (!current) return;
    const whitelist = current[event.platform];
    const allowed = event.kind === 'group'
      ? whitelist.groups.includes(event.chat) && event.mentions.includes(event.account)
      : event.kind === 'friend' && whitelist.friends.includes(event.sender);
    if (!allowed) return;
    const key = JSON.stringify([event.platform, event.account, event.kind, event.chat, event.id]);
    if (!claim.run(key).changes) return;
    let reply;
    try {
      reply = await answer(event.text, current);
    } catch (error) {
      release.run(key);
      throw error;
    }
    // An interrupted send may already have reached the recipient. Keep the claim.
    await send(reply);
  };
}

export function responder(config, settings = process.env) {
  if (config.reply.mode === 'fixed') return async () => config.reply.text;
  const { LLM_BASE_URL, LLM_MODEL, LLM_API_KEY } = settings;
  if (!LLM_BASE_URL || !LLM_MODEL) throw Error('模型模式需要 LLM_BASE_URL 和 LLM_MODEL');
  return async text => {
    const response = await fetch(LLM_BASE_URL.replace(/\/+$/, '') + '/chat/completions', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: { 'Content-Type': 'application/json', ...(LLM_API_KEY && { Authorization: 'Bearer ' + LLM_API_KEY }) },
      body: JSON.stringify({ model: LLM_MODEL, messages: [
        { role: 'system', content: '你是个人聊天助手。用中文简短自然地回复当前消息。' },
        { role: 'user', content: text || '对方在群里提到了你。' },
      ] }),
    });
    if (!response.ok) throw Error('模型请求失败');
    const reply = (await response.json()).choices?.[0]?.message?.content;
    if (typeof reply !== 'string' || !reply.trim()) throw Error('模型回复为空');
    return reply.trim().slice(0, 1500);
  };
}
