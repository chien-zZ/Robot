import { problem } from './http-errors.mjs';
import { accountQuery, eventQuery } from './account-query.mjs';
import { hourOptions, policyHours } from './session-policy.mjs';

const publicAccounts = `
  SELECT a.id, a.email, a.role, a.status, (
    SELECT occurred_at FROM console_account_events
    WHERE account_id = a.id AND kind = 'login_success' ORDER BY occurred_at DESC LIMIT 1
  ) AS "lastLoginAt"
  FROM console_accounts a
`;

export async function withAccountWriteLock(pool, run) {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    await client.query("SET LOCAL lock_timeout = '5s'");
    // Serialize administrator writes with bootstrap and credential changes.
    await client.query('LOCK TABLE console_accounts IN SHARE ROW EXCLUSIVE MODE');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

async function requireTarget(db, id) {
  const { rows: [target] } = await db.query(`${publicAccounts} WHERE a.id = $1 AND NOT a.is_temporary`, [id]);
  if (!target) throw problem(404, '账号不存在。');
  return target;
}

async function withAdminMutation(pool, actor, version, id, viewer, run) {
  return withAccountWriteLock(pool, async db => {
    const { rows: [admin] } = await db.query(`
      SELECT email FROM console_accounts
      WHERE id = $1 AND credential_version = $2 AND role = 'admin' AND status = 'active'
        AND NOT must_change_password AND NOT is_temporary
    `, [actor, version]);
    if (!admin) throw problem(403, '需要有效的管理员会话。');
    await viewer.check(db);
    return run(db, id === null ? null : await requireTarget(db, id), admin.email);
  });
}

async function audit(db, id, kind, actorEmail, fromRole = null, toRole = null) {
  await db.query(`
    INSERT INTO console_account_events (account_id, kind, actor_email, from_role, to_role)
    VALUES ($1, $2, $3, $4, $5)
  `, [id, kind, actorEmail, fromRole, toRole]);
}

async function createAccount(db, actorEmail, { email, role, hash }, session) {
  session.assertLive();
  const { rows: [account] } = await db.query(`
    INSERT INTO console_accounts (email, role, password_hash, must_change_password)
    VALUES ($1, $2, $3, true) ON CONFLICT (email) DO NOTHING RETURNING id
  `, [email, role, hash]);
  if (!account) throw problem(409, '此邮箱已注册。', { code: 'ACCOUNT_EMAIL_EXISTS' });
  await audit(db, account.id, 'account_created', actorEmail, null, role);
  const user = await requireTarget(db, account.id);
  session.assertLive();
  return user;
}

async function changeAccess(db, target, actorEmail, change) {
  const { id, role, status } = target;
  const nextRole = change.role ?? role;
  const nextStatus = change.status ?? status;
  if (nextRole === role && nextStatus === status) return { user: target };
  if (role === 'admin' && status === 'active' && (nextRole !== role || nextStatus !== status)) {
    const { rowCount } = await db.query("SELECT 1 FROM console_accounts WHERE role = 'admin' AND status = 'active' AND id <> $1 LIMIT 1", [id]);
    if (!rowCount) throw problem(409, '至少需要保留一位启用的管理员。');
  }
  const { rows: [{ credential_version }] } = await db.query(`
    UPDATE console_accounts SET role = $2, status = $3, credential_version = credential_version + 1
    WHERE id = $1 RETURNING credential_version
  `, [id, nextRole, nextStatus]);
  const kind = nextRole !== role ? 'role_changed' : nextStatus === 'active' ? 'account_enabled' : 'account_disabled';
  if (nextRole !== role) await audit(db, id, kind, actorEmail, role, nextRole);
  else await audit(db, id, kind, actorEmail);
  return { user: await requireTarget(db, id), version: credential_version };
}

async function resetPassword(db, { id }, actorEmail, expectedVersion, hash) {
  const { rows: [record] } = await db.query('SELECT credential_version FROM console_accounts WHERE id = $1', [id]);
  if (record.credential_version !== expectedVersion) throw problem(409, '账号凭据已变更，请重试。');
  const { rows: [{ credential_version }] } = await db.query(`
    UPDATE console_accounts SET password_hash = $2, must_change_password = true, credential_version = credential_version + 1
    WHERE id = $1 RETURNING credential_version
  `, [id, hash]);
  await audit(db, id, 'password_reset', actorEmail);
  return credential_version;
}

// Both filters include the last calendar day, including sub-millisecond timestamps.
const inRange = (column, start, end) => `
  (${start}::date IS NULL OR ${column} >= (${start}::date::timestamp AT TIME ZONE 'Asia/Shanghai'))
  AND (${end}::date IS NULL OR ${column} < ((${end}::date + 1)::timestamp AT TIME ZONE 'Asia/Shanghai'))
`;

async function list(db, query, time) {
  const { q, role, status, page, pageSize, sort, order, never, from, to } = accountQuery(query);
  // Only the two allowlisted tokens from accountQuery are interpolated.
  const ordering = query.size ? `"${sort}" ${order} NULLS LAST, email ASC, id ASC` : 'email ASC';
  const { rows } = await db.query(`
    WITH candidates AS MATERIALIZED (
      ${publicAccounts}
      WHERE NOT a.is_temporary AND strpos(a.email, $1) > 0
        AND ($2::text IS NULL OR a.role = $2) AND ($3::text IS NULL OR a.status = $3)
    ), filtered AS (
      SELECT * FROM candidates
      WHERE (NOT $4::boolean OR "lastLoginAt" IS NULL) AND ${inRange('"lastLoginAt"', '$5', '$6')}
    )
    SELECT totals.total, results.*, presence.*
    FROM (SELECT count(*)::int AS total FROM filtered) totals
    LEFT JOIN (SELECT * FROM filtered ORDER BY ${ordering} LIMIT $7 OFFSET $8) results ON true
    CROSS JOIN LATERAL (
      SELECT count(*)::int AS "sessionCount", max(s.last_active_at) AS "lastActiveAt",
        coalesce(max(s.last_active_at)>$9::timestamptz-interval '5 minutes', false) AS online
      FROM console_sessions s JOIN console_accounts a ON a.id=s.account_id AND a.credential_version=s.credential_version
      WHERE a.id=results.id AND a.status='active' AND s.expires_at>$9
    ) presence
    ORDER BY ${ordering}
  `, [q, role, status, Boolean(never), from, to, query.size ? pageSize : null, (page - 1) * pageSize, time]);
  const users = rows.filter(row => row.id).map(({ total, ...user }) => user);
  return query.size ? { users, total: rows[0].total, page, pageSize } : users;
}

async function events(db, id, before, limit, query) {
  const { kinds, from, to } = eventQuery(query);
  await requireTarget(db, id);
  if (before) {
    const { rowCount } = await db.query('SELECT 1 FROM console_account_events WHERE account_id = $1 AND id = $2', [id, before]);
    if (!rowCount) throw problem(422, '账号事件游标无效。');
  }
  const { rows } = await db.query(`
    SELECT id, kind, occurred_at AS "occurredAt", actor_email AS "actorEmail",
      from_role AS "fromRole", to_role AS "toRole"
    FROM console_account_events
    WHERE account_id = $1 AND kind = ANY($4::text[]) AND ${inRange('occurred_at', '$5', '$6')}
    AND ($2::uuid IS NULL OR (occurred_at, id) < (
      SELECT occurred_at, id FROM console_account_events WHERE id = $2
    ))
    ORDER BY occurred_at DESC, id DESC LIMIT $3
  `, [id, before, limit + 1, kinds, from, to]);
  return rows;
}

export function accountManagement(pool) {
  return {
    create: (actor, version, data, session) =>
      withAdminMutation(pool, actor, version, null, session, (db, _, email) => createAccount(db, email, data, session)),
    list: (query = new URLSearchParams(), time = new Date()) => list(pool, query, time),
    setSessionPolicy: (actor, version, hours, viewer) =>
      withAdminMutation(pool, actor, version, null, viewer, async db => {
        await db.query('UPDATE console_session_policy SET hours=$1', [policyHours(hours, 'hours')]);
        viewer.assertLive();
        return { hours, options: hourOptions };
      }),
    revokeSessions: (actor, version, id, viewer) =>
      withAdminMutation(pool, actor, version, id, viewer, async (db, target, email) => {
        if (target.id === actor) throw problem(403, '不能强制退出自己的账号。');
        await db.query('SELECT id FROM console_accounts WHERE id=$1 FOR UPDATE', [id]);
        const { rows } = await db.query('DELETE FROM console_sessions WHERE account_id=$1 RETURNING token_hash', [id]);
        if (rows.length) await audit(db, id, 'sessions_revoked', email);
        viewer.assertLive();
        return rows;
      }),
    events: (id, before, limit, query = new URLSearchParams()) => events(pool, id, before, limit, query),
    changeAccess: (actor, version, id, change, viewer) =>
      withAdminMutation(pool, actor, version, id, viewer, (db, target, email) => changeAccess(db, target, email, change)),
    resetPassword: (actor, version, id, expectedVersion, hash, viewer) =>
      withAdminMutation(pool, actor, version, id, viewer, (db, target, email) => resetPassword(db, target, email, expectedVersion, hash)),
  };
}
