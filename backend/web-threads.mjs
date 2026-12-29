import { randomUUID } from 'node:crypto';
import { conversationId } from './conversation.mjs';
import { problem } from './http-errors.mjs';
import { messageTitle, webRequests } from './web-requests.mjs';
import { first, rows } from './storage-query.mjs';

export const webAccount = 'web-chat';
export const legacyThread = 'legacy';
export const isUuid = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(value);

export function webConversation(accountId, id) {
  const event = { platform: 'web', account: webAccount, kind: 'friend', chat: accountId };
  if (id && id !== legacyThread) event.threadId = id;
  return event;
}

export function webThreads(pool, cleanup, claims, travelDemo = false) {
  const windowFor = (account, id) => JSON.stringify(conversationId(webConversation(account, id)));
  const requests = webRequests(pool, windowFor, cleanup, claims && {
    reserve: (account, thread, id, db) => claims.reserve(webConversation(account, thread), id, db),
    release: (account, thread, id, db) => claims.release(webConversation(account, thread), id, db),
  }, travelDemo);
  const firstTurn = (account, id) => first(pool, 'SELECT question FROM conversation_turns WHERE window_key=$1 ORDER BY turn LIMIT 1',
    [windowFor(account, id)]);
  async function describe(account, id, durable = true) {
    const metadata = await requests.metadata(account, id);
    if (!metadata) return undefined;
    const turn = await firstTurn(account, id);
    const { updatedAt, pinned, status, requestId } = metadata;
    const oldTitle = turn ? messageTitle(turn.question) : null;
    const title = durable ? (metadata.title ?? oldTitle) : oldTitle;
    const base = { id, title, updatedAt };
    return durable ? { ...base, pinned, status, requestId } : base;
  }
  return {
    requests,
    describe,
    async list(account, { durable = false } = {}) {
      const records = await rows(pool, 'SELECT id FROM web_threads WHERE account_id=$1 ORDER BY updated_at DESC NULLS LAST,id', [account]);
      if (!records.some(thread => thread.id === legacyThread) && await firstTurn(account, legacyThread)) {
        records.push({ id: legacyThread });
      }
      const threads = (await Promise.all(records.map(({ id }) => describe(account, id, durable)))).filter(Boolean);
      return durable ? threads.sort((a, b) => Number(b.pinned) - Number(a.pinned)) : threads;
    },
    async create(account) {
      const id = randomUUID(), updatedAt = new Date().toISOString();
      await pool.query('INSERT INTO web_threads(account_id,id,updated_at) VALUES ($1,$2,$3)', [account, id, updatedAt]);
      return { id, title: null, updatedAt };
    },
    async resolve(account, value) {
      if (value === undefined) return legacyThread;
      if (value !== legacyThread && !isUuid(value)) throw problem(422, '会话编号无效。');
      const id = value.toLowerCase();
      if (!await requests.metadata(account, id)) throw problem(404, '未找到会话。');
      return id;
    },
    note: (account, id, db = pool) => db.query(`INSERT INTO web_threads(account_id,id,updated_at) VALUES ($1,$2,$3)
      ON CONFLICT(account_id,id) DO UPDATE SET updated_at=excluded.updated_at`, [account, id, new Date().toISOString()]),
  };
}
