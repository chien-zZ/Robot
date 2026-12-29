import { projectKnowledgeHistory } from './knowledge-history.mjs';
import { randomUUID } from 'node:crypto';
import { problem } from './http-errors.mjs';
import { isTravelRequest, outcomeFrom, publicWebRequest, requestFields, requestOutcome, requestStatus, taskLinkedField, webHistory } from './web-history.mjs';
import { webThreadActions } from './web-thread-actions.mjs';
import { first, rows, withTransaction } from './storage-query.mjs';
import { travelDemoUnavailable, travelDraftMode, travelInterrupted } from './travel-demo.mjs';
import { publicProgress } from './web-progress.mjs';
import { expiredTaskRequest, linkedWebTask, pausedTaskMessage, releaseWebTask } from './web-task-state.mjs';

const uuid = value => typeof value === 'string'
  && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(value);
const terminal = new Set(['completed', 'failed', 'cancelled', 'interrupted']);
const retryable = new Set(['failed', 'cancelled', 'interrupted']);
export const canRetryWebRequest = request => !request.taskLinked && !isTravelRequest(request) && retryable.has(request.status);

const repairKey = (account, id) => JSON.stringify(['web-repair', account, id]);
const atomicWriteKey = (account, id, ...effect) => JSON.stringify(['web-atomic-completion', account, id, ...effect]);
const atomicWritePrefix = (account, id) => atomicWriteKey(account, id).slice(0, -1) + ',';
async function clearAtomicWrite(db, account, id) {
  await db.query('DELETE FROM handled WHERE key=$1', [repairKey(account, id)]);
  const pending = await db.query('DELETE FROM handled WHERE key IN ($1,$2)', [atomicWriteKey(account, id, null), atomicWriteKey(account, id)]);
  if (!pending.rowCount) await db.query('DELETE FROM handled WHERE starts_with(key,$1)', [atomicWritePrefix(account, id)]);
}

export function requireWebRetry(request, travelDemo) {
  if (!travelDemo && isTravelRequest(request)) throw problem(409, '差旅演示关闭，无法重试此请求。');
  if (!canRetryWebRequest(request)) throw problem(409, request.mode === travelDraftMode ? '差旅草稿请求无法重试。' : '请求已完成。');
}

export const messageTitle = question => [...question.replace(/\s+/gu, ' ').trim()].slice(0, 60).join('');

function requestAdmission({ lookup, owned, running, transaction, windowFor, reserve, travelDemo }) {
  return async function admit(accountId, { requestId, threadId, question, mode } = {}, guard = () => {}, check = () => {}) {
    if (typeof accountId !== 'string' || !accountId || !uuid(requestId)
      || typeof question !== 'string' || !question.trim() || question.length > 500
      || (mode !== undefined && !['model', 'knowledge', travelDraftMode].includes(mode))
      || (threadId !== undefined && threadId !== 'legacy' && !uuid(threadId))) {
      throw problem(422, '请求参数无效。');
    }
    if (!travelDemo && mode === travelDraftMode) throw travelDemoUnavailable();
    const id = requestId.toLowerCase();
    const content = question.trim();
    const target = threadId?.toLowerCase();
    return transaction(accountId, async db => {
      const existing = await lookup(accountId, id, db);
      if (existing) {
        if (existing.question !== content || (existing.naturalMode ? null : existing.mode) !== (mode ?? null)
          || (target !== undefined && target !== existing.threadId)) throw problem(409, '请求编号已使用。');
        return { accepted: false, request: existing };
      }
      if (await first(db, 'SELECT 1 FROM web_request_deleted WHERE account_id=$1 AND id=$2', [accountId, id])) {
        throw problem(409, '请求编号已使用。');
      }
      const thread = target ?? randomUUID();
      const now = new Date().toISOString();
      if (target !== undefined) await owned(accountId, target, db);
      if (target !== undefined) await retireExpiredRequest(db, accountId, target);
      if (await running(accountId, thread, db)) throw problem(409, '上一条消息正在生成，请等待回答。');
      guard(thread);
      await reserve(db, accountId, thread, id);
      const prior = await first(db, 'SELECT question FROM conversation_turns WHERE window_key=$1 ORDER BY turn LIMIT 1',
        [windowFor(accountId, thread)]);
      const title = messageTitle(prior?.question ?? content);
      await db.query(`INSERT INTO web_threads(account_id,id,updated_at,title) VALUES ($1,$2,$3,$4)
        ON CONFLICT(account_id,id) DO UPDATE SET updated_at=excluded.updated_at,title=COALESCE(web_threads.title,excluded.title)`,
      [accountId, thread, now, title]);
      await db.query(`INSERT INTO web_requests(account_id,id,thread_id,question,mode,status,created_at,updated_at)
        VALUES ($1,$2,$3,$4,$5,'running',$6,$6)`, [accountId, id, thread, content, mode ?? null, now]);
      if (mode !== travelDraftMode) await db.query('INSERT INTO handled(key) VALUES ($1)', [atomicWriteKey(accountId, id, null)]);
      const request = await lookup(accountId, id, db);
      const authorization = await check(db);
      return { accepted: true, request, ...(authorization && { authorization }) };
    });
  };
}

