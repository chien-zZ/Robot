import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { problem } from './http-errors.mjs';
import { seal, unseal } from './console-store.mjs';
import { first, rows, withTransaction } from './storage-query.mjs';
import { checkedServer, mcpId, requireAccess, resolveServer, revisionOf, stale } from './mcp-store.mjs';
import { mcpInvalid } from './mcp-config.mjs';
import { mcpAddresses } from './mcp-endpoint.mjs';
import { requestMcp } from './mcp-http.mjs';

const randomToken = () => randomBytes(32).toString('base64url');
const digest = value => createHash('sha256').update(value).digest('base64url');
const returnIdFor = (key, state) => createHmac('sha256', key).update('mcp-return\0' + state).digest('base64url');
const validToken = token => typeof token === 'string' && /^[\x21-\x7e]{1,4096}$/u.test(token);
const denied = () => problem(403, '当前账号无法连接该服务。');
export const invalidOAuth = () => problem(422, '外部授权失败，请重新连接。', { code: 'MCP_OAUTH' });
const retryOAuth = () => problem(503, '授权服务暂不可用，请稍后重试。', { code: 'MCP_OAUTH_RETRY', retryable: true });
const hasPersonal = "EXISTS (SELECT 1 FROM mcp_tools t WHERE t.server_id=s.id AND t.state='approved' AND t.personal)";
export const liveAccess = '(g.access_expires_at IS NULL OR g.access_expires_at>clock_timestamp())';
const grantWindow = '(g.expires_at IS NULL OR g.expires_at>clock_timestamp())';
export const liveGrant = `${grantWindow} AND ${liveAccess}`;
export const renewableGrant = `${grantWindow} AND (${liveAccess} OR (g.expires_at IS NOT NULL AND g.refresh_secret IS NOT NULL))`;

// Same visibility as the personal connection list. Never fetch credentials or unoffered tool definitions.
export async function connectionGaps(pool, actor) {
  const gaps = await rows(pool, `SELECT s.id, g.grant_id IS NOT NULL AS expired
    FROM mcp_servers s LEFT JOIN mcp_grants g ON g.server_id=s.id AND g.account_id=$1
    WHERE s.enabled AND s.deleted_at IS NULL AND ${hasPersonal}
      AND (g.grant_id IS NULL OR g.expires_at<=clock_timestamp()
        OR (g.refresh_secret IS NULL AND g.access_expires_at<=clock_timestamp()))`, [actor.id]);
  if (gaps.length && !await requireAccess(pool, actor)) throw denied();
  return new Map(gaps.map(row => [row.id, row.expired ? 'expired' : 'required']));
}

function expectAccount(actor, accountId) {
  if (mcpId(accountId, 'accountId') !== actor.id) throw stale();
}

export function oauthResponse(query) {
  const state = query.get('state');
  if (!state || query.getAll('state').length !== 1) throw invalidOAuth();
  if (query.has('error')) {
    if (!query.get('error') || query.getAll('error').length !== 1 || query.has('code')) throw invalidOAuth();
    return { error: 'access_denied', state };
  }
  const code = query.get('code');
  if (!code || code.length > 4096 || query.getAll('code').length !== 1) throw invalidOAuth();
  return { code, state };
}

async function requirePersonal(db, actor, id, revision) {
  if (!await requireAccess(db, actor, false, true)) throw denied();
  const server = await checkedServer(db, id, revision, true);
  if (!server.enabled || !await first(db, 'SELECT 1 FROM mcp_servers s WHERE id=$1 AND ' + hasPersonal, [id])) throw denied();
  return server;
}

function accountProfile(key, server, account, ...credentials) {
  const { id, display_name: name } = account ?? {};
  if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:@-]{0,127}$/u.test(id)) return;
  if (typeof name !== 'string' || name !== name.trim() || !/^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._'’·()（）-]{0,79}$/u.test(name)) return;
  try { credentials.push(resolveServer(key, server).credential); }
  catch { return; }
  for (const value of [id, name]) {
    if (/\p{Default_Ignorable_Code_Point}|bearer|password|secret|token|api[ _-]?key|authorization|^eyJ[\w-]+\./iu.test(value)) return;
    if (credentials.some(secret => typeof secret === 'string' && secret && value.includes(secret))) return;
  }
  return { id, display_name: name };
}

function grantKey(key, owner, server, grant, purpose) {
  return createHmac('sha256', key).update([purpose, owner, server, grant].join('\0')).digest();
}

