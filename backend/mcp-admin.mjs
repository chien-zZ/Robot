import { problem } from './http-errors.mjs';
import { first, rows, withTransaction } from './storage-query.mjs';
import { defaultOAuthHours, mcpConfig, mcpDefaults, mcpInvalid, mcpLimitBounds } from './mcp-config.mjs';
import { hourOptions } from './session-policy.mjs';
import { normalizeCatalog } from './mcp-catalog.mjs';
import { boundDraft, draftBinding, saveDraft } from './mcp-drafts.mjs';
import { generateResponsibility } from './mcp-responsibility.mjs';
import { discoverMcp, McpError } from './mcp-transport.mjs';
import {
  adminUpstream, catalogSnapshot, checkedServer, configValues, draftServer, enforceMcpOfferLimit, getServer, getTools,
  keepServer, mcpId, missing, publicServer, publicTools, requireAdmin, resolveServer, revisionOf, selectCatalog,
} from './mcp-store.mjs';
import { blockMcpAuth, getHealth, rearmHealth, windowUsage } from './mcp-health.mjs';

async function clearGrants(db, id, onlyUnused = false) {
  if (onlyUnused && await first(db, "SELECT 1 FROM mcp_tools WHERE server_id=$1 AND state='approved' AND personal", [id])) return;
  await db.query('DELETE FROM mcp_grants WHERE server_id=$1', [id]);
  await db.query('DELETE FROM mcp_oauth_states WHERE server_id=$1', [id]);
}

export function mcpAdmin(pool, key, health, transport) {
  const edit = (actor, id, data, change) => withTransaction(pool, async db => {
    await requireAdmin(db, actor, true);
    const server = await checkedServer(db, mcpId(id), revisionOf(data), true);
    return change(db, server);
  });

  async function discovery(actor, settings, saved, signal, savedCredentials) {
    try {
      const catalog = await discoverMcp(settings, { ...transport, signal,
        beforeSend: (_method, send) => withTransaction(pool, async db => {
          await requireAdmin(db, actor, true);
          if (saved) {
            const current = await getServer(db, saved.id, true);
            if (current?.execution_revision !== saved.execution_revision) throw new McpError('revoked');
          }
          send();
        }),
      });
      return normalizeCatalog(catalog, settings);
    } catch (error) {
      if (error.code === 'auth' && savedCredentials && saved) {
        await withTransaction(pool, async db => {
          const current = await getServer(db, saved.id, true);
          if (current?.execution_revision === saved.execution_revision) await blockMcpAuth(db, saved.id);
        });
      }
      return adminUpstream(error);
    }
  }

  async function detail(id, db = pool) {
    const server = await getServer(db, mcpId(id));
    if (!server) throw missing();
    return { server: publicServer(server, await getHealth(db, server.id)) };
  }

  return {
    async list() {
      const servers = await rows(pool, `SELECT s.*,to_jsonb(h) AS health FROM mcp_servers s LEFT JOIN mcp_health h ON h.server_id=s.id
        WHERE s.deleted_at IS NULL ORDER BY s.name,s.id`);
      return { servers: servers.map(server => publicServer(server, server.health ?? {})), defaults: mcpDefaults,
        limitBounds: mcpLimitBounds, oauthHourOptions: hourOptions, defaultOAuthHours };
    },
    detail,
    generate: (actor, data, signal, store) => generateResponsibility(store, actor, data, signal),
    async tools(id) {
      const { server } = await detail(id);
      return { revision: server.revision, tools: publicTools(await getTools(pool, server.id)) };
    },
    async metrics(id) {
      const { server } = await detail(id);
      const records = await rows(pool, `SELECT kind,coalesce(outcome,'pending') AS outcome,${windowUsage}
        FROM mcp_calls WHERE server_id=$1 GROUP BY kind,outcome ORDER BY kind,outcome`, [server.id]);
      return { records };
    },
    async test(actor, data, signal) {
      const server = data.id === undefined ? undefined : await checkedServer(pool, mcpId(data.id), revisionOf(data));
      const config = mcpConfig(data, server);
      const settings = draftServer(key, config, server);
      const start = performance.now();
      const { started_at: startedAt } = await first(pool, 'SELECT clock_timestamp()::text AS started_at');
      const tools = await discovery(actor, settings, server, signal, !config.hardChange);
      const draft = await withTransaction(pool, async db => {
        await requireAdmin(db, actor, true);
        if (server) await checkedServer(db, server.id, server.revision, true);
        return saveDraft(db, actor, draftBinding(key, actor, server, settings), tools, startedAt);
      });
      return { status: 'ok', checkedAt: draft.discovered_at, latencyMs: Math.round(performance.now() - start),
        draftId: draft.id, expiresAt: draft.expires_at, tools: publicTools(tools), oauthHours: config.oauthHours };
    },
    ...serverChanges({ pool, key, health, edit, detail, discovery }),
  };
}

