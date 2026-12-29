import { problem } from './http-errors.mjs';
import { first, rows, withTransaction } from './storage-query.mjs';
import { isUuid, legacyThread } from './web-threads.mjs';
import { assertTemporaryAccount, temporaryDeadlineCheck, temporarySessionError } from './temporary-access-state.mjs';

const historyLimit = 6;

export function assertAdmissionLive(req, res, viewer) {
  if (res.destroyed || req.aborted) throw problem(409, '连接已断开。');
  viewer?.assertLive();
}

export function admissionCheck(req, res, viewer, accountId, version) {
  return async db => {
    assertAdmissionLive(req, res, viewer);
    if (db && viewer?.temporary) await assertTemporaryAccount(db, accountId, version);
  };
}

function withWebIntentAccess(pool, { accountId, credentialVersion, threadId = null, requestId }, work, connection) {
  if (!isUuid(accountId) || !Number.isSafeInteger(credentialVersion) || credentialVersion < 0) throw problem(401, '请登录账号');
  if ((threadId !== null && threadId !== legacyThread && !isUuid(threadId)) || !isUuid(requestId)) {
    throw problem(422, '会话或请求编号无效。');
  }
  const account = accountId.toLowerCase();
  const thread = threadId?.toLowerCase() ?? null;
  const request = requestId.toLowerCase();
  const check = async (db, lock = '') => {
    const identity = await first(db, `SELECT status,must_change_password,credential_version,
      (NOT a.is_temporary OR ${temporaryDeadlineCheck}) AS "passLive" FROM console_accounts a WHERE a.id=$1${lock}`, [account]);
    if (identity?.status !== 'active' || identity.credential_version !== credentialVersion) throw problem(401, '请登录账号');
    if (identity.must_change_password) throw problem(403, '请先更改临时密码。');
    if (identity.passLive === false) throw temporarySessionError('expired');
    if (thread !== null && !await first(db, `SELECT 1 FROM web_threads WHERE account_id=$1 AND id=$2${lock}`, [account, thread])) {
      throw problem(404, '未找到会话。');
    }
    return work?.(db, { account, thread, request, credentialVersion });
  };
  if (connection) return check(connection, ' FOR SHARE');
  return withTransaction(pool, async db => {
    await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    return check(db);
  });
}

export function assertDurableWebAccess(pool, input, connection, status) {
  const { attempt } = input;
  if (!Number.isSafeInteger(attempt) || attempt < 1) throw problem(409, '请求状态已变化，请刷新后重试。');
  return withWebIntentAccess(pool, input, async (db, { account, thread, request }) => {
    const current = await first(db, `SELECT 1 FROM web_requests
      WHERE account_id=$1 AND thread_id=$2 AND id=$3 AND attempt=$4 AND status=$5${connection ? ' FOR UPDATE' : ''}`,
    [account, thread, request, attempt, status]);
    if (!current) throw problem(409, '请求状态已变化，请刷新后重试。');
  }, connection);
}

export function assertLegacyWebAccess(pool, input, connection) {
  return withWebIntentAccess(pool, input, undefined, connection);
}

export async function readWebIntentContext(pool, input) {
  const { checkpointAccess } = await import('./travel-checkpoint.mjs');
  return withWebIntentAccess(pool, input, async (db, { account, thread, request, credentialVersion }) => {
    const grant = await first(db, `
      SELECT grant_id AS id,workspace FROM active_console_travel_bindings WHERE employee_id=$1
    `, [account]) ?? null;
    const current = thread === null ? null : await first(db, `
      SELECT seq FROM web_requests WHERE account_id=$1 AND thread_id=$2 AND id=$3
    `, [account, thread, request]);
    const scope = [account, thread, current?.seq ?? null];
    const history = thread === null ? [] : await rows(db, `
      SELECT r.id AS "requestId",r.question,r.mode FROM web_requests r
      WHERE r.account_id=$1 AND r.thread_id=$2 AND ($3::bigint IS NULL OR r.seq<$3)
        AND r.status IN ('completed','interrupted') ORDER BY r.seq DESC LIMIT $4
    `, [...scope, historyLimit]);
    const pending = thread === null || !grant ? [] : await rows(db, `
      SELECT r.id AS "requestId",t.checkpoint_version AS "checkpointVersion"
      FROM travel_tasks t ${checkpointAccess}
      WHERE t.account_id::text=$1 AND r.thread_id=$2 AND ($3::bigint IS NULL OR r.seq<$3)
        AND r.status IN ('completed','interrupted') AND r.attempt=t.plan_version
        AND t.status='waiting_input' AND t.budget_active_limit_ms IS NOT NULL
      ORDER BY r.seq DESC LIMIT 2
    `, scope);
    const turns = history.reverse().map((item, index) => ({ ...item, ref: index + 1 }));
    return { accountId: account, credentialVersion, threadId: thread, requestId: request, grant, turns, pending };
  });
}
