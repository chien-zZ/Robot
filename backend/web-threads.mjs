import { randomUUID } from 'node:crypto';
import { conversationId } from './conversation.mjs';
import { problem } from './http-errors.mjs';

export const webAccount = 'web-chat';
export const legacyThread = 'legacy';
export const isUuid = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(value);

export function webConversation(accountId, id) {
  const event = { platform: 'web', account: webAccount, kind: 'friend', chat: accountId };
  if (id && id !== legacyThread) event.threadId = id;
  return event;
}

export function webThreads(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS web_threads (
      account_id TEXT NOT NULL, id TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY (account_id, id)
    );
  `);
  const list = db.prepare('SELECT id, updated_at AS updatedAt FROM web_threads WHERE account_id=? ORDER BY updated_at DESC, id');
  const has = db.prepare('SELECT 1 FROM web_threads WHERE account_id=? AND id=?');
  const first = db.prepare('SELECT question FROM conversation_turns WHERE window=? ORDER BY turn LIMIT 1');
  const insert = db.prepare('INSERT INTO web_threads(account_id,id,updated_at) VALUES (?,?,?)');
  const activity = db.prepare(`
    INSERT INTO web_threads(account_id,id,updated_at) VALUES (?,?,?)
    ON CONFLICT(account_id,id) DO UPDATE SET updated_at=excluded.updated_at
  `);
  const title = question => [...question.replace(/\s+/gu, ' ').trim()].slice(0, 60).join('');
  const firstTurn = (accountId, id) => first.get(JSON.stringify(conversationId(webConversation(accountId, id))));
  return {
    list(accountId) {
      const threads = list.all(accountId);
      if (!threads.some(thread => thread.id === legacyThread) && firstTurn(accountId, legacyThread)) {
        threads.push({ id: legacyThread, updatedAt: null });
      }
      return threads.map(thread => {
        const turn = firstTurn(accountId, thread.id);
        return { ...thread, title: turn ? title(turn.question) : null };
      });
    },
    create(accountId) {
      const id = randomUUID(), updatedAt = new Date().toISOString();
      insert.run(accountId, id, updatedAt);
      return { id, title: null, updatedAt };
    },
    resolve(accountId, value) {
      if (value === undefined) return legacyThread;
      if (value !== legacyThread && !isUuid(value)) throw problem(422, '会话编号无效。');
      const id = value.toLowerCase();
      if (!has.get(accountId, id) && !(id === legacyThread && firstTurn(accountId, id))) throw problem(404, '未找到会话。');
      return id;
    },
    note: (accountId, id) => activity.run(accountId, id, new Date().toISOString()),
  };
}
