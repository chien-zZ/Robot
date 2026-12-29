import { problem } from './http-errors.mjs';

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
    // Use the same lock for bootstrap, role/status changes, and password resets.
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

async function withAdminMutation(pool, actor, version, id, run) {
  return withAccountWriteLock(pool, async db => {
    const { rows: [admin] } = await db.query(`
      SELECT email FROM console_accounts
      WHERE id = $1 AND credential_version = $2 AND role = 'admin' AND status = 'active' AND NOT must_change_password
    `, [actor, version]);
    if (!admin) throw problem(403, '需要有效的管理员会话。');
    return run(db, await requireTarget(db, id), admin.email);
  });
}

async function audit(db, id, kind, actorEmail) {
  await db.query('INSERT INTO console_account_events (account_id, kind, actor_email) VALUES ($1, $2, $3)', [id, kind, actorEmail]);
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
  await audit(db, id, kind, actorEmail);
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

async function events(db, id, before, limit) {
  await requireTarget(db, id);
  if (before) {
    const { rowCount } = await db.query('SELECT 1 FROM console_account_events WHERE account_id = $1 AND id = $2', [id, before]);
    if (!rowCount) throw problem(422, '账号事件游标无效。');
  }
  const { rows } = await db.query(`
    SELECT id, kind, occurred_at AS "occurredAt", actor_email AS "actorEmail"
    FROM console_account_events
    WHERE account_id = $1 AND ($2::uuid IS NULL OR (occurred_at, id) < (
      SELECT occurred_at, id FROM console_account_events WHERE id = $2
    ))
    ORDER BY occurred_at DESC, id DESC LIMIT $3
  `, [id, before, limit + 1]);
  return rows;
}

export function accountManagement(pool) {
  return {
    list: async () => (await pool.query(publicAccounts + ' WHERE NOT a.is_temporary ORDER BY a.email')).rows,
    events: (id, before, limit) => events(pool, id, before, limit),
    changeAccess: (actor, version, id, change) =>
      withAdminMutation(pool, actor, version, id, (db, target, email) => changeAccess(db, target, email, change)),
    resetPassword: (actor, version, id, expectedVersion, hash) =>
      withAdminMutation(pool, actor, version, id, (db, target, email) => resetPassword(db, target, email, expectedVersion, hash)),
  };
}