export function refreshCredential(key, { account_id, id, grant_id, refresh_secret }) {
  if (refresh_secret) return unseal(grantKey(key, account_id, id, grant_id, 'mcp-refresh'), refresh_secret);
}

function publicConnection(key, owner, { grant_id, account_profile, secret, ...server }) {
  if (!server.connected || !server.oauth || !grant_id || !account_profile) return server;
  try {
    const plaintext = unseal(grantKey(key, owner, server.id, grant_id, 'mcp-account'), account_profile);
    const account = accountProfile(key, { secret }, JSON.parse(plaintext));
    if (account) server.boundAccount = { id: account.id, displayName: account.display_name };
  } catch {
    // A damaged or transplanted profile must never identify the grant.
  }
  return server;
}

async function replaceGrant(db, key, actor, server, { secret, expiresAt, profile, seconds, refresh, started }) {
  if (!validToken(secret)) throw mcpInvalid('secret');
  if (expiresAt != null && (typeof expiresAt !== 'string' || !(Date.parse(expiresAt) > Date.now()))) throw mcpInvalid('expiresAt');
  actor.viewer.assertLive();
  await db.query('DELETE FROM mcp_oauth_states WHERE account_id=$1 AND server_id=$2', [actor.id, server.id]);
  const grantId = randomUUID();
  const refreshKey = grantKey(key, actor.id, server.id, grantId, 'mcp-refresh');
  const grant = await first(db, `INSERT INTO mcp_grants(account_id,server_id,secret,expires_at,access_expires_at,refresh_secret,grant_id)
    SELECT $1,$2,$3,CASE WHEN $5::int IS NULL THEN $4::timestamptz ELSE statement_timestamp()+$6*interval '1 hour' END,
      $9::timestamptz+$5*interval '1 second',$7,$8
    WHERE $5::int IS NULL OR $7::text IS NOT NULL OR $9::timestamptz+$5*interval '1 second'>clock_timestamp()
    ON CONFLICT (account_id,server_id) DO UPDATE SET secret=excluded.secret,expires_at=excluded.expires_at,grant_id=excluded.grant_id,
      access_expires_at=excluded.access_expires_at,refresh_secret=excluded.refresh_secret
    RETURNING to_jsonb(mcp_grants) ? 'account_profile' AS supports_profile`,
  [actor.id, server.id, seal(key, secret), expiresAt == null ? null : new Date(expiresAt), seconds, server.oauth_hours,
    refresh ? seal(refreshKey, refresh) : null, grantId, started]);
  if (!grant) return;
  if (grant.supports_profile) {
    const encrypted = profile ? seal(grantKey(key, actor.id, server.id, grantId, 'mcp-account'), JSON.stringify(profile)) : null;
    await db.query('UPDATE mcp_grants SET account_profile=$4 WHERE account_id=$1 AND server_id=$2 AND grant_id=$3',
      [actor.id, server.id, grantId, encrypted]);
  }
  return { ok: true };
}

async function oauthAddresses(endpoint, signal) {
  try {
    return await Promise.race([mcpAddresses(endpoint, { signal }),
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(invalidOAuth()), { once: true }))]);
  } catch { throw invalidOAuth(); }
}

async function exchange(key, server, actor, { code, verifier, state, refresh, beforeSend }) {
  const { tokenEndpoint, clientId, redirectUri } = server.oauth;
  const signal = AbortSignal.timeout(Math.min(server.execution_ms, 10000));
  const addresses = await oauthAddresses(tokenEndpoint, signal).catch(() => { throw retryOAuth(); });
  const grant = refresh ? { grant_type: 'refresh_token', refresh_token: refresh }
    : { grant_type: 'authorization_code', redirect_uri: redirectUri, code, code_verifier: verifier };
  const data = new URLSearchParams({ client_id: clientId, resource: server.endpoint, ...grant }).toString();
  const response = await requestMcp(new URL(tokenEndpoint), {
    addresses, signal, data, connectMs: server.connect_ms, method: 'token',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(data), accept: 'application/json' },
    beforeSend: async (_, send) => {
      await beforeSend?.();
      if (!actor.viewer.live()) throw denied();
      send();
    },
  });
  try {
    if (response.statusCode >= 500 || [408, 429].includes(response.statusCode)) throw retryOAuth();
    if (!/^application\/json\b/iu.test(response.headers['content-type'])) throw invalidOAuth();
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response) {
      bytes += chunk.length;
      if (bytes > 16384) throw invalidOAuth();
      chunks.push(chunk);
    }
    let token;
    try { token = JSON.parse(Buffer.concat(chunks).toString()); }
    catch { throw invalidOAuth(); }
    if (['temporarily_unavailable', 'server_error'].includes(token?.error)) throw retryOAuth();
    if (response.statusCode !== 200 || !validToken(token?.access_token) || typeof token.token_type !== 'string' || !/^bearer$/iu.test(token.token_type) ||
        !Number.isSafeInteger(token.expires_in) || token.expires_in <= 0 || token.expires_in > 2147483647 ||
        (token.refresh_token !== undefined && !validToken(token.refresh_token))) throw invalidOAuth();
    const profile = accountProfile(key, server, token.mcp_account, token.access_token, token.refresh_token, token.id_token, code, verifier, state);
    return { secret: token.access_token, seconds: token.expires_in, refresh: token.refresh_token ?? refresh, profile };
  } finally { response.destroy(); }
}

