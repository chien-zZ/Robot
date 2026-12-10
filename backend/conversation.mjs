import { createHash } from 'node:crypto';
import { buildContext } from './memory-context.mjs';
import { preferenceStore } from './preferences.mjs';

const retainedTurns = 256;

export function conversationId({ platform, account, kind, chat, threadId }) {
  const id = [platform, account, kind, chat];
  if (platform === 'web' && threadId) id.push(threadId);
  return id;
}

export function speakerPrefix(event, window) {
  if (event.kind !== 'group') return '';
  const member = createHash('sha256').update(JSON.stringify([window, event.sender])).digest('hex').slice(0, 16);
  return `[群成员 ${member}] `;
}

export function userText(event, window) {
  return speakerPrefix(event, window) + (event.text || '在群里提到了你。');
}

export function conversationMemory(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_turns (
      turn INTEGER PRIMARY KEY, window TEXT NOT NULL, question TEXT NOT NULL, reply TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS conversation_recent ON conversation_turns(window, turn);
  `);
  const profiles = preferenceStore(db);
  const transcript = db.prepare('SELECT question, reply FROM conversation_turns WHERE window=? ORDER BY turn DESC LIMIT ?');
  const recent = db.prepare(`SELECT turn, question, reply FROM conversation_turns t WHERE window=?
    AND NOT EXISTS (SELECT 1 FROM preference_turns p WHERE p.turn=t.turn AND (p.member<>? OR p.topic NOT IN (SELECT value FROM json_each(?))))
    AND turn IS NOT ? ORDER BY turn DESC LIMIT ?`);
  const own = db.prepare(`SELECT substr(question,length(?)+1) AS text FROM conversation_turns
    WHERE window=? AND substr(question,1,length(?))=? AND turn IS NOT ? ORDER BY turn DESC LIMIT 2`);
  const remove = db.prepare('DELETE FROM conversation_turns WHERE window=? AND turn=?');
  const insert = db.prepare('INSERT INTO conversation_turns(window, question, reply) VALUES (?, ?, ?)');
  const prune = db.prepare(`
    DELETE FROM conversation_turns WHERE window=? AND turn <= (
      SELECT turn FROM conversation_turns WHERE window=? ORDER BY turn DESC LIMIT 1 OFFSET ?
    )
  `);
  const pending = new Map();

  function inOrder(window, work) {
    const previous = pending.get(window) ?? Promise.resolve();
    const next = previous.then(work, work);
    pending.set(window, next);
    return next.finally(() => {
      if (pending.get(window) === next) pending.delete(window);
    });
  }

  function history(window, question = '', member = '', prefs = [], replaced = null) {
    const topics = JSON.stringify(prefs.map(p => p.topic));
    const history = buildContext(recent.all(window, member, topics, replaced, retainedTurns).reverse(), question);
    if (prefs.length) history.unshift({ role: 'user', content: '当前发言人在本窗口明确保存的长期偏好：' + JSON.stringify(prefs) });
    return history;
  }

  function transaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = work();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function remember(window, question, reply, member = '', prefs = [], { replaced, saved } = {}) {
    return transaction(() => {
      if (replaced != null) remove.run(window, replaced);
      const turn = insert.run(window, question, reply).lastInsertRowid;
      profiles.tag(turn, member, prefs);
      prune.run(window, window, retainedTurns);
      saved?.(turn);
      return turn;
    });
  }

  function clear(window) {
    transaction(() => {
      db.prepare('DELETE FROM conversation_turns WHERE window=?').run(window);
      db.prepare('DELETE FROM preferences WHERE window=?').run(window);
    });
  }

  return { inOrder, history, remember, clear, profiles,
    drain: () => Promise.allSettled(pending.values()),
    transcript: window => transcript.all(window, retainedTurns).reverse(),
    ownRecent: (window, prefix, replaced = null) => own.all(prefix, window, prefix, prefix, replaced).map(row => row.text),
    applyPreference: (...args) => transaction(() => profiles.apply(...args)),
  };
}
