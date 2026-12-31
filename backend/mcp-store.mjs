import { problem } from './http-errors.mjs';
import { seal, unseal } from './console-store.mjs';
import { first, rows } from './storage-query.mjs';
import { mcpInvalid, storedMcpLimits } from './mcp-config.mjs';
import { externalName } from './mcp-catalog.mjs';
import { McpError } from './mcp-transport.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
const maxEnabledTools = 64;
const toolLimit = field => problem(422, `最多可启用 ${maxEnabledTools} 个 MCP 工具。`, { field, code: 'MCP_TOOL_LIMIT' });
export const stale = () => problem(409, 'MCP 配置已更改，请刷新后重试。', { code: 'MCP_STALE' });
export const missing = () => problem(404, '未找到 MCP 服务。');
export const mcpId = (id, field = 'id') => {
  if (typeof id !== 'string' || !uuid.test(id)) throw mcpInvalid(field);
  return id.toLowerCase();
};

export function revisionOf(data) {
  if (!Number.isSafeInteger(data?.revision) || data.revision < 1) throw mcpInvalid('revision');
  return data.revision;
}

export async function requireAccess(db, actor, admin = false, lock = false) {
  if (!actor?.viewer?.live() || !Number.isSafeInteger(actor.version)) return false;
  const row = await first(db, `SELECT role FROM console_accounts WHERE id=$1 AND status='active' AND NOT must_change_password
    AND NOT is_temporary AND credential_version=$2 ${lock ? 'FOR SHARE' : ''}`, [actor.id, actor.version]);
  return Boolean(row && (!admin || row.role === 'admin') && actor.viewer.live());
}

export async function requireAdmin(db, actor, lock = false) {
  if (!await requireAccess(db, actor, true, lock)) throw problem(403, '需要当前管理员权限。');
}

export const getServer = (db, id, lock = false) =>
  first(db, `SELECT * FROM mcp_servers WHERE id=$1 AND deleted_at IS NULL ${lock ? 'FOR UPDATE' : ''}`, [id]);
export const getTools = (db, id) => rows(db, 'SELECT * FROM mcp_tools WHERE server_id=$1 ORDER BY remote_name', [id]);

export function publicServer(row, health = {}) {
  return {
    id: row.id, name: row.name, notes: row.notes, endpoint: row.endpoint, enabled: row.enabled, revision: row.revision,
    responsibility: row.responsibility, responsibilityStale: row.responsibility_stale,
    auth: { mode: row.auth_mode, name: row.auth_name, configured: Boolean(row.secret) },
    oauth: row.oauth ?? null, oauthHours: row.oauth_hours,
    queryParams: row.query_params, extraHeaders: row.extra_headers,
    limits: storedMcpLimits(row),
    discoveredAt: row.discovered_at, health: { status: health.status ?? 'unchecked', checkedAt: health.checked_at ?? null,
      authBlocked: Boolean(health.auth_blocked_at),
      nextCheckAt: row.enabled && row.health_interval_seconds && !health.auth_blocked_at ? health.next_check_at ?? null : null,
      cooldownUntil: health.cooldown_until ?? null },
  };
}

export function publicTool({ id, name, remote_name, definition, state, fingerprint, attested_fingerprint, personal, risk }) {
  const supported = Boolean(definition.schema && state !== 'missing');
  const canRead = supported && definition.readOnly !== 'blocked' && !definition.helpers;
  const canWrite = supported && definition.writable === true;
  return { ...(id && { id, state, modelName: externalName(id), readOnlyAttested: Boolean(attested_fingerprint) }),
    name: name ?? remote_name, description: definition.description, schema: definition.schema,
    fingerprint, readOnly: definition.readOnly, selectable: canRead, canRead, canWrite,
    personal: Boolean(personal), risk: risk ?? null, access: risk ? 'write' : 'read', helpers: definition.helpers ?? null };
}
export const publicTools = tools => tools.map(publicTool);

