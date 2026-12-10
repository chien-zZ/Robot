import { randomUUID } from 'node:crypto';
import { problem } from './http-errors.mjs';
import { requestFields, requestOutcome, webHistory } from './web-history.mjs';
import { webThreadActions } from './web-thread-actions.mjs';
import { first, rows, withTransaction } from './storage-query.mjs';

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

function requestAdmission({ lookup, owned, running, transaction, windowFor, reserve }) {
  return async function admit(accountId, { requestId, threadId, question, mode } = {}, guard = () => {}, check = () => {}) {
    if (typeof accountId !== 'string' || !accountId || !uuid(requestId)
      || typeof question !== 'string' || !question.trim() || question.length > 500
      || (mode !== undefined && !['model', 'knowledge'].includes(mode))
      || (threadId !== undefined && threadId !== 'legacy' && !uuid(threadId))) {
      throw problem(422, '请求参数无效。');
    }
    const id = requestId.toLowerCase();
    const content = question.trim();
    const target = threadId?.toLowerCase();
    return transaction(accountId, async db => {
      const existing = await lookup(accountId, id, db);
      if (existing) {
        if (existing.question !== content || existing.mode !== (mode ?? null)
          || (target !== undefined && target !== existing.threadId)) throw problem(409, '请求编号已使用。');
        return { accepted: false, request: existing };
      }
      if (await first(db, 'SELECT 1 FROM web_request_deleted WHERE account_id=$1 AND id=$2', [accountId, id])) {
        throw problem(409, '请求编号已使用。');
      }
      const thread = target ?? randomUUID();
      const now = new Date().toISOString();
      if (target !== undefined) await owned(accountId, target, db);
      if (await running(accountId, thread, db)) throw problem(409, '上一条消息正在生成，请等待回答。');
      guard(thread);
      await reserve(db, accountId, thread, id);
      const prior = await first(db, 'SELECT question FROM conversation_turns WHERE window_key=$1 ORDER BY turn LIMIT 1',
        [windowFor(accountId, thread)]);
      const title = prior ? legacyTitle(prior.question) : topicTitle(content);
      await db.query(`INSERT INTO web_threads(account_id,id,updated_at,title) VALUES ($1,$2,$3,$4)
        ON CONFLICT(account_id,id) DO UPDATE SET updated_at=excluded.updated_at,title=COALESCE(web_threads.title,excluded.title)`,
      [accountId, thread, now, title]);
      await db.query(`INSERT INTO web_requests(account_id,id,thread_id,question,mode,status,created_at,updated_at)
        VALUES ($1,$2,$3,$4,$5,'running',$6,$6)`, [accountId, id, thread, content, mode ?? null, now]);
      const request = await lookup(accountId, id, db);
      check();
      return { accepted: true, request };
    });
  };
}

const touch = (db, account, thread, now) => db.query('UPDATE web_threads SET updated_at=$3 WHERE account_id=$1 AND id=$2',
  [account, thread, now]);

function update(db, account, id, status, now, error = null, answer = null) {
  return db.query(`UPDATE web_requests SET status=$3, updated_at=$4, error=$5, display_reply=$6
    WHERE account_id=$1 AND id=$2 AND status='running'`, [account, id, status, now, error, answer]);
}

function requestStateChanges(pool, { request, running, transaction, reserve, release }) {
  return {
    start(account, id, attempt, guard, check) {
      return transaction(account, async db => {
        const current = await request(account, id, db);
        if (current.status === 'running') return { started: false, request: current };
        if (!retryable.has(current.status)) throw problem(409, '请求已完成。');
        if (current.attempt !== attempt) throw problem(409, '请求状态已变化，请刷新后重试。');
        if (await running(account, current.threadId, db)) throw problem(409, '上一条消息正在生成，请等待回答。');
        const now = new Date().toISOString();
        guard?.(current.threadId);
        await reserve(db, account, current.threadId, current.id);
        await db.query(`UPDATE web_requests SET status='running', updated_at=$3, error=NULL, attempt=attempt+1
          WHERE account_id=$1 AND id=$2`, [account, current.id, now]);
        await touch(db, account, current.threadId, now);
        const next = await request(account, id, db);
        check?.();
        return { started: true, request: next };
      });
    },
    async guardSave(account, id, attempt, db) {
      await lockWebAccount(db, account);
      const current = await request(account, id, db);
      if (current.status !== 'running' || current.attempt !== attempt) throw problem(409, '请求已结束。');
    },
    async completeSaved(account, id, thread, turn, db) {
      const now = new Date().toISOString();
      const saved = await first(db, 'SELECT web_request_id FROM conversation_turns WHERE turn=$1', [turn]);
      if (saved?.web_request_id !== id || !(await update(db, account, id, 'completed', now)).rowCount) {
        throw problem(409, '请求已结束。');
      }
      await touch(db, account, thread, now);
    },
    finish(account, id, status, { error = null, answer = null, attempt } = {}) {
      if (!terminal.has(status)) throw problem(422, '请求状态无效。');
      return transaction(account, async db => {
        const current = await request(account, id, db);
        if (attempt !== undefined && current.attempt !== attempt) return current;
        if (current.status !== 'running' && current.status !== status) throw problem(409, '请求已结束。');
        const now = new Date().toISOString();
        if ((await update(db, account, current.id, status, now, error, answer)).rowCount) {
          if (status !== 'completed') await release?.(account, current.threadId, current.id, db);
          await touch(db, account, current.threadId, now);
        }
        return request(account, id, db);
      });
    },
    async interruptRunning(accountId) {
      const accounts = accountId === undefined
        ? await rows(pool, "SELECT DISTINCT account_id FROM web_requests WHERE status='running'")
        : [{ account_id: accountId }];
      const interrupted = [];
      for (const { account_id: account } of accounts) {
        await transaction(account, async db => {
          const active = await rows(db, `SELECT ${requestFields} FROM web_requests r WHERE account_id=$1 AND status='running' FOR UPDATE`,
            [account]);
          const now = new Date().toISOString();
          for (const item of active) {
            await update(db, account, item.id, 'interrupted', now);
            await touch(db, account, item.threadId, now);
            await release?.(account, item.threadId, item.id, db);
            interrupted.push({ ...item, accountId: account });
          }
        });
      }
      return accountId === undefined ? interrupted : interrupted.length;
    },
  };
}

