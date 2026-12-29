import { first, rows } from './storage-query.mjs';
import { temporaryStatus } from './temporary-access-state.mjs';

export function accessEvent(db, passId, kind, { actor, session, detail = {}, at } = {}) {
  return db.query(`INSERT INTO temporary_pass_events(pass_id,kind,actor_id,session_id,detail,occurred_at)
    VALUES ($1,$2,$3,$4,$5,coalesce($6::timestamptz,clock_timestamp()))`,
  [passId, kind, actor, session, JSON.stringify(detail), at]);
}

export function endAccessSessions(db, passId, at, reason, session = null) {
  return db.query(`WITH ended AS (
      UPDATE temporary_pass_sessions SET ended_at=least(expires_at,$2),end_reason=CASE
        WHEN expires_at<=$2 THEN CASE WHEN expires_at<session_deadline
          OR expires_at=(SELECT p.expires_at FROM temporary_passes p WHERE p.id=$1)
          THEN 'expired' ELSE 'session_expired' END ELSE $3 END
      WHERE pass_id=$1 AND ended_at IS NULL AND ($4::uuid IS NULL OR id=$4)
        AND ($4::uuid IS NOT NULL OR $3<>'expired' OR expires_at<=$2)
      RETURNING id,ended_at,end_reason
    )
    INSERT INTO temporary_pass_events(pass_id,kind,session_id,occurred_at,detail)
    SELECT $1,'logout',id,ended_at,jsonb_build_object('reason',end_reason) FROM ended`,
  [passId, at, reason, session]);
}

export async function recordElapsedAccess(db, pass, now) {
  await endAccessSessions(db, pass.id, now, 'expired');
  if (temporaryStatus(pass, now) !== 'expired') return;
  const deadline = pass.expires_at ?? pass.activation_deadline;
  const recorded = await first(db, "SELECT 1 FROM temporary_pass_events WHERE pass_id=$1 AND kind='expired' AND occurred_at=$2",
    [pass.id, deadline]);
  if (!recorded) await accessEvent(db, pass.id, 'expired', { at: deadline });
}

export function accessHistory(db, passId, offset, limit) {
  return rows(db, `SELECT e.id,e.kind,e.occurred_at AS "occurredAt",a.email AS "actorEmail",
      e.session_id AS "sessionId",e.detail,s.device,host(s.ip) AS ip
    FROM temporary_pass_events e LEFT JOIN console_accounts a ON a.id=e.actor_id
    LEFT JOIN temporary_pass_sessions s ON s.id=e.session_id WHERE e.pass_id=$1
    ORDER BY e.occurred_at DESC,e.id DESC LIMIT $2 OFFSET $3`, [passId, limit + 1, offset]);
}

export function accessSessionSummary(db, passId) {
  return first(db, `SELECT count(*)::int AS total, count(*) FILTER (WHERE ended_at IS NULL)::int AS active,
      max(login_at) AS "lastLoginAt",max(last_active_at) AS "lastActiveAt",max(ended_at) AS "lastExitAt"
    FROM temporary_pass_sessions WHERE pass_id=$1`, [passId]);
}
