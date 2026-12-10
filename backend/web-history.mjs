import { rows, withTransaction } from './storage-query.mjs';

export const requestFields = `r.id, r.thread_id AS "threadId", r.question, r.mode, r.status,
    r.created_at AS "createdAt", r.updated_at AS "updatedAt"`;

export const requestOutcome = `r.error, COALESCE((SELECT t.reply FROM conversation_turns t
    WHERE t.window_key=$1 AND t.web_request_id=r.id), r.display_reply) AS answer`;

export function webHistory(pool, windowFor) {
  return {
    read(account, thread) {
      return withTransaction(pool, async db => {
        await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const window = windowFor(account, thread);
        const turns = await rows(db, `SELECT turn AS seq,question,reply FROM conversation_turns
          WHERE window_key=$1 AND web_request_id IS NULL ORDER BY turn DESC LIMIT 256`, [window]);
        const requests = await rows(db, `SELECT ${requestFields}, ${requestOutcome}, r.seq FROM web_requests r
          WHERE r.account_id=$2 AND r.thread_id=$3 ORDER BY r.seq`, [window, account, thread]);
        const entries = [];
        const history = turns.reverse().map(({ seq, ...turn }, index) => {
          entries.push({ seq, entry: { kind: 'history', index } });
          return turn;
        });
        const saved = requests.map(({ seq, ...request }) => {
          entries.push({ seq, entry: { kind: 'request', id: request.id } });
          return request;
        });
        const order = entries.sort((a, b) => a.seq - b.seq).map(({ entry }) => entry);
        return { history, requests: saved, order };
      });
    },
  };
}
