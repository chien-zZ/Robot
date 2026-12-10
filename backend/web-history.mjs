export const requestFields = `r.id, r.thread_id AS threadId, r.question, r.mode, r.status,
    r.created_at AS createdAt, r.updated_at AS updatedAt`;

export const requestOutcome = `r.error, COALESCE((SELECT t.reply FROM conversation_turns t
    WHERE t.window=? AND t.web_request_id=r.id ORDER BY t.turn DESC LIMIT 1), r.display_reply) AS answer`;

// Old retained answers share the legacy turn sequence. Older requests without that anchor follow it in creation order.
function seedHistory(db, windowFor) {
  db.function('web_history_window', { deterministic: true, directOnly: true }, windowFor);
  db.exec(`
    INSERT OR IGNORE INTO web_history_order(window,kind,entry_id)
    SELECT window,kind,id FROM (
      SELECT t.window,'history' AS kind,CAST(t.turn AS TEXT) AS id,t.turn,NULL AS created,NULL AS tie
      FROM conversation_turns t
      WHERE t.web_request_id IS NULL AND CASE WHEN json_valid(t.window) THEN json_extract(t.window,'$[0]')='web' END
      UNION ALL
      SELECT web_history_window(r.account_id,r.thread_id),'request',r.id,
        (SELECT t.turn FROM conversation_turns t WHERE t.window=web_history_window(r.account_id,r.thread_id)
         AND t.web_request_id=r.id ORDER BY t.turn DESC LIMIT 1),r.created_at,r.rowid
      FROM web_requests r
    ) ORDER BY turn IS NULL,turn,created,tie;
  `);
}

function initializeHistory(db, windowFor, transaction) {
  transaction(() => {
    const initialized = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='web_history_record_turn'");
    if (initialized.get()) return;
    db.exec(`
      CREATE TABLE IF NOT EXISTS web_history_order (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, window TEXT NOT NULL, kind TEXT NOT NULL,
        entry_id TEXT NOT NULL, UNIQUE(window,kind,entry_id)
      );
      DROP TRIGGER IF EXISTS web_history_legacy_insert;
      CREATE TRIGGER web_history_record_turn AFTER INSERT ON conversation_turns
        WHEN NEW.web_request_id IS NULL AND CASE WHEN json_valid(NEW.window) THEN json_extract(NEW.window,'$[0]')='web' END
      BEGIN
        INSERT INTO web_history_order(window,kind,entry_id) VALUES (NEW.window,'history',CAST(NEW.turn AS TEXT));
      END;
      CREATE TRIGGER web_history_link_turn AFTER UPDATE OF web_request_id ON conversation_turns
        WHEN OLD.web_request_id IS NULL AND NEW.web_request_id IS NOT NULL
      BEGIN
        DELETE FROM web_history_order WHERE window=OLD.window AND kind='history' AND entry_id=CAST(OLD.turn AS TEXT);
      END;
      CREATE TRIGGER IF NOT EXISTS web_history_legacy_delete AFTER DELETE ON conversation_turns
      BEGIN
        DELETE FROM web_history_order WHERE window=OLD.window AND kind='history' AND entry_id=CAST(OLD.turn AS TEXT);
      END;
    `);
    seedHistory(db, windowFor);
  });
}

export function webHistory(db, windowFor, transaction) {
  initializeHistory(db, windowFor, transaction);
  const insert = db.prepare("INSERT INTO web_history_order(window,kind,entry_id) VALUES (?,'request',?)");
  const legacy = db.prepare(`SELECT t.question,t.reply,o.seq FROM conversation_turns t LEFT JOIN web_history_order o
    ON o.window=t.window AND o.kind='history' AND o.entry_id=CAST(t.turn AS TEXT)
    WHERE t.window=? AND t.web_request_id IS NULL ORDER BY t.turn DESC LIMIT 256`);
  const requests = db.prepare(`SELECT ${requestFields}, ${requestOutcome}, o.seq FROM web_requests r LEFT JOIN web_history_order o
    ON o.window=? AND o.kind='request' AND o.entry_id=r.id
    WHERE r.account_id=? AND r.thread_id=? ORDER BY r.created_at,r.rowid`);
  return {
    admit: (account, thread, id) => insert.run(windowFor(account, thread), id),
    read(account, thread) {
      const window = windowFor(account, thread);
      const entries = [];
      const history = legacy.all(window).reverse().map(({ seq, ...turn }, index) => {
        entries.push({ seq, entry: { kind: 'history', index } });
        return turn;
      });
      const saved = requests.all(window, window, account, thread).map(({ seq, ...request }) => {
        entries.push({ seq, entry: { kind: 'request', id: request.id } });
        return request;
      });
      const order = entries.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0)).map(({ entry }) => entry);
      return { history, requests: saved, order };
    },
  };
}