const touch = (db, account, thread, now) => db.query('UPDATE web_threads SET updated_at=$3 WHERE account_id=$1 AND id=$2',
  [account, thread, now]);

async function update(db, account, id, status, now, error = null, answer = null, grounded = false) {
  const result = await db.query(`UPDATE web_requests r SET status=$3, updated_at=$4, error=$5,
    display_sources=CASE WHEN $7 THEN '{}'::text[] WHEN $3='interrupted' AND $6::text IS NULL THEN r.display_sources END,
    display_reply=CASE WHEN $3='interrupted' THEN COALESCE($6,r.display_reply) ELSE $6 END
    WHERE account_id=$1 AND id=$2 AND status='running'`, [account, id, status, now, error, answer, grounded]);
  if (status === 'completed' && result.rowCount) await clearAtomicWrite(db, account, id);
  return result;
}

function retireExpiredRequest(db, account, thread) {
  // Free the Web request slot without claiming or changing the expired task.
  return db.query(`UPDATE web_requests r SET status='interrupted',error=$3
    WHERE r.account_id=$1 AND r.thread_id=$2 AND r.status='running' AND ${expiredTaskRequest}`,
  [account, thread, pausedTaskMessage]);
}

async function completeSaved(account, id, thread, turn, db, answer = null) {
  const now = new Date().toISOString();
  const row = turn == null ? null : await first(db, `SELECT web_request_id,knowledge_sources IS NOT NULL AS grounded
    FROM conversation_turns WHERE turn=$1`, [turn]);
  const saved = turn == null ? typeof answer === 'string' : row?.web_request_id === id;
  if (!saved || !(await update(db, account, id, 'completed', now, null, answer, row?.grounded)).rowCount) {
    throw problem(409, '请求已结束。');
  }
  await touch(db, account, thread, now);
}