function serverChanges({ pool, key, health, edit, detail, discovery }) {
  return {
    async save(actor, data) {
      try {
        return await withTransaction(pool, async db => {
          await requireAdmin(db, actor, true);
          const previous = data.id === undefined ? undefined : await checkedServer(db, mcpId(data.id), revisionOf(data), true);
          const config = mcpConfig(data, previous);
          if (data.draftId === undefined && data.selections !== undefined) throw mcpInvalid('draftId');
          const draft = data.draftId === undefined ? null : await boundDraft(db, actor, key, previous, config, data.draftId, true);
          const server = await keepServer(db, configValues(key, config, previous), previous);
          if (config.hardChange && previous) {
            await clearGrants(db, server.id);
            await db.query(`UPDATE mcp_tools SET state='missing',risk=NULL,attested_fingerprint=NULL,execution_revision=execution_revision+1
              WHERE server_id=$1`, [server.id]);
          }
          if (draft) {
            await catalogSnapshot(db, server.id, draft.tools, previous?.responsibility === config.responsibility && config.responsibility);
            await selectCatalog(db, server.id, data.selections);
            await clearGrants(db, server.id, true);
            await db.query('UPDATE mcp_servers SET discovered_at=$2 WHERE id=$1', [server.id, draft.discovered_at]);
          }
          if (config.hardChange || server.health_interval_seconds !== previous.health_interval_seconds
            || server.health_daily_limit !== previous.health_daily_limit) {
            const changedCredentials = !previous || config.auth.mode !== previous.auth_mode || config.auth.name !== previous.auth_name
              || (config.auth.value !== undefined && config.auth.value !== resolveServer(key, previous).credential);
            await rearmHealth(db, server, config.hardChange, changedCredentials);
          }
          return detail(server.id, db);
        });
      } catch (error) {
        if (error.code === '23505') throw problem(409, '此 MCP 地址已配置。', { code: 'MCP_ENDPOINT_EXISTS' });
        throw error;
      }
    },
    async refresh(actor, id, data, signal) {
      const server = await checkedServer(pool, mcpId(id), revisionOf(data));
      const tools = await discovery(actor, resolveServer(key, server), server, signal, true);
      return edit(actor, id, data, async db => {
        await catalogSnapshot(db, server.id, tools, server.responsibility);
        await clearGrants(db, server.id, true);
        const next = await first(db, 'UPDATE mcp_servers SET discovered_at=now(),revision=revision+1 WHERE id=$1 RETURNING *', [server.id]);
        return { revision: next.revision, discoveredAt: next.discovered_at, responsibilityStale: next.responsibility_stale,
          tools: publicTools(await getTools(db, server.id)) };
      });
    },
    select: (actor, id, data) => edit(actor, id, data, async (db, server) => {
      await selectCatalog(db, server.id, data.selections);
      await clearGrants(db, server.id, true);
      const next = await first(db, 'UPDATE mcp_servers SET revision=revision+1 WHERE id=$1 RETURNING revision', [server.id]);
      return { revision: next.revision, tools: publicTools(await getTools(db, server.id)) };
    }),
    status: (actor, id, data) => edit(actor, id, data, async (db, server) => {
      if (typeof data.enabled !== 'boolean') throw mcpInvalid('enabled');
      if (!data.enabled) await clearGrants(db, server.id);
      if (server.enabled === data.enabled) return detail(server.id, db);
      const next = await first(db, `UPDATE mcp_servers SET enabled=$2,revision=revision+1,dispatch_revision=dispatch_revision+1
        WHERE id=$1 RETURNING *`, [server.id, data.enabled]);
      if (next.enabled) await enforceMcpOfferLimit(db, 'enabled');
      await rearmHealth(db, next, false);
      return detail(server.id, db);
    }),
    delete: (actor, id, data) => edit(actor, id, data, async (db, server) => {
      await clearGrants(db, server.id);
      await db.query(`UPDATE mcp_servers SET enabled=false,secret=NULL,deleted_at=now(),
        revision=revision+1,execution_revision=execution_revision+1 WHERE id=$1`, [server.id]);
      return { id: server.id };
    }),
    async check(actor, id, data, signal) {
      try { return await health.check(mcpId(id), { actor, signal, revision: revisionOf(data) }); }
      catch (error) { return adminUpstream(error); }
    },
  };
}