export function resolveServer(key, row) {
  return { ...row, credential: unseal(key, row.secret) };
}

export function configValues(key, config, previous) {
  const { name, notes, endpoint, auth, queryParams, extraHeaders, limits, hardChange } = config;
  const secret = auth.mode === 'none' ? null : auth.value !== undefined ? seal(key, auth.value) : previous.secret;
  return [
    name, notes, endpoint, auth.mode, auth.name, secret, queryParams, limits.connectMs, limits.executionMs,
    limits.callsPerTurn, limits.resultBytes, limits.dailyLimit, limits.monthlyLimit, limits.healthIntervalSeconds,
    limits.healthDailyLimit, extraHeaders, limits.consecutiveFailures, config.oauth, config.responsibility, config.oauthHours, hardChange,
  ];
}

export function draftServer(key, config, previous) {
  const { endpoint, auth, queryParams, extraHeaders, limits } = config;
  return { endpoint, oauth: config.oauth, auth_mode: auth.mode, auth_name: auth.name, query_params: queryParams, extra_headers: extraHeaders,
    connect_ms: limits.connectMs,
    execution_ms: limits.executionMs, credential: auth.value ?? (auth.mode === 'none' ? '' : unseal(key, previous.secret)) };
}

export async function keepServer(db, values, previous) {
  if (!previous) {
    return first(db, `INSERT INTO mcp_servers(name,notes,endpoint,auth_mode,auth_name,secret,query_params,connect_ms,
      execution_ms,calls_per_turn,result_bytes,daily_limit,monthly_limit,health_interval_seconds,health_daily_limit,extra_headers,
      consecutive_failures,oauth,responsibility,oauth_hours)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
      RETURNING *`, values.slice(0, -1));
  }
  return first(db, `UPDATE mcp_servers SET name=$1,notes=$2,endpoint=$3,auth_mode=$4,auth_name=$5,secret=$6,query_params=$7,
    connect_ms=$8,execution_ms=$9,calls_per_turn=$10,result_bytes=$11,daily_limit=$12,monthly_limit=$13,health_interval_seconds=$14,
    health_daily_limit=$15,extra_headers=$16,consecutive_failures=$17,revision=revision+1,
    oauth=$18,responsibility=$19,oauth_hours=$20,responsibility_stale=($19<>'' AND responsibility=$19 AND (responsibility_stale OR $21)),
    execution_revision=execution_revision+$21::boolean::int,
    enabled=enabled AND NOT $21,discovered_at=CASE WHEN $21 THEN NULL ELSE discovered_at END WHERE id=$22 RETURNING *`,
  [...values, previous.id]);
}

export async function catalogSnapshot(db, id, tools, priorResponsibility) {
  if (priorResponsibility) {
    const previous = (await getTools(db, id)).filter(tool => tool.state !== 'missing');
    const current = new Map(tools.map(tool => [tool.name, tool.fingerprint]));
    if (previous.length !== tools.length || previous.some(tool => current.get(tool.remote_name) !== tool.fingerprint)) {
      await db.query('UPDATE mcp_servers SET responsibility_stale=true WHERE id=$1', [id]);
    }
  }
  const unchanged = "mcp_tools.fingerprint=excluded.fingerprint AND excluded.definition->'schema'->>'type'='object'";
  await db.query(`INSERT INTO mcp_tools(server_id, remote_name, definition, fingerprint)
    SELECT $1, name, definition, fingerprint
      FROM jsonb_to_recordset($2) AS discovered(name text, definition jsonb, fingerprint text)
    ON CONFLICT (server_id, remote_name) DO UPDATE SET definition=excluded.definition,fingerprint=excluded.fingerprint,
      state=CASE WHEN mcp_tools.state<>'missing' AND ${unchanged} THEN mcp_tools.state ELSE 'held' END,
      risk=CASE WHEN ${unchanged} THEN mcp_tools.risk END,
      attested_fingerprint=CASE WHEN ${unchanged} THEN mcp_tools.attested_fingerprint END,
      execution_revision=mcp_tools.execution_revision+CASE WHEN ${unchanged} THEN 0 ELSE 1 END`, [id, JSON.stringify(tools)]);
  await db.query(`UPDATE mcp_tools SET state='missing',risk=NULL,attested_fingerprint=NULL,execution_revision=execution_revision+1
    WHERE server_id=$1 AND state<>'missing' AND NOT(remote_name=ANY($2::text[]))`, [id, tools.map(tool => tool.name)]);
}

