import { replyRuntime } from './reply.mjs';
import { reviewReply } from './reply-review.mjs';
import { problem } from './http-errors.mjs';
import { webAccount, webConversation } from './web-threads.mjs';

export function webChannel(store) {
  const replies = replyRuntime(store.pool, store.knowledge?.travelDemo === true);
  replies.reminders.start();
  const handle = replies.handler(event => ({ reply: event.settings }),
    (text, cfg, ...args) => store.answer(cfg.reply, text, ...args), reviewReply, webAccount);
  return {
    close: () => replies.close(),
    threads: replies.threads,
    reserve: (id, thread, messageId) => replies.reserve(webConversation(id, thread), messageId),
    async answer(id, messageId, text, settings, turn, thread, mcpAccess) {
      let answer;
      const saved = (row, db) => turn?.completeSaved ? turn.completeSaved(row, db) : replies.threads.note(id, thread, db);
      // Durable requests release their claim in the same transaction as the terminal status.
      const release = turn?.completeSaved ? undefined : () => replies.release(webConversation(id, thread), messageId);
      const event = { ...webConversation(id, thread), sender: id, id: messageId, text, settings, turn, saved, release, webReserved: true };
      if (!turn?.completeSaved) {
        event.signal = mcpAccess?.signal;
        event.assertWrite = mcpAccess?.assertWrite;
      }
      if (turn?.knowledgeHandoff) event.knowledgeHandoff = turn.knowledgeHandoff;
      if (store.mcp && mcpAccess && !mcpAccess.viewer?.temporary) {
        const actor = { id, version: mcpAccess.credentialVersion, viewer: mcpAccess.viewer };
        event.mcp = (signal, loop) => store.mcp.turn(actor, messageId, signal, loop, turn?.authority?.assertAccess, { guidance: true });
        event.mcpDelivery = mcpAccess.delivery;
      }
      await handle(event,
        reply => { if (turn?.signal?.aborted) return false; answer = reply; }, turn ? () => !turn.signal.aborted : undefined);
      if (typeof answer !== 'string') throw problem(502, '网页未收到回复，请重试。');
      return answer;
    },
    reminders: id => replies.reminders.delivered(id),
    transcript: (id, thread) => replies.transcript(webConversation(id, thread)),
  };
}
