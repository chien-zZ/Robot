import { problem } from './http-errors.mjs';
import { first, withTransaction } from './storage-query.mjs';

export const hourOptions = Object.freeze([24, 72, 168, 336, 720].map(hours =>
  Object.freeze({ hours, label: `${hours} 小时（${hours / 24} 天）` })));

export function policyHours(hours, field) {
  if (!hourOptions.some(option => option.hours === hours)) throw problem(422, '请选择有效的时长。', { field });
  return hours;
}

// Serialize admissions across restarts and listeners. A replacement reuses its predecessor's slot.
async function admit(db, { previous, previousTemporary, now }) {
  const { hours } = await first(db, 'SELECT hours FROM console_session_policy FOR UPDATE');
  const time = new Date(now());
  await db.query(`DELETE FROM console_sessions s WHERE token_hash=$1 OR expires_at<=$2 OR NOT EXISTS (
    SELECT 1 FROM console_accounts a WHERE a.id=s.account_id AND a.status='active' AND a.credential_version=s.credential_version
  )`, [previous, time]);
  const { total } = await first(db, `SELECT (SELECT count(*) FROM console_sessions) +
    (SELECT count(*) FROM temporary_pass_sessions WHERE ended_at IS NULL AND expires_at>$1
      AND id IS DISTINCT FROM $2) AS total`, [time, previousTemporary]);
  if (Number(total) >= 10000) throw problem(503, '登录会话已满，请稍后重试');
  return { time, deadline: new Date(+time + hours * 3600000) };
}

async function login(db, id, version, matches, session) {
  const account = await first(db, `SELECT id,email,role,credential_version,must_change_password,status
    FROM console_accounts WHERE id=$1 AND NOT is_temporary FOR UPDATE`, [id]);
  if (!account) return;
  const accepted = matches && account.status === 'active' && account.credential_version === version;
  await db.query('INSERT INTO console_account_events(account_id,kind) VALUES ($1,$2)', [id, accepted ? 'login_success' : 'login_failed']);
  if (!accepted) return;
  const { time, deadline } = await admit(db, session);
  await db.query(`INSERT INTO console_sessions(token_hash,account_id,credential_version,last_active_at,expires_at)
    VALUES ($1,$2,$3,$4,$5)`, [session.hash, id, version, time, deadline]);
  return { ...account, deadline };
}

function webSession(db, hash, now, touch, lock) {
  const fields = 'a.id,a.email,a.role,a.credential_version,a.must_change_password,s.expires_at AS deadline';
  const valid = `WHERE s.token_hash=$1 AND s.expires_at>$2 AND s.account_id=a.id AND s.credential_version=a.credential_version
    AND a.status='active' AND NOT a.is_temporary`;
  return first(db, touch
    ? `UPDATE console_sessions s SET last_active_at=greatest(s.last_active_at,$2) FROM console_accounts a ${valid} RETURNING ${fields}`
    : `SELECT ${fields} FROM console_sessions s,console_accounts a ${valid} ${lock ? 'FOR SHARE OF s' : ''}`, [hash, new Date(now())]);
}

export function persistentSessions(pool) {
  return {
    recordLogin: (...args) => withTransaction(pool, db => login(db, ...args)),
    admitTemporary: admit,
    webSession: (hash, now, touch, db = pool) => webSession(db, hash, now, touch, db !== pool),
    logout: hash => pool.query('DELETE FROM console_sessions WHERE token_hash=$1', [hash]),
    sessionPolicy: async () => ({ ...await first(pool, 'SELECT hours FROM console_session_policy'), options: hourOptions }),
  };
}