export async function enforceMcpOfferLimit(db, field) {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('mcp-enabled-tools', 615063))");
  const { count } = await first(db, `SELECT count(*)::int AS count FROM mcp_tools t JOIN mcp_servers s ON s.id=t.server_id
    WHERE t.state='approved' AND s.enabled AND s.deleted_at IS NULL`);
  if (count > maxEnabledTools) throw toolLimit(field);
}

export async function selectCatalog(db, serverId, selections) {
  if (!Array.isArray(selections)) throw mcpInvalid('selections');
  if (selections.length > maxEnabledTools) throw toolLimit('selections');
  const selected = new Map();
  for (const selection of selections) {
    if (typeof selection?.name !== 'string' || typeof selection.fingerprint !== 'string' || !/^[a-f0-9]{64}$/u.test(selection.fingerprint)
      || (selection.attestedReadOnly !== undefined && typeof selection.attestedReadOnly !== 'boolean')
      || selected.has(selection.name)) throw mcpInvalid('selections');
    selected.set(selection.name, selection);
  }
  for (const tool of await getTools(db, serverId)) {
    const choice = selected.get(tool.remote_name);
    if (choice && (choice.fingerprint !== tool.fingerprint || tool.state === 'missing')) throw stale();
    const { canWrite, canRead, readOnly } = publicTool(tool);
    const write = choice?.access === 'write';
    const attested = !write && readOnly === 'attestation_required' && choice?.attestedReadOnly === true;
    const personal = write || Boolean(choice && (choice.personal ?? tool.personal));
    const risk = write ? choice.risk : null;
    if (choice && choice.personal !== undefined && typeof choice.personal !== 'boolean') throw mcpInvalid('selections');
    if (write) {
      if (!canWrite || choice.attestedReadOnly || choice.personal === false || !['R1', 'R2'].includes(risk)) throw mcpInvalid('selections');
    } else if (choice && (!canRead || ![undefined, 'read'].includes(choice.access) || choice.risk != null ||
        (readOnly !== 'declared' && !attested))) throw mcpInvalid('selections');
    const state = choice ? 'approved' : tool.state === 'approved' ? 'off' : tool.state;
    if (state !== tool.state || personal !== tool.personal || risk !== tool.risk) {
      await db.query(`UPDATE mcp_tools SET state=$2,attested_fingerprint=$3,personal=$4,risk=$5,dispatch_revision=dispatch_revision+1,
        execution_revision=execution_revision+(personal<>$4 OR risk IS DISTINCT FROM $5)::int WHERE id=$1`,
      [tool.id, state, attested ? tool.fingerprint : null, personal, risk]);
    }
    selected.delete(tool.remote_name);
  }
  if (selected.size) throw stale();
  if ((await getServer(db, serverId))?.enabled) await enforceMcpOfferLimit(db, 'selections');
}

export async function checkedServer(db, id, revision, lock = false) {
  const server = await getServer(db, id, lock);
  if (!server) throw missing();
  if (server.revision !== revision) throw stale();
  return server;
}

export function adminUpstream(error) {
  if (!(error instanceof McpError)) throw error;
  const status = error.code === 'rate_limited' ? 429 : error.code === 'cancelled' || error.code === 'revoked' ? 409 : 422;
  throw problem(status, 'MCP 服务检查失败。', { field: 'endpoint', code: 'MCP_' + error.code.toUpperCase() });
}
