import { setTimeout as delay } from 'node:timers/promises';
import { first, rows, withTransaction } from './storage-query.mjs';
import { McpError } from './mcp-transport.mjs';
import { getServer, requireAccess, resolveServer } from './mcp-store.mjs';
import { redactText } from './mcp-catalog.mjs';
import { windowUsage } from './mcp-health.mjs';
import { liveAccess, liveGrant, renewableGrant } from './mcp-connections.mjs';
import { mcpOperationalFailures } from './tool-loop.mjs';

function bindServices(offers, key) {
  const services = new Map();
  for (const [id, group] of Map.groupBy(offers, offer => offer.server_id)) {
    const { server_name, responsibility, secret } = group[0];
    const credential = resolveServer(key, { secret }).credential;
    const personal = resolveServer(key, { secret: group.find(row => row.personal)?.personal_secret }).credential;
    const clean = value => redactText(value, credential, personal);
    services.set(id, { id, name: clean(server_name), responsibility: clean(responsibility) });
  }
  return offers.map(({ secret, personal_secret, responsibility, ...offer }) => ({ ...offer, service: services.get(offer.server_id) }));
}

export async function approvedOffers(pool, actor, { key, forModel = false, forRenewal = false } = {}) {
  const offers = await rows(pool, `SELECT t.id,t.remote_name,t.definition,t.execution_revision AS tool_revision,t.fingerprint,t.personal,t.risk,
    EXISTS (SELECT 1 FROM mcp_tools parent WHERE parent.server_id=t.server_id
      AND parent.state='approved' AND parent.risk IS NOT NULL AND t.remote_name IN
      (parent.definition->'helpers'->>'preview',parent.definition->'helpers'->>'receipt')) AS helper,
    g.grant_id,s.revision AS config_revision,s.name AS server_name,
    ${key ? 's.responsibility,s.secret,g.secret AS personal_secret,' : ''}
    t.dispatch_revision AS tool_dispatch_revision,s.id AS server_id,s.execution_revision AS server_revision,s.dispatch_revision,
    s.calls_per_turn,s.consecutive_failures
    FROM mcp_servers s JOIN mcp_tools t ON t.server_id=s.id
    LEFT JOIN mcp_health h ON h.server_id=s.id
    LEFT JOIN mcp_grants g ON t.personal AND g.server_id=s.id AND g.account_id=$1
      AND ${forRenewal ? renewableGrant : liveGrant}
    WHERE (NOT t.personal OR g.grant_id IS NOT NULL) AND s.enabled AND s.deleted_at IS NULL AND t.state='approved' AND h.auth_blocked_at IS NULL
      ${forModel ? 'AND (h.cooldown_until IS NULL OR h.cooldown_until<=clock_timestamp())' : ''}
      AND t.definition->'schema'->>'type'='object'
    ORDER BY s.id,t.id`, [actor?.id ?? null]);
  return key ? bindServices(offers, key) : offers;
}

export async function liveOffer(db, offer, actor, { lock = false, dispatched = false, reuse = false, preflight = false, requireApproval = false } = {}) {
  if (!await requireAccess(db, actor, false, lock)) throw new McpError('revoked');
  const server = await getServer(db, offer.server_id, lock);
  if (server?.execution_revision !== offer.server_revision) throw new McpError('revoked');
  const tool = await first(db, `SELECT t.state,t.execution_revision,t.dispatch_revision,h.auth_blocked_at,
    h.cooldown_until > clock_timestamp() AS cooling_down
    FROM mcp_tools t LEFT JOIN mcp_health h USING(server_id) WHERE t.id=$1`, [offer.id]);
  if (tool?.execution_revision !== offer.tool_revision || ['held', 'missing'].includes(tool.state)) throw new McpError('revoked');
  if (offer.personal) {
    const grant = await first(db, `SELECT secret,account_id,grant_id,refresh_secret,NOT ${liveAccess} AS renewal_due
      FROM mcp_grants g WHERE server_id=$1 AND account_id=$2 AND grant_id=$3
      AND ${preflight ? renewableGrant : liveGrant} ${lock ? 'FOR SHARE' : ''}`, [server.id, actor.id, offer.grant_id]);
    if (!grant || (!preflight && grant.renewal_due) || server.revision !== offer.config_revision) throw new McpError('revoked');
    Object.assign(server, grant, { auth_mode: 'bearer', auth_name: null, personal: true });
  }
  if (!dispatched || offer.personal || requireApproval) {
    if (!server.enabled || server.dispatch_revision !== offer.dispatch_revision || tool.state !== 'approved'
      || tool.dispatch_revision !== offer.tool_dispatch_revision) throw new McpError('unavailable');
    if ((!dispatched || offer.personal) && tool.auth_blocked_at) throw new McpError('auth_blocked');
    if (tool.cooling_down && !reuse && !dispatched) throw new McpError('cooldown');
  }
  return server;
}