function requestStateChanges(pool, { request, running, transaction, reserve, release, travelDemo }) {
  return {
    start(account, id, attempt, guard, check) {
      return transaction(account, async db => {
        const current = await request(account, id, db);
        if (current.status === 'running') return { started: false, request: current };
        requireWebRetry(current, travelDemo);
        if (current.attempt !== attempt) throw problem(409, '请求状态已变化，请刷新后重试。');
        await retireExpiredRequest(db, account, current.threadId);
        if (await running(account, current.threadId, db)) throw problem(409, '上一条消息正在生成，请等待回答。');
        const now = new Date().toISOString();
        guard?.(current.threadId);
        await reserve(db, account, current.threadId, current.id);
        await db.query(`UPDATE web_requests SET status='running', updated_at=$3, error=NULL, attempt=attempt+1, progress='[]'
          WHERE account_id=$1 AND id=$2`, [account, current.id, now]);
        await touch(db, account, current.threadId, now);
        const next = await request(account, id, db);
        await check?.(db);
        return { started: true, request: next };
      });
    },
    async guardSave(account, id, attempt, db) {
      await lockWebAccount(db, account);
      const current = await request(account, id, db);
      if (!travelDemo && isTravelRequest(current)) throw travelDemoUnavailable();
      if (current.status !== 'running' || current.attempt !== attempt) throw problem(409, '请求已结束。');
    },
    claimRepair(account, id, attempt, check) {
      return transaction(account, async db => {
        await check(db);
        const current = await request(account, id, db);
        if (current.attempt !== attempt || current.status !== 'running') throw problem(409, '请求已结束。');
        const claim = await db.query('INSERT INTO handled(key) VALUES ($1) ON CONFLICT DO NOTHING', [repairKey(account, id)]);
        return Boolean(claim.rowCount);
      });
    },
    bindLocalWrite(account, id, attempt, effect, check) {
      if (effect === null && attempt === 1) return;
      return transaction(account, async db => {
        // Keep the resolved effect across rollbacks of the separate completion transaction.
        await check(db);
        const pending = atomicWriteKey(account, id, null);
        if (effect !== null) {
          const bound = await db.query('UPDATE handled SET key=$2 WHERE key=$1', [pending, atomicWriteKey(account, id, effect)]);
          if (bound.rowCount) return check(db);
        }
        const saved = await first(db, 'SELECT key FROM handled WHERE starts_with(key,$1)', [atomicWritePrefix(account, id)]);
        if (!saved && effect !== null) throw problem(409, '无法确认上次操作是否已保存，请查看当前状态后重新提交。');
        const bound = saved && JSON.parse(saved.key)[3];
        if (bound && bound !== effect) throw problem(409, '本次操作的目标或参数与上次不同，请重新提交。');
      });
    },
    completeSaved,
    finish(account, id, status, { error = null, answer = null, attempt, beforeComplete } = {}) {
      if (!terminal.has(status)) throw problem(422, '请求状态无效。');
      return transaction(account, async db => {
        const current = await request(account, id, db);
        if (attempt !== undefined && current.attempt !== attempt) return current;
        if (current.status !== 'running' && current.status !== status) throw problem(409, '请求已结束。');
        if (status === 'completed' && current.status === 'running') await beforeComplete?.(db);
        const now = new Date().toISOString();
        if ((await update(db, account, current.id, status, now, error, answer)).rowCount) {
          if (status !== 'completed' && current.taskLinked) {
            await releaseWebTask(db, account, current.id, status === 'cancelled' ? 'cancelled' : 'paused');
          }
          if (status !== 'completed') await release?.(account, current.threadId, current.id, db);
          await touch(db, account, current.threadId, now);
        }
        return request(account, id, db);
      });
    },
    async interruptRunning(accountId, expiredTravelId) {
      if (expiredTravelId !== undefined && !travelDemo) return 0;
      const accounts = accountId === undefined
        ? await rows(pool, "SELECT DISTINCT account_id FROM web_requests WHERE status='running'")
        : [{ account_id: accountId }];
      const interrupted = [];
      for (const { account_id: account } of accounts) {
        await transaction(account, async db => {
          const expired = expiredTravelId === undefined ? '' : `AND r.id=$2 AND r.mode=$3 AND EXISTS (
              SELECT 1 FROM travel_tasks t WHERE t.id=(r.account_id || ':' || r.id) AND t.plan_version=r.attempt
                AND t.execution_expires_at <= clock_timestamp()
            )`;
          const active = await rows(db, `SELECT ${requestFields},r.attempt FROM web_requests r
            WHERE r.account_id=$1 AND r.status='running' ${expired}
              AND NOT EXISTS (SELECT 1 FROM web_task_events e WHERE e.account_id=r.account_id AND e.request_id=r.id)
            FOR UPDATE`,
          expired ? [account, expiredTravelId, travelDraftMode] : [account]);
          const now = new Date().toISOString();
          for (const item of active) {
            if (travelDemo && item.mode === travelDraftMode && await first(db, `SELECT 1 FROM travel_tasks
              WHERE id=$1 AND plan_version=$2 AND execution_expires_at > clock_timestamp()`, [`${account}:${item.id}`, item.attempt])) continue;
            const error = isTravelRequest(item) ? travelInterrupted : null;
            await update(db, account, item.id, 'interrupted', now, error);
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
    const current = await first(pool, `SELECT id,status FROM (
      SELECT r.id,${requestStatus} AS status,r.updated_at,r.seq FROM web_requests r WHERE r.account_id=$1 AND r.thread_id=$2
    ) recent ORDER BY status='running' DESC, updated_at DESC, seq DESC LIMIT 1`, [account, id]);
    return { id, title: row?.title ?? null, updatedAt: row?.updatedAt ?? null, pinned: row?.pinned ?? false,
      status: current?.status ?? null, requestId: current?.id ?? null };
  }

  return { owned, metadata };
}

function reopenTravelRequest(db, account, id, now) {
  return db.query(`UPDATE web_requests SET status='running',updated_at=$3,error=NULL,attempt=attempt+1
    WHERE account_id=$1 AND id=$2`, [account, id, now]);
}

function travelRequestActions({ request, running, transaction, release }) {
  return {
    async startTravel(account, id, input, guard, check) {
      const { acceptTravelResume } = await import('./travel-resume.mjs');
      return transaction(account, async db => {
        const current = await request(account, id, db);
        const travelOwner = await acceptTravelResume(db, account, current, input);
        check();
        if (!travelOwner) return { started: false, request: current };
        await retireExpiredRequest(db, account, current.threadId);
        if (await running(account, current.threadId, db)) throw problem(409, '上一条消息正在生成，请等待回答。');
        guard(current.threadId);
        const now = new Date().toISOString();
        await reopenTravelRequest(db, account, current.id, now);
        await touch(db, account, current.threadId, now);
        const next = await request(account, id, db);
        check();
        return { started: true, request: next, travelOwner };
      });
    },
    async startNaturalTravel(account, message, decision, check) {
      const { acceptTravelResume } = await import('./travel-resume.mjs');
      return transaction(account, async db => {
        check();
        const receipt = await first(db, `SELECT r.intent_attempts AS attempts FROM web_requests r
          JOIN console_accounts a ON a.id::text=r.account_id
          WHERE r.account_id=$1 AND r.id=$2 AND r.thread_id=$3 AND r.attempt=$4 AND r.status='running'
            AND r.mode IS NULL AND r.travel_request_id IS NULL AND a.status='active' AND NOT a.must_change_password
            AND a.credential_version=$5 FOR SHARE OF a FOR UPDATE OF r`,
        [account, message.id, message.threadId, message.attempt, decision.credentialVersion]);
        if (!receipt?.attempts?.length) throw problem(409, '差旅会话进度或授权已变更。');
        const original = await request(account, decision.requestId, db);
        if (original.threadId !== message.threadId) throw problem(404, '未找到差旅任务。');
        const owner = await acceptTravelResume(db, account, original, {
          eventId: message.id, expectedCheckpointVersion: decision.checkpointVersion, receiptType: decision.receiptType,
        }, { grantId: decision.grantId, attempts: receipt.attempts });
        if (!owner) throw problem(409, '差旅补充信息已受理。');
        const now = new Date().toISOString();
        await db.query(`UPDATE web_requests SET status='completed',travel_request_id=$3,updated_at=$4,intent_attempts='[]'
          WHERE account_id=$1 AND id=$2`, [account, message.id, original.id, now]);
        await clearAtomicWrite(db, account, message.id);
        await reopenTravelRequest(db, account, original.id, now);
        await touch(db, account, original.threadId, now);
        check();
        return { request: { ...original, attempt: original.attempt + 1 }, travelOwner: owner };
      });
    },
    finishNaturalTravel(account, message, original, status, { answer = null, error = null }) {
      return transaction(account, async db => {
        const now = new Date().toISOString();
        const result = await db.query(`UPDATE web_requests SET status=$4,updated_at=$5,error=$6
          WHERE account_id=$1 AND id=$2 AND attempt=$3 AND status='running'`,
        [account, original.id, original.attempt, status, now, error]);
        if (!result.rowCount) return;
        await db.query(`UPDATE web_requests SET status=$4,updated_at=$5,display_reply=$6,error=$7
          WHERE account_id=$1 AND id=$2 AND travel_request_id=$3`, [account, message.id, original.id, status, now, answer, error]);
        if (status === 'completed') await clearAtomicWrite(db, account, original.id);
        if (status !== 'completed') await release?.(account, message.threadId, message.id, db);
        await touch(db, account, message.threadId, now);
      });
    },
  };
}

function stopLinkedTask(transaction, account, id) {
  return transaction(account, async db => {
    const linked = await linkedWebTask(db, account, id);
    if (linked?.ownerId !== id) return;
    await releaseWebTask(db, account, id, 'cancelled');
    const now = new Date().toISOString();
    const current = await first(db, 'SELECT thread_id FROM web_requests WHERE account_id=$1 AND id=$2', [account, id]);
    await update(db, account, id, 'cancelled', now, '已停止本次回答。');
    await touch(db, account, current.thread_id, now);
  });
}

export function webRequests(pool, windowFor, cleanup, claims, travelDemo = false) {
  const lookup = (account, id, db = pool) => first(db,
    `SELECT ${requestFields}, r.attempt, r.progress, ${taskLinkedField}
      FROM web_requests r WHERE r.account_id=$1 AND r.id=$2`, [account, id?.toLowerCase()]);
  const running = async (account, thread, db = pool) => Boolean(await first(db,
    "SELECT 1 FROM web_requests WHERE account_id=$1 AND thread_id=$2 AND status='running'",
    [account, thread]));
  const { owned, metadata } = threadQueries(pool, windowFor);
  const order = webHistory(pool, windowFor, travelDemo);
  const transaction = (account, work) => withTransaction(pool, async db => {
    await lockWebAccount(db, account);
    return work(db);
  });
  const actions = webThreadActions({ owned, transaction, windowFor, cleanup, running, travelDemo });
  const admit = requestAdmission({ lookup, owned, running, transaction, windowFor, reserve, travelDemo });

  async function reserve(db, account, thread, id) {
    if (claims && !await claims.reserve(account, thread, id, db)) throw problem(409, '此消息已提交。');
  }

  async function request(account, id, db) {
    const result = await lookup(account, id, db);
    if (!result) throw problem(404, '未找到请求。');
    return result;
  }

  return {
    ...requestStateChanges(pool, { request, running, transaction, reserve, release: claims?.release, travelDemo }),
    ...(travelDemo && travelRequestActions({ request, running, transaction, release: claims?.release })),
    admit, lookup, metadata, running, stopLinkedTask: (account, id) => stopLinkedTask(transaction, account, id),
    hasTaskLinks: (account, { threadId = null, requestId = null } = {}) => first(pool, `
      SELECT 1 FROM web_task_events WHERE account_id=$1
        AND ($2::text IS NULL OR thread_id=$2) AND ($3::text IS NULL OR request_id=$3)
      LIMIT 1`, [account, threadId, requestId?.toLowerCase()]),
    get: request,
    async saveProgress(account, item, steps) {
      const { steps: safe } = publicProgress(item.attempt, steps, 'running', { labels: false });
      const changed = await pool.query(`UPDATE web_requests SET progress=$4
        WHERE account_id=$1 AND id=$2 AND attempt=$3 AND status='running'
          AND NOT EXISTS (SELECT 1 FROM web_task_events e JOIN web_tasks t ON t.id=e.task_id
            WHERE e.account_id=$1 AND e.request_id=$2
              AND (t.owner_id IS DISTINCT FROM $2 OR t.expires_at<=clock_timestamp()))`,
      [account, item.id, item.attempt, JSON.stringify(safe)]);
      return changed.rowCount === 1;
    },
    async outcome(account, item) {
      const window = windowFor(account, item.threadId);
      const result = await rows(pool, `SELECT ${requestOutcome} FROM ${outcomeFrom}
        WHERE r.account_id=$2 AND r.id=$3 AND r.thread_id=$4`, [window, account, item.id, item.threadId]);
      const [row] = await projectKnowledgeHistory(pool, window, result);
      return row;
    },
    async history(account, thread) {
      await owned(account, thread);
      const requests = await rows(pool, `SELECT ${requestFields}, r.attempt, r.progress, ${taskLinkedField} FROM web_requests r
        WHERE r.account_id=$1 AND r.thread_id=$2 ORDER BY r.seq`,
        [account, thread]);
      return requests.map(item => publicWebRequest(item, travelDemo));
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
