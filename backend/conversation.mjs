import { createHash } from 'node:crypto';
import { buildContext } from './memory-context.mjs';
import { preferenceStore } from './preferences.mjs';
import { first, rows, withTransaction } from './storage-query.mjs';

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

export function conversationMemory(pool) {
  const profiles = preferenceStore(pool);
  const pending = new Map();

  function inOrder(window, work) {
    const previous = pending.get(window) ?? Promise.resolve();
    const next = previous.then(work, work);
    pending.set(window, next);
    return next.finally(() => {
      if (pending.get(window) === next) pending.delete(window);
    });
  }

  async function history(window, question = '', member = '', prefs = [], replaced = null) {
    const topics = prefs.map(p => p.topic);
    const recent = await rows(pool, `SELECT turn,question,reply FROM conversation_turns t WHERE window_key=$1
      AND NOT EXISTS (SELECT 1 FROM preference_turns p WHERE p.turn=t.turn AND (p.member<>$2 OR NOT p.topic=ANY($3::text[])))
      AND turn IS DISTINCT FROM $4 ORDER BY turn DESC LIMIT $5`, [window, member, topics, replaced, retainedTurns]);
    const context = buildContext(recent.reverse(), question);
    if (prefs.length) context.unshift({ role: 'user', content: '当前发言人在本窗口明确保存的长期偏好：' + JSON.stringify(prefs) });
    return context;
  }

  function remember(window, question, reply, member = '', prefs = [], { replaced, beforeSave, saved, requestId } = {}) {
    return withTransaction(pool, async db => {
      await beforeSave?.(db);
      await lockWindow(db, window);
      if (replaced != null) await db.query('DELETE FROM conversation_turns WHERE window_key=$1 AND turn=$2', [window, replaced]);
      const { turn } = await first(db, `INSERT INTO conversation_turns(window_key,question,reply,web_request_id)
        VALUES ($1,$2,$3,$4) RETURNING turn`, [window, question, reply, requestId]);
      await profiles.tag(db, turn, member, prefs);
      await db.query(`DELETE FROM conversation_turns WHERE window_key=$1 AND turn <= (
        SELECT turn FROM conversation_turns WHERE window_key=$1 ORDER BY turn DESC LIMIT 1 OFFSET $2)`, [window, retainedTurns]);
      await saved?.(turn, db);
      return turn;
    });
  }

  function clear(window, cleanup) {
    return withTransaction(pool, async db => {
      await lockWindow(db, window);
      await cleanup?.(db);
      await db.query('DELETE FROM conversation_turns WHERE window_key=$1', [window]);
      await db.query('DELETE FROM preferences WHERE window_key=$1', [window]);
    });
  }

  return { inOrder, history, remember, clear, profiles,
    drain: () => Promise.allSettled(pending.values()),
    async transcript(window) {
      return (await rows(pool, `SELECT question,reply FROM conversation_turns WHERE window_key=$1
        ORDER BY turn DESC LIMIT $2`, [window, retainedTurns])).reverse();
    },
    async ownRecent(window, prefix, replaced = null) {
      return (await rows(pool, `SELECT substr(question,length($2)+1) AS text FROM conversation_turns
        WHERE window_key=$1 AND left(question,length($2))=$2 AND turn IS DISTINCT FROM $3 ORDER BY turn DESC LIMIT 2`,
      [window, prefix, replaced])).map(row => row.text);
    },
    applyPreference: (window, ...args) => withTransaction(pool, async db => {
      await lockWindow(db, window);
      return profiles.apply(db, window, ...args);
    }),
  };
}

function lockWindow(db, window) {
  return db.query('SELECT pg_advisory_xact_lock(4411082, hashtext($1))', [window]);
}
