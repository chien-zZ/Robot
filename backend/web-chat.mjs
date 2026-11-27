import { record, traced, traceScope } from './agent-trace.mjs';
import { randomBytes } from 'node:crypto';
import { problem } from './http-errors.mjs';

export function webChat(store) {
  const sessions = new Map();
  const attempts = new Map();
  let active = 0;
  let total = 0;
  let minute;
  return async (req, res, { question, mode }) => {
    if (typeof question !== 'string' || !question.trim() || question.length > 500 || !['knowledge', 'model'].includes(mode)) {
      throw problem(422, '请输入 1–500 字的问题并选择问答模式。');
    }
    const now = Date.now();
    if (minute !== Math.floor(now / 60000)) {
      minute = Math.floor(now / 60000);
      total = 0;
      attempts.clear();
      for (const [id, session] of sessions) {
        if (!session.pending && session.expires <= now) sessions.delete(id);
      }
    }
    const address = req.socket.remoteAddress;
    const count = attempts.get(address) ?? 0;
    if (total >= 30 || count >= 10 || active >= 4) throw problem(429, '请求较多，请稍后重试。');
    let id = req.headers.cookie?.match(/(?:^|;\s*)robot_chat=([a-f0-9]{64})(?:;|$)/)?.[1];
    let session = sessions.get(id);
    if (!session || session.expires <= now) {
      if (sessions.size >= 300) throw problem(429, '网页会话已满，请稍后重试。');
      id = randomBytes(32).toString('hex');
      session = { history: [], expires: now + 1800000 };
      sessions.set(id, session);
    }
    if (session.pending) throw problem(409, '上一条消息正在生成，请等待回答。');
    const secure = req.headers.origin?.startsWith('https://') ? '; Secure' : '';
    res.setHeader('Set-Cookie', `robot_chat=${id}; HttpOnly; SameSite=Strict; Path=/api/chat; Max-Age=1800${secure}`);
    session.pending = true;
    session.expires = now + 1800000;
    attempts.set(address, count + 1);
    total += 1;
    active += 1;
    return traced('web', 'web', traceScope(id), async () => {
      try {
        const result = await answer(session, mode, question);
        record('delivery', 'http_response', {}, result);
        return result;
      } finally {
        session.pending = false;
        active -= 1;
      }
    });
  };

  async function answer(session, mode, question) {
    try {
      const settings = await store.model();
      if (settings.mode === 'fixed') throw problem(503, '网页问答需要管理员先启用大模型。');
      const content = question.trim();
      const history = session.history.filter(turn => turn.mode === mode).flatMap(turn => turn.messages);
      const answer = await store.answer({ ...settings, mode }, content, history, undefined, {
        includeKnowledge: true, outputFormat: 'markdown',
      });
      session.history.push({ mode, messages: [{ role: 'user', content }, { role: 'assistant', content: answer }] });
      session.history = session.history.slice(-6);
      return { answer };
    } catch (error) {
      if (error.status === 503) throw error;
      throw problem(502, '模型暂时无法回答，请保留问题并重试。');
    }
  }
}
