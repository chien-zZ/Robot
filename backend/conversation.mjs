import { projectKnowledgeHistory } from './knowledge-history.mjs';
import { createHash } from 'node:crypto';
import { buildContext, memoryNote } from './memory-context.mjs';
import { preferenceStore } from './preferences.mjs';
import { first, rows, withTransaction } from './storage-query.mjs';
import { travelDraftMode } from './travel-demo.mjs';

const retainedTurns = 256;

function excludeTravelTurns(params, scope) {
  if (!scope) return '';
  const account = params.push(scope.accountId);
  const thread = params.push(scope.threadId);
  const mode = params.push(travelDraftMode);
  return `AND NOT EXISTS (SELECT 1 FROM web_requests r
    WHERE r.account_id=$${account} AND r.thread_id=$${thread} AND r.id=t.web_request_id
      AND (r.mode=$${mode} OR r.travel_request_id IS NOT NULL))`;
}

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

async function transcript(pool, window) {
  const turns = await rows(pool, `SELECT question,reply,knowledge_sources FROM conversation_turns WHERE window_key=$1
    ORDER BY turn DESC LIMIT $2`, [window, retainedTurns]);
  return projectKnowledgeHistory(pool, window, turns.reverse());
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

  async function history(window, question = '', member = '', prefs = [], replaced = null, ordinaryScope, db = pool, session) {
    const topics = prefs.map(p => p.topic);
    const params = [window, member, topics, replaced, retainedTurns];
    const excludeTravel = excludeTravelTurns(params, ordinaryScope);
    const recent = await rows(db, `SELECT turn,question,reply,knowledge_sources FROM conversation_turns t WHERE window_key=$1
      AND NOT EXISTS (SELECT 1 FROM preference_turns p WHERE p.turn=t.turn AND (p.member<>$2 OR NOT p.topic=ANY($3::text[])))
      AND turn IS DISTINCT FROM $4 ${excludeTravel} ORDER BY turn DESC LIMIT $5`, params);
    const current = await projectKnowledgeHistory(db, window, recent, { pool, session });
    const context = buildContext(current.reverse(), question);
    if (prefs.length) context.unshift(memoryNote('当前发言人在本窗口明确保存的长期偏好：' + JSON.stringify(prefs)));
    return context;
  }

  function remember(window, question, reply, member = '', prefs = [], options = {}) {
    const { replaced, beforeSave, beforeWrite, saved, requestId, knowledgeSources } = options;
    return withTransaction(pool, async db => {
      await beforeSave?.(db);
      await lockWindow(db, window);
      await beforeWrite?.(db);
      if (replaced != null) await db.query('DELETE FROM conversation_turns WHERE window_key=$1 AND turn=$2', [window, replaced]);
      const { turn } = await first(db, `INSERT INTO conversation_turns(window_key,question,reply,web_request_id,knowledge_sources)
        VALUES ($1,$2,$3,$4,$5) RETURNING turn`, [window, question, reply, requestId, knowledgeSources]);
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

  function applyPreference(window, member, _prefix, source, action, { db, signal, beforeApply } = {}) {
    const apply = async connection => {
      await lockWindow(connection, window);
      signal?.throwIfAborted();
      const afterCommit = await beforeApply?.(connection);
      signal?.throwIfAborted();
      await profiles.apply(connection, window, member, source, action);
      return afterCommit;
    };
    return db ? apply(db) : withTransaction(pool, apply);
  }

  function recentTurns(window, prefix, replaced = null, ordinaryScope, db = pool) {
    const params = [window, prefix, replaced];
    const excludeTravel = excludeTravelTurns(params, ordinaryScope);
    return rows(db, `SELECT turn,substr(question,length($2)+1) AS text FROM conversation_turns t
      WHERE window_key=$1 AND left(question,length($2))=$2 AND turn IS DISTINCT FROM $3
      ${excludeTravel} ORDER BY turn DESC LIMIT 2`, params);
  }

  return { inOrder, history, remember, clear, profiles, recentTurns,
    drain: () => Promise.allSettled(pending.values()),
    transcript: window => transcript(pool, window),
    async ownRecent(...args) {
      return (await recentTurns(...args)).map(row => row.text);
    },
    applyPreference,
  };
}

function lockWindow(db, window) {
  return db.query('SELECT pg_advisory_xact_lock(4411082, hashtext($1))', [window]);
}