const due = `g.expires_at>clock_timestamp() AND g.access_expires_at<=clock_timestamp() AND g.refresh_secret IS NOT NULL
  AND s.enabled AND s.deleted_at IS NULL AND s.oauth IS NOT NULL AND ${hasPersonal}`;

async function renew(db, key, actor, { server_id, grant_id }, signal, protect) {
  // Only other renewals wait on this lock. Reconnect, revoke and configuration changes can proceed during I/O.
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 615064))', [grant_id]);
  const params = [actor.id, server_id, grant_id];
  const current = () => first(db, `SELECT s.*,g.refresh_secret,g.secret AS previous,clock_timestamp() AS started
    FROM mcp_grants g JOIN mcp_servers s ON s.id=g.server_id
    WHERE g.account_id=$1 AND g.server_id=$2 AND g.grant_id=$3 AND ${due}`, params);
  const server = await current();
  if (!server || signal?.aborted || !await requireAccess(db, actor)) return;
  const beforeSend = async () => {
    if (!await requireAccess(db, actor) || !(await current())) throw stale();
    signal?.throwIfAborted();
  };
  const fence = `WHERE account_id=$1 AND server_id=$2 AND grant_id=$3 AND refresh_secret=$4
    AND expires_at>clock_timestamp() AND access_expires_at<=clock_timestamp()`;
  const refreshKey = grantKey(key, actor.id, server_id, grant_id, 'mcp-refresh');
  let token;
  try {
    const refresh = unseal(refreshKey, server.refresh_secret);
    if (!validToken(refresh)) throw invalidOAuth();
    protect?.(grant_id, unseal(key, server.previous), refresh);
    token = await exchange(key, server, actor, { refresh, beforeSend });
    protect?.(grant_id, token.secret, token.refresh);
  } catch (error) {
    // An invalid credential requires reconnect. Leave a transient transport failure retryable.
    if (error.details?.code === 'MCP_OAUTH') {
      await db.query(`UPDATE mcp_grants SET refresh_secret=NULL ${fence}`, [...params, server.refresh_secret]);
    } else if (error.status === 403 || error.status === 409) {
      throw error;
    } else if (await current()) {
      return 'retry';
    }
    return;
  }
  // A submitted exchange may rotate the refresh token even if the caller has since cancelled.
  const updated = await first(db, `UPDATE mcp_grants SET secret=$5,refresh_secret=$6,access_expires_at=$8::timestamptz+$7*interval '1 second'
    ${fence} RETURNING access_expires_at<=clock_timestamp() AS expired`,
  [...params, server.refresh_secret, seal(key, token.secret), seal(refreshKey, token.refresh), token.seconds, server.started]);
  if (updated?.expired) return 'retry';
}

export async function renewGrants(pool, key, actor, { grantId, toolIds, pins, allowPartial = false, signal, protect } = {}) {
  const grants = await rows(pool, `SELECT g.server_id,g.grant_id FROM mcp_grants g JOIN mcp_servers s ON s.id=g.server_id
    WHERE g.account_id=$1 AND ($2::uuid IS NULL OR g.grant_id=$2) AND ${due}
      AND ($4::jsonb IS NULL OR g.grant_id::text=($4::jsonb->>g.server_id::text))
      AND ($3::uuid[] IS NULL OR EXISTS (SELECT 1 FROM mcp_tools t
        WHERE t.server_id=s.id AND t.personal AND t.state='approved' AND t.id=ANY($3)))`, [actor.id, grantId, toolIds, pins]);
  const results = await Promise.all(grants.map(grant => withTransaction(pool, db => renew(db, key, actor, grant, signal, protect))));
  if (!allowPartial && results.includes('retry')) throw retryOAuth();
}

