import { randomUUID } from 'node:crypto';
import { problem } from './http-errors.mjs';
import { requestFields, requestOutcome, webHistory } from './web-history.mjs';
import { webThreadActions } from './web-thread-actions.mjs';

const uuid = value => typeof value === 'string'
  && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(value);
const terminal = new Set(['completed', 'failed', 'cancelled', 'interrupted']);
const retryable = new Set(['failed', 'cancelled', 'interrupted']);

export const legacyTitle = question => [...question.replace(/\s+/gu, ' ').trim()].slice(0, 60).join('');

export function topicTitle(question) {
  const topics = [
    [/住宿/u, '住宿'], [/交通|高铁|机票/u, '交通'], [/差旅|出差/u, '出差'],
    [/报销/u, '报销'], [/请假|休假|年假/u, '休假'], [/工资|薪酬/u, '薪酬'],
  ];
  const words = topics.filter(([pattern]) => pattern.test(question)).map(([, word]) => word);
  if (words.includes('住宿') && words.includes('报销')) return '出差住宿报销标准';
  if (/提醒/u.test(question) && /提交.*周报|周报.*提交/u.test(question)) return '周报提交提醒';
  if (/电子客票/u.test(question) && /报销/u.test(question) && /材料|凭证|票据/u.test(question)) return '电子客票报销材料';
  return words.length ? `${words.slice(0, 3).join('')}咨询` : '新话题';
}

