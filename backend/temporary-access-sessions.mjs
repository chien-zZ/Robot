import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { first, rows, withTransaction } from './storage-query.mjs';
import { accessEvent, endAccessSessions, recordElapsedAccess } from './temporary-access-history.mjs';
import { temporaryStatus } from './temporary-access-state.mjs';

const dbNow = async db => (await first(db, 'SELECT clock_timestamp() AS now')).now;

function requestDevice(req) {
  const device = String(req.headers['user-agent'] ?? '').replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, '').slice(0, 512);
  const address = req.socket.remoteAddress;
  return { device, ip: isIP(address) ? address : null };
}

async function redeem(db, lookup, req, sessionSeconds, admit) {
  const pass = await first(db, 'SELECT * FROM temporary_passes WHERE lookup=$1 FOR UPDATE', [lookup]);
  if (!pass) return;
  const now = await dbNow(db);
  await recordElapsedAccess(db, pass, now);
  const status = temporaryStatus(pass, now);
  if (!['pending', 'active'].includes(status)) return;
  if (status === 'pending') {
    const activation = await first(db, `UPDATE temporary_passes SET activated_at=$2,
      expires_at=$2::timestamptz + (duration_hours * interval '1 hour'),revision=revision+1 WHERE id=$1 RETURNING expires_at`,
    [pass.id, now]);
    pass.expires_at = activation.expires_at;
    await accessEvent(db, pass.id, 'activated', { at: now, detail: { expiresAt: pass.expires_at } });
  }
  const account = await first(db, `SELECT id,email,role,status,credential_version,must_change_password
    FROM console_accounts WHERE id=$1 AND is_temporary AND status='active'`, [pass.account_id]);
  if (!account) return;
  await admit?.(db);
  const sessionId = randomUUID();
  const { device, ip } = requestDevice(req);
  const sessionDeadline = new Date(+now + sessionSeconds * 1000);
  await db.query(`INSERT INTO temporary_pass_sessions(id,pass_id,login_at,session_deadline,expires_at,last_active_at,device,ip)
    VALUES ($1,$2,$3,$4::timestamptz,least($4::timestamptz,$5::timestamptz),$3,$6,$7)`,
  [sessionId, pass.id, now, sessionDeadline, pass.expires_at, device, ip]);
  await accessEvent(db, pass.id, 'login', { session: sessionId, at: now });
  return { ...account, temporary: { id: pass.id, sessionId, role: pass.role, name: pass.name, expiresAt: pass.expires_at } };
}

async function touch(db, passId, sessionId, recordActivity) {
  const expiry = 'p.expires_at AS "expiresAt"';
  const live = `WHERE s.pass_id=p.id AND p.id=$1 AND s.id=$2 AND s.ended_at IS NULL
    AND s.expires_at>clock_timestamp() AND p.revoked_at IS NULL AND p.deleted_at IS NULL AND p.expires_at>clock_timestamp()`;
  const query = recordActivity
    ? `UPDATE temporary_pass_sessions s SET last_active_at=clock_timestamp() FROM temporary_passes p ${live} RETURNING ${expiry}`
    : `SELECT ${expiry} FROM temporary_pass_sessions s,temporary_passes p ${live}`;
  const active = await first(db, query, [passId, sessionId]);
  if (active) return active;
  return first(db, `SELECT coalesce(s.end_reason,CASE WHEN p.deleted_at IS NOT NULL THEN 'deleted'
      WHEN p.revoked_at IS NOT NULL THEN 'revoked' WHEN p.expires_at<=clock_timestamp() THEN 'expired'
      ELSE 'session_expired' END) AS reason
    FROM temporary_pass_sessions s JOIN temporary_passes p ON p.id=s.pass_id WHERE p.id=$1 AND s.id=$2`, [passId, sessionId]);
}

export function temporaryAccessSessions(pool) {
  return {
    redeem: (lookup, req, seconds, admit) => withTransaction(pool, db => redeem(db, lookup, req, seconds, admit)),
    touch: (passId, sessionId, recordActivity = true) => touch(pool, passId, sessionId, recordActivity),
    end: (passId, sessionId, reason) => endAccessSessions(pool, passId, new Date(), reason, sessionId),
    recover: () => withTransaction(pool, async db => {
      const now = await dbNow(db);
      const passes = await rows(db, 'SELECT DISTINCT pass_id FROM temporary_pass_sessions WHERE ended_at IS NULL');
      for (const { pass_id: id } of passes) await endAccessSessions(db, id, now, 'server_restart');
    }),
  };
}
