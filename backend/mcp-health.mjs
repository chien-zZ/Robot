import { randomUUID } from 'node:crypto';
import { first, rows, withTransaction } from './storage-query.mjs';
import { problem } from './http-errors.mjs';
import { getServer, requireAdmin, resolveServer } from './mcp-store.mjs';
import { checkMcp, McpError } from './mcp-transport.mjs';

const currentDay = "date_trunc('day', now(), 'UTC')";
const currentMonth = "date_trunc('month', now(), 'UTC')";
export const windowUsage = `count(*) FILTER (WHERE started_at >= ${currentDay})::integer AS daily,
  count(*) FILTER (WHERE started_at >= ${currentMonth})::integer AS monthly`;

export const getHealth = (db, id) => first(db, `SELECT *,cooldown_until>clock_timestamp() AS cooling_down
  FROM mcp_health WHERE server_id=$1`, [id]);
const limited = () => problem(429, 'MCP 检查达到限额或仍在冷却。');

export async function rearmHealth(db, server, reset, clearAuth = reset) {
  await db.query(`INSERT INTO mcp_health(server_id,next_check_at)
    VALUES ($1, CASE WHEN $2::int IS NULL THEN NULL ELSE now() END)
    ON CONFLICT (server_id) DO UPDATE SET
      next_check_at=CASE WHEN $4 OR mcp_health.auth_blocked_at IS NULL THEN excluded.next_check_at END,
      lease_id=CASE WHEN $3 THEN NULL ELSE mcp_health.lease_id END,
      lease_until=CASE WHEN $3 THEN NULL ELSE mcp_health.lease_until END,
      checked_at=CASE WHEN $3 AND ($4 OR mcp_health.auth_blocked_at IS NULL) THEN NULL ELSE mcp_health.checked_at END,
      status=CASE WHEN $3 AND ($4 OR mcp_health.auth_blocked_at IS NULL) THEN NULL ELSE mcp_health.status END,
      cooldown_until=CASE WHEN $3 AND ($4 OR mcp_health.auth_blocked_at IS NULL) THEN NULL ELSE mcp_health.cooldown_until END,
      auth_blocked_at=CASE WHEN $4 THEN NULL ELSE mcp_health.auth_blocked_at END,
      transient_failures=CASE WHEN $3 THEN 0 ELSE mcp_health.transient_failures END`,
  [server.id, server.enabled ? server.health_interval_seconds : null, reset, clearAuth]);
}

export function blockMcpAuth(db, id) {
  return db.query(`UPDATE mcp_health SET status='auth',checked_at=clock_timestamp(),next_check_at=NULL,
    auth_blocked_at=coalesce(auth_blocked_at,clock_timestamp()),transient_failures=0 WHERE server_id=$1`, [id]);
}

async function claimHealth(pool, id, { actor, revision }) {
  return withTransaction(pool, async db => {
    if (actor) await requireAdmin(db, actor, true);
    const server = await getServer(db, id, true);
    const health = server && await getHealth(db, id);
    if (!server || (actor && server.revision !== revision)) throw new McpError('revoked');
    const { now } = await first(db, 'SELECT clock_timestamp() AS now');
    if (!actor && (!server.enabled || !server.health_interval_seconds || health?.auth_blocked_at
      || !health?.next_check_at || health.next_check_at > now)) return;
    if (health?.lease_until > now || health?.cooldown_until > now) {
      if (actor) throw limited();
      return;
    }
    const usage = await first(db, `SELECT ${windowUsage} FROM mcp_calls WHERE server_id=$1 AND kind<>'tool'`, [id]);
    if (usage.daily >= server.health_daily_limit) {
      if (actor) throw limited();
      await db.query(`UPDATE mcp_health SET next_check_at=${currentDay}+interval '1 day' WHERE server_id=$1`, [id]);
      return;
    }
    const lease = randomUUID();
    await db.query(`INSERT INTO mcp_health(server_id,lease_id,lease_until) VALUES ($1,$2,now()+interval '180 seconds')
      ON CONFLICT (server_id) DO UPDATE SET lease_id=excluded.lease_id,lease_until=excluded.lease_until`, [id, lease]);
    const attempt = await first(db, `INSERT INTO mcp_calls(server_id,server_revision,kind)
      VALUES ($1,$2,$3) RETURNING id`, [id, server.execution_revision, actor ? 'manual' : 'scheduled']);
    return { server, lease, attempt };
  });
}