async function beginOAuth(db, key, actor, server, host) {
  const oauth = server.oauth;
  if (!oauth || new URL(oauth.redirectUri).host !== host) throw invalidOAuth();
  const signal = AbortSignal.timeout(server.connect_ms);
  await Promise.all([oauth.authorizationEndpoint, oauth.tokenEndpoint].map(endpoint => oauthAddresses(endpoint, signal)));
  const state = randomToken(), verifier = randomToken();
  const url = new URL(oauth.authorizationEndpoint);
  url.search = new URLSearchParams({ response_type: 'code', client_id: oauth.clientId, redirect_uri: oauth.redirectUri,
    state, code_challenge_method: 'S256', code_challenge: digest(verifier), resource: server.endpoint,
    ...(oauth.scope && { scope: oauth.scope }) });
  await db.query('DELETE FROM mcp_oauth_states WHERE account_id=$1 AND server_id=$2', [actor.id, server.id]);
  await db.query('INSERT INTO mcp_oauth_states(account_id,server_id,revision,credential_version,state_hash,verifier) VALUES ($1,$2,$3,$4,$5,$6)',
    [actor.id, server.id, server.revision, actor.version, digest(state), seal(key, verifier)]);
  return { authorizationUrl: url.href, returnId: returnIdFor(key, state) };
}

export function mcpConnections(pool, key) {
  function change(actor, id, data, work) {
    expectAccount(actor, data.accountId);
    return withTransaction(pool, async db => work(db, await requirePersonal(db, actor, mcpId(id), revisionOf(data))));
  }
  return {
    async list(actor, expectedAccountId) {
      if (expectedAccountId !== undefined) expectAccount(actor, expectedAccountId);
      if (!await requireAccess(pool, actor)) throw denied();
      await renewGrants(pool, key, actor);
      const servers = await rows(pool, 'SELECT s.id,s.name,s.revision,s.secret,s.oauth IS NOT NULL AS oauth,' +
        "g.grant_id,to_jsonb(g)->>'account_profile' AS account_profile," +
        `g.grant_id IS NOT NULL AND ${liveGrant} AS connected,
        least(g.expires_at,CASE WHEN g.refresh_secret IS NULL THEN g.access_expires_at END) AS "expiresAt" ` +
        'FROM mcp_servers s LEFT JOIN mcp_grants g ON g.server_id=s.id AND g.account_id=$1 ' +
        'WHERE s.enabled AND s.deleted_at IS NULL AND ' + hasPersonal + ' ORDER BY s.name,s.id', [actor.id]);
      return { accountId: actor.id, servers: servers.map(server => publicConnection(key, actor.id, server)) };
    },
    connect: (actor, id, data) => change(actor, id, data, (db, server) =>
      replaceGrant(db, key, actor, server, { secret: data.secret, expiresAt: data.expiresAt })),
    revoke: (actor, id, data) => change(actor, id, data, async (db, server) => {
      await db.query('DELETE FROM mcp_oauth_states WHERE account_id=$1 AND server_id=$2', [actor.id, server.id]);
      await db.query('DELETE FROM mcp_grants WHERE account_id=$1 AND server_id=$2', [actor.id, server.id]);
      return { ok: true };
    }),
    oauth: (actor, id, data, host) => change(actor, id, data, (db, server) => beginOAuth(db, key, actor, server, host)),
    async callback(actor, query, host) {
      const { code, state: rawState } = oauthResponse(query);
      const params = [actor.id, actor.version, digest(rawState)];
      const state = await first(pool, `SELECT server_id,revision,account_id AS "accountId" FROM mcp_oauth_states
        WHERE account_id=$1 AND credential_version=$2 AND state_hash=$3`,
        params);
      if (!state) throw stale();
      const result = await change(actor, state.server_id, state, async (db, server) => {
        const pending = await first(db, 'DELETE FROM mcp_oauth_states WHERE account_id=$1 AND credential_version=$2 AND state_hash=$3 ' +
          'AND expires_at>clock_timestamp() RETURNING verifier,clock_timestamp() AS started', params);
        if (!pending || !server.oauth || new URL(server.oauth.redirectUri).host !== host) throw stale();
        // Commit the one-time deletion even if authorization was denied or the exchange fails.
        if (!code) return;
        const verifier = unseal(key, pending.verifier);
        const token = await exchange(key, server, actor, { code, verifier, state: rawState }).catch(() => null);
        if (token) return replaceGrant(db, key, actor, server, { ...token, started: pending.started });
      });
      actor.viewer.assertLive();
      return { connected: Boolean(result), returnId: returnIdFor(key, rawState) };
    },
  };
}