function threadQueries(pool, windowFor) {
  const thread = (account, id, db) => first(db, `SELECT id, updated_at AS "updatedAt", pinned, title
    FROM web_threads WHERE account_id=$1 AND id=$2`, [account, id]);
  const legacy = (account, id, db) => id === 'legacy'
    && first(db, 'SELECT 1 FROM conversation_turns WHERE window_key=$1 LIMIT 1', [windowFor(account, id)]);

  async function owned(account, id, db = pool) {
    if (!await thread(account, id, db) && !await legacy(account, id, db)) throw problem(404, '未找到会话。');
  }

  async function metadata(account, id) {
    const row = await thread(account, id, pool);
    if (!row && !await legacy(account, id, pool)) return undefined;
    const current = await first(pool, `SELECT id,status FROM web_requests WHERE account_id=$1 AND thread_id=$2
      ORDER BY status='running' DESC, updated_at DESC, seq DESC LIMIT 1`, [account, id]);
    return { id, title: row?.title ?? null, updatedAt: row?.updatedAt ?? null, pinned: row?.pinned ?? false,
      status: current?.status ?? null, requestId: current?.id ?? null };
  }

  return { owned, metadata };
}

export function webRequests(pool, windowFor, cleanup, claims) {
  const lookup = (account, id, db = pool) => first(db,
    `SELECT ${requestFields}, r.attempt FROM web_requests r WHERE r.account_id=$1 AND r.id=$2`, [account, id?.toLowerCase()]);
  const running = async (account, thread, db = pool) => Boolean(await first(db,
    "SELECT 1 FROM web_requests WHERE account_id=$1 AND thread_id=$2 AND status='running'", [account, thread]));
  const { owned, metadata } = threadQueries(pool, windowFor);
  const order = webHistory(pool, windowFor);
  const transaction = (account, work) => withTransaction(pool, async db => {
    await lockWebAccount(db, account);
    return work(db);
  });
  const actions = webThreadActions({ owned, transaction, windowFor, cleanup, running });
  const admit = requestAdmission({ lookup, owned, running, transaction, windowFor, reserve });

  async function reserve(db, account, thread, id) {
    if (claims && !await claims.reserve(account, thread, id, db)) throw problem(409, '此消息已提交。');
  }

  async function request(account, id, db) {
    const result = await lookup(account, id, db);
    if (!result) throw problem(404, '未找到请求。');
    return result;
  }

  return {
    ...requestStateChanges(pool, { request, running, transaction, reserve, release: claims?.release }),
    admit, lookup, metadata, running,
    get: request,
    outcome: (account, item) => first(pool, `SELECT ${requestOutcome} FROM web_requests r WHERE r.account_id=$2 AND r.id=$3`,
      [windowFor(account, item.threadId), account, item.id]),
    async history(account, thread) {
      await owned(account, thread);
      return rows(pool, `SELECT ${requestFields} FROM web_requests r WHERE r.account_id=$1 AND r.thread_id=$2 ORDER BY r.seq`,
        [account, thread]);
    },
    async transcript(account, thread) {
      await owned(account, thread);
      return order.read(account, thread);
    },
    async title(account, thread) {
      await owned(account, thread);
      return (await metadata(account, thread))?.title ?? null;
    },
    async pin(account, thread, pinned) {
      await actions.pin(account, thread, pinned);
      return metadata(account, thread);
    },
    remove: actions.remove,
  };
}

export function lockWebAccount(db, account) {
  return db.query('SELECT pg_advisory_xact_lock(4411081, hashtext($1))', [account]);
}