export async function settleMcp(db, server, id, outcome, failure, lease, dispatched = true) {
  const settled = await first(db, `UPDATE mcp_calls SET outcome=$2,dispatched=$3,finished_at=clock_timestamp()
    WHERE id=$1 AND finished_at IS NULL RETURNING started_at,kind`, [id, outcome, dispatched]);
  if (!settled) return false;
  if (failure?.localQueue) return true;
  if (server.personal && outcome === 'auth') {
    if (failure?.httpStatus === 401) {
      await db.query(`UPDATE mcp_grants SET expires_at=clock_timestamp(),refresh_secret=NULL
        WHERE account_id=$1 AND server_id=$2 AND grant_id=$3 AND secret=$4 AND (expires_at IS NULL OR expires_at>clock_timestamp())`,
      [server.account_id, server.id, server.grant_id, server.secret]);
    }
    return true;
  }
  const current = await getServer(db, server.id, true);
  if (!current || current.execution_revision !== server.execution_revision) return true;
  const health = await getHealth(db, current.id);
  if (lease && health?.lease_id !== lease) return true;
  if (lease) await db.query('UPDATE mcp_health SET lease_id=NULL,lease_until=NULL WHERE server_id=$1', [current.id]);
  if (outcome === 'auth') {
    await blockMcpAuth(db, current.id);
    return true;
  }
  const blocked = health?.auth_blocked_at;
  const recoversAuth = Boolean(blocked && settled.kind === 'manual' && outcome === 'ok' && settled.started_at >= blocked);
  if ((blocked && (settled.kind !== 'manual' || (outcome === 'ok' && !recoversAuth)))
    || (lease && !failure?.retryAt && health?.status === 'ok' && health.checked_at > settled.started_at)
    || ['auth_blocked', 'cooldown', 'revoked', 'cancelled', 'unavailable', 'quota', 'duplicate', 'tool_paused', 'turn_limit'].includes(outcome)) return true;
  // A failure after tools/call was sent can be specific to that tool. HTTP auth and throttling still apply to the endpoint.
  const endpointFailure = settled.kind !== 'tool' || !dispatched || outcome === 'rate_limited' ? failure : undefined;
  const failures = endpointFailure?.transient ? Math.min((health?.transient_failures ?? 0) + 1, 3) : 0;
  const retryAt = endpointFailure?.retryAt;
  const cooldown = failures === 3 ? new Date(Math.max(Date.now() + 60000, retryAt?.getTime() ?? 0)) : retryAt ?? null;
  const dueIn = current.enabled && (!blocked || recoversAuth) ? current.health_interval_seconds : null;
  await db.query(`UPDATE mcp_health SET checked_at=clock_timestamp(),
    status=CASE WHEN auth_blocked_at IS NULL OR $7 THEN $2 ELSE 'auth' END,
    auth_blocked_at=CASE WHEN $7 THEN NULL ELSE auth_blocked_at END,transient_failures=$3,
    cooldown_until=greatest(CASE WHEN cooldown_until>clock_timestamp() THEN cooldown_until END,$4::timestamptz),
    next_check_at=CASE WHEN $5::int IS NULL THEN NULL WHEN $6 THEN now()+($5*interval '1 second') ELSE next_check_at END
    WHERE server_id=$1`, [current.id, outcome, failures, cooldown, dueIn, Boolean(lease || outcome === 'ok'), recoversAuth]);
  return true;
}

export function healthRunner(pool, key, transport) {
  const controller = new AbortController();
  let timer, pending;

  async function check(id, options = {}) {
    const claimed = await claimHealth(pool, id, options);
    if (!claimed) return;
    const { server, lease, attempt } = claimed;
    let failure;
    try {
      const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
      await checkMcp(resolveServer(key, server), { ...transport, signal,
        beforeSend: (_method, send) => withTransaction(pool, async db => {
          if (options.actor && options.actor.viewer.live()) await requireAdmin(db, options.actor, true);
          else if (options.actor) throw new McpError('revoked');
          const current = await getServer(db, id, true);
          const health = await getHealth(db, id);
          if (!current || current.execution_revision !== server.execution_revision
            || (!options.actor && (!current.enabled || !current.health_interval_seconds
              || current.dispatch_revision !== server.dispatch_revision))
            || health?.lease_id !== lease) throw new McpError('revoked');
          if (!options.actor && health.auth_blocked_at) throw new McpError('auth_blocked');
          if (health.cooling_down) throw new McpError('cooldown');
          send();
        }),
      });
    } catch (error) {
      failure = error instanceof McpError ? error : new McpError('unavailable');
    }
    const outcome = failure?.code ?? 'ok';
    await withTransaction(pool, db => settleMcp(db, server, attempt.id, outcome, failure, lease));
    const health = await getHealth(pool, id);
    return { status: outcome, checkedAt: health?.checked_at ?? null, authBlocked: Boolean(health?.auth_blocked_at) };
  }

  async function tick() {
    const due = await rows(pool, `SELECT s.id FROM mcp_servers s JOIN mcp_health h ON h.server_id=s.id
      WHERE s.enabled AND s.deleted_at IS NULL AND s.health_interval_seconds IS NOT NULL
        AND h.auth_blocked_at IS NULL AND h.next_check_at<=now()
        AND (h.lease_until IS NULL OR h.lease_until<=now()) AND (h.cooldown_until IS NULL OR h.cooldown_until<=now())
      ORDER BY h.next_check_at LIMIT 8`);
    if (!controller.signal.aborted) await Promise.allSettled(due.map(({ id }) => check(id)));
  }

  return {
    check,
    tick,
    start(onError) {
      timer ??= setInterval(() => {
        pending ??= tick().catch(onError).finally(() => { pending = undefined; });
      }, 15000).unref();
    },
    async stop() {
      clearInterval(timer);
      controller.abort();
      await pending;
    },
  };
}
