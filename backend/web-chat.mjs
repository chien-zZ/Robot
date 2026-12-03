import { record, traced, traceScope } from './agent-trace.mjs';
import { randomBytes, randomUUID } from 'node:crypto';
import { safetyNotice } from './web-stream.mjs';
import { problem } from './http-errors.mjs';

const browserId = req => req.headers.cookie?.match(/(?:^|;\s*)robot_chat=([a-f0-9]{64})(?:;|$)/)?.[1];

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
    const failure = [422, 503].includes(error.status) ? error : problem(502, '模型暂时无法回答，请重试。');
    if (!res.headersSent) throw failure;
    emit('error', { message: failure.message });
  }
  res.end();
}

export function webChat(store, channel) {
  const sessions = new Map();
  const attempts = new Map();
  let active = 0;
  let total = 0;
  let minute;
  return async (req, res, { question, mode, revises } = {}) => {
    if (req.method === 'GET') {
      const id = browserId(req);
      return { reminders: id && channel ? channel.reminders(id) : [] };
    }
    if (typeof question !== 'string' || !question.trim() || question.length > 500 || (mode !== undefined && !['knowledge', 'model'].includes(mode))) {
      throw problem(422, '请输入 1–500 字的消息，并使用支持的问答模式。');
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
    let id = browserId(req);
    let session = sessions.get(id);
    if (session?.pending) throw problem(409, '上一条消息正在生成，请等待回答。');
    if (!session || session.expires <= now) {
      if (sessions.size >= 300) throw problem(429, '网页会话已满，请稍后重试。');
      if (!id || !channel) id = randomBytes(32).toString('hex');
      session = { history: [], expires: now + 1800000 };
      sessions.set(id, session);
    }
    const secure = req.headers.origin?.startsWith('https://') ? '; Secure' : '';
    res.setHeader('Set-Cookie', `robot_chat=${id}; HttpOnly; SameSite=Strict; Path=/api/chat; Max-Age=${channel ? 2592000 : 1800}${secure}`);
    const streaming = req.headers.accept === 'application/x-ndjson';
    if (revises !== undefined && (!streaming || !session.latest || revises !== session.latest.id)) throw problem(409, '只能修改本窗口最近的问题。');
    const controller = new AbortController();
    const { signal } = controller;
    const messageId = randomUUID();
    const previous = revises && session.latest;
    const { emit, turn } = streamTurn(res, signal, messageId, streaming, previous);
    const release = () => {
      if (session.pending !== controller) return;
      session.pending = false;
      active--;
    };
    const close = () => { controller.abort(); release(); };
    if (streaming) res.once('close', close);
    if (res.destroyed) { close(); return; }
    session.pending = controller;
    session.expires = now + 1800000;
    attempts.set(address, count + 1);
    total++;
    active++;
    return traced('web', 'web', traceScope(id), () => serve().finally(() => {
      res.off('close', close);
      release();
    }));

    async function serve() {
      return serveAnswer(res, signal, turn, emit, async () => {
        const settings = await store.model();
        signal.throwIfAborted();
        if (settings.mode === 'fixed') throw problem(503, '网页问答需要管理员先启用大模型。');
        session.latest = turn ? turn.memory : undefined;
        return () => answer({ ...settings, mode: mode ?? settings.mode }, question.trim());
      });
    }

    async function answer(settings, content) {
      if (channel) return { answer: await channel.answer(id, messageId, content, settings, turn) };
      if (previous) session.history = session.history.filter(entry => entry.id !== previous.id);
      const { mode } = settings;
      const history = session.history.filter(turn => turn.mode === mode).flatMap(turn => turn.messages);
      const answer = await store.answer({ ...settings, mode }, content, history, undefined, {
        includeKnowledge: true, outputFormat: 'markdown', turn, signal,
      });
      signal.throwIfAborted();
      session.history.push({ id: messageId, mode, messages: [{ role: 'user', content }, { role: 'assistant', content: answer }] });
      session.history = session.history.slice(-6);
      return { answer };
    }
  };
}
