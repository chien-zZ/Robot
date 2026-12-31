import { createHmac } from 'node:crypto';
import { canonical } from './mcp-catalog.mjs';
import { first } from './storage-query.mjs';
import { draftServer, mcpId, stale } from './mcp-store.mjs';

export function draftBinding(key, actor, previous, settings) {
  const { endpoint, auth_mode, auth_name, credential, query_params, extra_headers } = settings;
  const target = previous ? 'server:' + previous.id : 'endpoint:' + endpoint;
  const identity = [actor.id, actor.version, previous?.revision, endpoint, auth_mode, auth_name, credential, query_params, extra_headers, settings.oauth];
  const binding = createHmac('sha256', key).update(JSON.stringify(canonical(identity))).digest('hex');
  return { target, binding };
}

export async function saveDraft(db, actor, { target, binding }, tools, startedAt) {
  await db.query(`DELETE FROM mcp_drafts WHERE target IN (
    SELECT target FROM mcp_drafts WHERE expires_at<=clock_timestamp() LIMIT 32 FOR UPDATE SKIP LOCKED)`);
  const draft = await first(db, `INSERT INTO mcp_drafts(target,account_id,binding,tools,started_at,discovered_at,expires_at)
    VALUES ($1,$2,$3,$4,$5,now(),now()+interval '10 minutes')
    ON CONFLICT (target) DO UPDATE SET id=excluded.id,account_id=excluded.account_id,binding=excluded.binding,
      tools=excluded.tools,started_at=excluded.started_at,discovered_at=excluded.discovered_at,expires_at=excluded.expires_at
    WHERE mcp_drafts.started_at<=excluded.started_at RETURNING id,discovered_at,expires_at`,
  [target, actor.id, binding, JSON.stringify(tools), startedAt]);
  if (!draft) throw stale();
  return draft;
}

export async function boundDraft(db, actor, key, previous, config, id, consume = false) {
  const { target, binding } = draftBinding(key, actor, previous, draftServer(key, config, previous));
  const action = consume ? 'DELETE' : 'SELECT discovered_at,tools';
  const draft = await first(db, `${action} FROM mcp_drafts WHERE target=$1 AND binding=$2 AND account_id=$3 AND id=$4
    AND expires_at>clock_timestamp() ${consume ? 'RETURNING discovered_at,tools' : ''}`, [target, binding, actor.id, mcpId(id, 'draftId')]);
  if (!draft) throw stale();
  return draft;
}
