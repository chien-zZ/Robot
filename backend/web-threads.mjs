import { randomUUID } from 'node:crypto';
import { conversationId } from './conversation.mjs';
import { problem } from './http-errors.mjs';
import { legacyTitle, webRequests } from './web-requests.mjs';

export const webAccount = 'web-chat';
export const legacyThread = 'legacy';
export const isUuid = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(value);

export function webConversation(accountId, id) {
  const event = { platform: 'web', account: webAccount, kind: 'friend', chat: accountId };
  if (id && id !== legacyThread) event.threadId = id;
  return event;
}

export function webThreads(db, cleanup, claims) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS web_threads (
      account_id TEXT NOT NULL, id TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY (account_id, id)
    );
  `);
  const windowFor = (account, id) => JSON.stringify(conversationId(webConversation(account, id)));
  const requests = webRequests(db, windowFor, cleanup, claims && {
    reserve: (account, thread, id) => claims.reserve(webConversation(account, thread), id),
    release: (account, thread, id) => claims.release(webConversation(account, thread), id),
  });
  const list = db.prepare('SELECT id, updated_at AS updatedAt FROM web_threads WHERE account_id=? ORDER BY updated_at DESC, id');
  const has = db.prepare('SELECT 1 FROM web_threads WHERE account_id=? AND id=?');
  const first = db.prepare('SELECT question FROM conversation_turns WHERE window=? ORDER BY turn LIMIT 1');
  const insert = db.prepare('INSERT INTO web_threads(account_id,id,updated_at) VALUES (?,?,?)');
  const activity = db.prepare(`
    INSERT INTO web_threads(account_id,id,updated_at) VALUES (?,?,?)
    ON CONFLICT(account_id,id) DO UPDATE SET updated_at=excluded.updated_at
  `);
  const firstTurn = (accountId, id) => first.get(windowFor(accountId, id));
  function describe(accountId, id, durable = true) {
    const metadata = requests.metadata(accountId, id);
    if (!metadata) return undefined;
    const turn = firstTurn(accountId, id);
    const { updatedAt, pinned, status, requestId } = metadata;
    const oldTitle = turn ? legacyTitle(turn.question) : null;
    const title = !durable ? oldTitle : (metadata.title ?? oldTitle);
    const base = { id, title, updatedAt };
    return durable ? { ...base, pinned, status, requestId } : base;
  }
  const rows = accountId => {
    const threads = list.all(accountId);
    if (!threads.some(thread => thread.id === legacyThread) && firstTurn(accountId, legacyThread)) {
      threads.push({ id: legacyThread, updatedAt: null });
    }
    return threads;
  };
  return {
    requests,
    describe,
    list(accountId, { durable = false } = {}) {
      const threads = rows(accountId).map(({ id }) => describe(accountId, id, durable));
      return durable ? threads.sort((a, b) => Number(b.pinned) - Number(a.pinned)) : threads;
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
