import { problem } from './http-errors.mjs';

export function webThreadActions(db, { owned, transaction, windowFor, cleanup, running }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS web_legacy_pins (account_id TEXT PRIMARY KEY,pinned INTEGER NOT NULL);
    CREATE TRIGGER IF NOT EXISTS web_legacy_pin_materialize AFTER INSERT ON web_threads
      WHEN NEW.id='legacy' AND EXISTS (SELECT 1 FROM web_legacy_pins WHERE account_id=NEW.account_id)
    BEGIN
      UPDATE web_threads SET pinned=(SELECT pinned FROM web_legacy_pins WHERE account_id=NEW.account_id)
        WHERE account_id=NEW.account_id AND id=NEW.id;
      DELETE FROM web_legacy_pins WHERE account_id=NEW.account_id;
    END;
  `);
  const legacyPin = db.prepare('SELECT pinned FROM web_legacy_pins WHERE account_id=?');
  const pinLegacy = db.prepare(`INSERT INTO web_legacy_pins VALUES (?,?)
    ON CONFLICT(account_id) DO UPDATE SET pinned=excluded.pinned`);
  const pinThread = db.prepare('UPDATE web_threads SET pinned=? WHERE account_id=? AND id=?');
  const tombstones = db.prepare(`INSERT INTO web_request_deleted
    SELECT account_id,id FROM web_requests WHERE account_id=? AND thread_id=?`);
  const deletions = [
    ['web_requests', 'account_id=? AND thread_id=?'], ['web_thread_topics', 'account_id=? AND thread_id=?'],
    ['web_threads', 'account_id=? AND id=?'],
  ].map(([table, where]) => db.prepare(`DELETE FROM ${table} WHERE ${where}`));
  const scoped = ['conversation_turns', 'preferences', 'web_history_order'].map(table => db.prepare(`DELETE FROM ${table} WHERE window=?`));
  const deletePin = db.prepare('DELETE FROM web_legacy_pins WHERE account_id=?');
  return {
    pinned: (account, id, stored) => Boolean(stored ?? (id === 'legacy' && legacyPin.get(account)?.pinned)),
    pin(account, id, pinned) {
      return transaction(() => {
        owned(account, id);
        if (typeof pinned !== 'boolean') throw problem(422, '置顶状态无效。');
        if (!pinThread.run(Number(pinned), account, id).changes && id === 'legacy') {
          pinLegacy.run(account, Number(pinned));
        }
      });
    },
    remove(account, id, confirmed) {
      return transaction(() => {
        owned(account, id);
        if (confirmed !== true) throw problem(422, '删除会话需要确认。');
        if (running.get(account, id)) throw problem(409, '会话正在生成，请先停止回答。');
        const window = windowFor(account, id);
        tombstones.run(account, id);
        for (const statement of deletions) statement.run(account, id);
        for (const statement of scoped) statement.run(window);
        if (id === 'legacy') deletePin.run(account);
        cleanup?.(window);
        return { threadId: id };
      });
    },
  };
}