function turnUsage(db, turn, offer, key = null, attempt = null) {
  return first(db, `WITH calls AS (
      SELECT id,server_id,tool_id,call_key,attempt,outcome,dispatched FROM mcp_calls WHERE turn_id=$1
    ), reset AS (
      SELECT coalesce(max(id),0) AS id FROM calls WHERE tool_id=$2 AND outcome IN ('ok','no_data')
    )
    SELECT count(*) FILTER (WHERE outcome IS NULL OR dispatched)::int AS total,
      count(*) FILTER (WHERE tool_id=$2 AND (outcome IS NULL OR dispatched))::int AS per_tool,
      count(*) FILTER (WHERE tool_id=$2 AND calls.id>reset.id AND (outcome IS NULL OR outcome=ANY($5)))::int AS failures,
      bool_or(call_key=$3 AND attempt=$4) AS repeated,
      bool_or(server_id=$6 AND outcome IS NULL) AS queued FROM calls CROSS JOIN reset`,
  [turn, offer.id, key, attempt, mcpOperationalFailures, offer.server_id]);
}

function requireTurnCapacity(used, server, policy, calls = 1, total = 1) {
  if (used.total + total > policy.toolDispatches) throw new McpError('turn_limit');
  if (used.per_tool + calls > Math.min(policy.toolDispatchesPerTool, server.calls_per_turn ?? Infinity) ||
      used.failures >= Math.min(policy.consecutiveFailures, server.consecutive_failures ?? Infinity)) throw new McpError('tool_paused');
}

async function requireServiceQuota(db, server, calls) {
  if (server.daily_limit === null && server.monthly_limit === null) return;
  const usage = await first(db, `SELECT ${windowUsage} FROM mcp_calls WHERE server_id=$1 AND kind='tool'
    AND (outcome IS NULL OR dispatched)`, [server.id]);
  if ((server.daily_limit !== null && usage.daily + calls > server.daily_limit) ||
      (server.monthly_limit !== null && usage.monthly + calls > server.monthly_limit)) throw new McpError('quota');
}

export async function checkProposedMcp(db, actor, turn, demand, policy, total) {
  const services = new Map();
  const ordered = [...demand].sort(([a], [b]) => a.server_id.localeCompare(b.server_id));
  for (const [offer, count] of ordered) {
    const server = await liveOffer(db, offer, actor, { lock: true });
    requireTurnCapacity(await turnUsage(db, turn, offer), server, policy, count, total);
    services.set(server.id, { server, calls: count + (services.get(server.id)?.calls ?? 0) });
  }
  for (const { server, calls } of services.values()) await requireServiceQuota(db, server, calls);
}

export async function reserveMcp(pool, actor, turn, offer, key, attempt, signal, policy, authorize) {
  return withTransaction(pool, async db => {
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 615063))', [turn]);
    signal.throwIfAborted();
    if (authorize) await authorize(db, signal);
    const server = await liveOffer(db, offer, actor, { lock: true, preflight: true });
    const used = await turnUsage(db, turn, offer, key, attempt);
    if (used.repeated) throw new McpError('duplicate');
    requireTurnCapacity(used, server, policy);
    await requireServiceQuota(db, server, 1);
    const row = await first(db, `INSERT INTO mcp_calls(server_id,tool_id,server_revision,kind,turn_id,call_key,attempt)
      VALUES ($1,$2,$3,'tool',$4,$5,$6) RETURNING id`, [server.id, offer.id, server.execution_revision, turn, key, attempt]);
    return { server, id: row.id, queued: used.queued };
  });
}

export async function waitForMcpSettlement(pool, turnId, { server, id }, signal) {
  // Reservations are ordered by the turn lock. Poll committed outcomes without holding a client or a row lock.
  while (!signal.aborted) {
    const prior = await first(pool, `SELECT 1 FROM mcp_calls
      WHERE turn_id=$1 AND server_id=$2 AND kind='tool' AND id<$3 AND outcome IS NULL LIMIT 1`, [turnId, server.id, id]);
    if (!prior) return;
    await delay(25, undefined, { signal, ref: false });
  }
  signal.throwIfAborted();
}

export function periodicRevocation(pool, offer, actor, controller, dispatched) {
  let pending = false;
  const timer = setInterval(async () => {
    if (pending || controller.signal.aborted) return;
    pending = true;
    try {
      await liveOffer(pool, offer, actor, { dispatched: true, preflight: !dispatched() });
    } catch (error) {
      controller.abort(error);
    } finally {
      pending = false;
    }
  }, 250).unref();
  const unwatch = actor.viewer.observe(() => controller.abort(new McpError('revoked')));
  return () => {
    clearInterval(timer);
    unwatch();
  };
}