function initializeRequests(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS web_thread_topics (
      account_id TEXT NOT NULL, thread_id TEXT NOT NULL, title TEXT NOT NULL,
      PRIMARY KEY (account_id, thread_id)
    );
    CREATE TABLE IF NOT EXISTS web_requests (
      account_id TEXT NOT NULL, id TEXT NOT NULL, thread_id TEXT NOT NULL,
      question TEXT NOT NULL, mode TEXT,
      status TEXT NOT NULL CHECK(status IN ('running','completed','failed','cancelled','interrupted')),
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY (account_id, id)
    );
    CREATE TABLE IF NOT EXISTS web_request_deleted (
      account_id TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (account_id, id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS web_request_running
      ON web_requests(account_id, thread_id) WHERE status='running';
  `);
  addColumn('web_threads', 'pinned', 'INTEGER NOT NULL DEFAULT 0');
  addColumn('web_requests', 'display_reply', 'TEXT');
  addColumn('web_requests', 'error', 'TEXT');
  addColumn('web_requests', 'attempt', 'INTEGER NOT NULL DEFAULT 1');
  addColumn('conversation_turns', 'web_request_id', 'TEXT');
  function addColumn(table, column, declaration) {
    const names = db.prepare(`PRAGMA table_info(${table})`).all();
    if (!names.some(item => item.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${declaration}`);
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS web_turn_request ON conversation_turns(window, web_request_id) WHERE web_request_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS web_requests_thread ON web_requests(account_id, thread_id, created_at);
  `);
}

function requestAdmission(db, { get, deleted, owned, running, touch, transaction, windowFor, order, reserve }) {
  const insertThread = db.prepare('INSERT INTO web_threads(account_id,id,updated_at) VALUES (?,?,?)');
  const insertTopic = db.prepare('INSERT OR IGNORE INTO web_thread_topics VALUES (?,?,?)');
  const insert = db.prepare(`INSERT INTO web_requests (account_id,id,thread_id,question,mode,status,created_at,updated_at)
    VALUES (?,?,?,?,?,'running',?,?)`);
  const first = db.prepare('SELECT question FROM conversation_turns WHERE window=? ORDER BY turn LIMIT 1');

  return function admit(accountId, { requestId, threadId, question, mode } = {}, guard = () => {}) {
    if (typeof accountId !== 'string' || !accountId || !uuid(requestId)
      || typeof question !== 'string' || !question.trim() || question.length > 500
      || (mode !== undefined && !['model', 'knowledge'].includes(mode))
      || (threadId !== undefined && threadId !== 'legacy' && !uuid(threadId))) {
      throw problem(422, '请求参数无效。');
    }
    const id = requestId.toLowerCase();
    const content = question.trim();
    const target = threadId?.toLowerCase();
    return transaction(() => {
      const existing = get.get(accountId, id);
      if (existing) {
        if (existing.question !== content || existing.mode !== (mode ?? null)
          || (target !== undefined && target !== existing.threadId)) throw problem(409, '请求编号已使用。');
        return { accepted: false, request: existing };
      }
      if (deleted.get(accountId, id)) throw problem(409, '请求编号已使用。');
      const idForThread = target ?? randomUUID();
      const now = new Date().toISOString();
      if (target !== undefined) owned(accountId, target);
      if (running.get(accountId, idForThread)) throw problem(409, '上一条消息正在生成，请等待回答。');
      guard(idForThread);
      reserve(accountId, idForThread, id);
      if (target === undefined) insertThread.run(accountId, idForThread, now);
      const previous = first.get(windowFor(accountId, idForThread));
      insertTopic.run(accountId, idForThread, previous ? legacyTitle(previous.question) : topicTitle(content));
      insert.run(accountId, id, idForThread, content, mode ?? null, now, now);
      order.admit(accountId, idForThread, id);
      touch.run(now, accountId, idForThread);
      return { accepted: true, request: get.get(accountId, id) };
    });
  };
}

function requestStateChanges(db, { request, running, touch, transaction, windowFor, reserve, release }) {
  const activeForAccount = db.prepare(`SELECT ${requestFields} FROM web_requests r WHERE r.account_id=? AND r.status='running'`);
  const activeAll = db.prepare(`SELECT r.account_id AS accountId, ${requestFields} FROM web_requests r WHERE r.status='running'`);
  const linkTurn = db.prepare('UPDATE conversation_turns SET web_request_id=? WHERE window=? AND turn=?');
  const update = db.prepare(`UPDATE web_requests SET status=?, updated_at=?, error=?, display_reply=?
    WHERE account_id=? AND id=? AND status='running'`);
  const restart = db.prepare(`UPDATE web_requests SET status='running', updated_at=?, error=NULL, attempt=attempt+1
    WHERE account_id=? AND id=?`);
  return {
    start(accountId, requestId, attempt, guard) {
      return transaction(() => {
        const current = request(accountId, requestId);
        if (current.status === 'running') return { started: false, request: current };
        if (!retryable.has(current.status)) throw problem(409, '请求已完成。');
        if (current.attempt !== attempt) throw problem(409, '请求状态已变化，请刷新后重试。');
        if (running.get(accountId, current.threadId)) throw problem(409, '上一条消息正在生成，请等待回答。');
        const now = new Date().toISOString();
        guard?.(current.threadId);
        reserve(accountId, current.threadId, current.id);
        restart.run(now, accountId, current.id);
        touch.run(now, accountId, current.threadId);
        return { started: true, request: request(accountId, requestId) };
      });
    },
    completeSaved(accountId, requestId, threadId, turn) {
      const now = new Date().toISOString();
      if (!linkTurn.run(requestId, windowFor(accountId, threadId), turn).changes
        || !update.run('completed', now, null, null, accountId, requestId).changes) {
        throw problem(409, '请求已结束。');
      }
      touch.run(now, accountId, threadId);
    },
    finish(accountId, requestId, status, { error = null, answer = null } = {}) {
      if (!terminal.has(status)) throw problem(422, '请求状态无效。');
      return transaction(() => {
        const current = request(accountId, requestId);
        if (current.status !== 'running' && current.status !== status) throw problem(409, '请求已结束。');
        const now = new Date().toISOString();
        if (update.run(status, now, error, answer, accountId, current.id).changes) {
          if (status !== 'completed') release?.(accountId, current.threadId, current.id);
          touch.run(now, accountId, current.threadId);
        }
        return request(accountId, requestId);
      });
    },
    interruptRunning(accountId) {
      return transaction(() => {
        const active = accountId === undefined
          ? activeAll.all()
          : activeForAccount.all(accountId);
        const now = new Date().toISOString();
        for (const item of active) {
          const owner = item.accountId ?? accountId;
          update.run('interrupted', now, null, null, owner, item.id);
          touch.run(now, owner, item.threadId);
          release?.(owner, item.threadId, item.id);
        }
        return accountId === undefined ? active : active.length;
      });
    },
  };
}

function threadQueries(db, windowFor) {
  const thread = db.prepare('SELECT id, updated_at AS updatedAt, pinned FROM web_threads WHERE account_id=? AND id=?');
  const legacy = db.prepare('SELECT 1 FROM conversation_turns WHERE window=? LIMIT 1');
  const latest = db.prepare(`SELECT id,status FROM web_requests WHERE account_id=? AND thread_id=?
    ORDER BY status='running' DESC, updated_at DESC, rowid DESC LIMIT 1`);
  const topic = db.prepare('SELECT title FROM web_thread_topics WHERE account_id=? AND thread_id=?');

  function owned(accountId, threadId) {
    if (!thread.get(accountId, threadId)
      && !(threadId === 'legacy' && legacy.get(windowFor(accountId, threadId)))) {
      throw problem(404, '未找到会话。');
    }
  }

  function metadata(accountId, threadId, pinned) {
    const row = thread.get(accountId, threadId);
    const legacyThread = threadId === 'legacy' && legacy.get(windowFor(accountId, threadId));
    if (!row && !legacyThread) return undefined;
    const current = latest.get(accountId, threadId);
    return {
      id: threadId,
      title: topic.get(accountId, threadId)?.title ?? null,
      updatedAt: row?.updatedAt ?? null,
      pinned: pinned(accountId, threadId, row?.pinned),
      status: current?.status ?? null,
      requestId: current?.id ?? null,
    };
  }

  return { owned, metadata, title: (accountId, threadId) => topic.get(accountId, threadId)?.title ?? null };
}

export function webRequests(db, windowFor, cleanup, claims) {
  initializeRequests(db);
  const select = `SELECT ${requestFields} FROM web_requests r`;
  const get = db.prepare(`SELECT ${requestFields}, r.attempt FROM web_requests r WHERE r.account_id=? AND r.id=?`);
  const history = db.prepare(`${select} WHERE r.account_id=? AND r.thread_id=? ORDER BY r.created_at,r.rowid`);
  const outcome = db.prepare(`SELECT ${requestOutcome} FROM web_requests r WHERE r.account_id=? AND r.id=?`);
  const running = db.prepare("SELECT 1 FROM web_requests WHERE account_id=? AND thread_id=? AND status='running'");
  const touch = db.prepare('UPDATE web_threads SET updated_at=? WHERE account_id=? AND id=?');
  const deleted = db.prepare('SELECT 1 FROM web_request_deleted WHERE account_id=? AND id=?');
  const queries = threadQueries(db, windowFor);
  const { owned } = queries;
  const order = webHistory(db, windowFor, transaction);
  const actions = webThreadActions(db, { owned, transaction, windowFor, cleanup, running });
  const describe = (accountId, threadId) => queries.metadata(accountId, threadId, actions.pinned);
  const admit = requestAdmission(db, { get, deleted, owned, running, touch, transaction, windowFor, order, reserve });

  function reserve(accountId, threadId, id) {
    if (claims && !claims.reserve(accountId, threadId, id)) throw problem(409, '此消息已提交。');
  }

  function transaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function request(accountId, requestId) {
    const result = get.get(accountId, requestId?.toLowerCase());
    if (!result) throw problem(404, '未找到请求。');
    return result;
  }

  return {
    ...requestStateChanges(db, { request, running, touch, transaction, windowFor, reserve, release: claims?.release }),
    admit,
    get: request,
    lookup: (accountId, id) => get.get(accountId, id.toLowerCase()),
    metadata: describe,
    outcome(accountId, item) {
      return outcome.get(windowFor(accountId, item.threadId), accountId, item.id);
    },
    running: (accountId, threadId) => Boolean(running.get(accountId, threadId)),
    history(accountId, threadId) {
      owned(accountId, threadId);
      return history.all(accountId, threadId);
    },
    transcript(accountId, threadId) {
      owned(accountId, threadId);
      return order.read(accountId, threadId);
    },
    title(accountId, threadId) {
      owned(accountId, threadId);
      return queries.title(accountId, threadId);
    },
    pin(accountId, threadId, pinned) {
      actions.pin(accountId, threadId, pinned);
      return describe(accountId, threadId);
    },
    remove: actions.remove,
  };
}
