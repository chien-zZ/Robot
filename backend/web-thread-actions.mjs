import { problem } from './http-errors.mjs';
import { first } from './storage-query.mjs';
import { travelDraftMode } from './travel-demo.mjs';

export function webThreadActions({ owned, transaction, windowFor, cleanup, running, travelDemo }) {
  return {
    pin(account, id, pinned) {
      return transaction(account, async db => {
        await owned(account, id, db);
        if (typeof pinned !== 'boolean') throw problem(422, '置顶状态无效。');
        await db.query(`INSERT INTO web_threads(account_id,id,pinned) VALUES ($1,$2,$3)
          ON CONFLICT(account_id,id) DO UPDATE SET pinned=excluded.pinned`, [account, id, pinned]);
      });
    },
    remove(account, id, confirmed) {
      return transaction(account, async db => {
        await owned(account, id, db);
        if (confirmed !== true) throw problem(422, '删除会话需要确认。');
        if (await running(account, id, db)) throw problem(409, '会话正在生成，请先停止回答。');
        if (!travelDemo && await first(db, `SELECT 1 FROM web_requests WHERE account_id=$1 AND thread_id=$2
          AND (mode=$3 OR travel_request_id IS NOT NULL) LIMIT 1`, [account, id, travelDraftMode])) {
          throw problem(409, '差旅演示关闭期间保留关联会话。');
        }
        const window = windowFor(account, id);
        await db.query('INSERT INTO web_request_deleted SELECT account_id,id FROM web_requests WHERE account_id=$1 AND thread_id=$2',
          [account, id]);
        await db.query('DELETE FROM web_threads WHERE account_id=$1 AND id=$2', [account, id]);
        await db.query('DELETE FROM conversation_turns WHERE window_key=$1', [window]);
        await db.query('DELETE FROM preferences WHERE window_key=$1', [window]);
        await cleanup?.(window, db);
        return { threadId: id };
      });
    },
  };
}
