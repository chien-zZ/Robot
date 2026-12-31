import { isDeepStrictEqual } from 'node:util';
import { problem } from './http-errors.mjs';
import { withTransaction } from './storage-query.mjs';
import { toolFailure } from './tool-result.mjs';
import { diagnose, record, registerTraceSecrets } from './agent-trace.mjs';
import { withProgress } from './web-progress.mjs';
import { externalDisplayHint } from './web-progress-display.mjs';
import { actionAdapter, actionMembers, attestSnapshot, bindOperationReceipt, offerRevision, reconcileAction, renewActionGrants } from './mcp-actions.mjs';
import { connectionGaps, mcpConnections, refreshCredential, renewGrants } from './mcp-connections.mjs';
import { describeAccess, readDenial } from './mcp-outcome.mjs';
import { mcpAdmin } from './mcp-admin.mjs';
import { canonical, externalName, failedPublicRead, hash, mcpData, normalizeCatalog, validMcpArguments } from './mcp-catalog.mjs';
import { approvedOffers, checkProposedMcp, liveOffer, periodicRevocation, reserveMcp, waitForMcpSettlement } from './mcp-dispatch.mjs';
import { healthRunner, settleMcp } from './mcp-health.mjs';
import { requireAccess, resolveServer } from './mcp-store.mjs';
import { createMcpTurn, McpError } from './mcp-transport.mjs';
import { bindVerification, plainTextReply, verificationResults } from './mcp-verification.mjs';
import { elapsed, timed } from './mcp-http.mjs';
import { toolLoop } from './tool-loop.mjs';

const messages = {
  invalid_arguments: '外部工具参数无效。', no_data: '外部工具未找到可用数据。', timeout: '外部工具查询超时。',
  rate_limited: '外部服务暂时限流。', auth: '外部服务凭据不可用。', malformed: '外部服务返回了无效数据。',
  oversized: '外部工具返回的数据超出限制。', tool_error: '外部工具未能完成查询。',
  revoked: '外部工具授权已变更。', unavailable: '外部工具已停用。', cancelled: '外部工具查询已取消。',
  duplicate: '本轮已提交同一外部查询。', quota: '已达到工具调用额度。', cooldown: '外部服务暂时冷却。',
  tool_paused: '本轮已暂停该外部工具。', turn_limit: '本轮已达到工具调用总量。',
};
const failed = (name, code) => toolFailure(name, 'MCP_' + code.toUpperCase(), messages[code] ?? '外部服务暂时无法查询。');
const revoked = () => problem(409, '外部工具授权已变更，请重新提问。', { code: 'MCP_REVOKED' });
const retryable = new Set(['timeout', 'network', 'upstream']);

function stableTurn(account, request) {
  const value = hash([account, request]).slice(0, 32);
  return value.replace(/^(........)(....)(....)(....)/u, '$1-$2-$3-$4-');
}

function allEvidence(state) {
  return state.observations.size ? new Map([...state.used, ...state.observations]) : state.used;
}

function checkAccess(current, target) {
  if (target && current.revision !== target.revision) throw new McpError('unavailable');
  if (current.renewal_due || (target && current.secret !== target.secret)) {
    throw Object.assign(new McpError('unavailable'), { renewAccess: current.personal });
  }
}

async function liveDispatchOffer(db, state, destination, method, validateEvidence, target) {
  const prior = method === 'tools/call' ? [...allEvidence(state).values()]
    .filter(offer => validateEvidence || state.publicReads.has(offer.id))
    .map(offer => ({ offer, dispatched: true })) : [];
  const checks = [{ offer: destination, dispatched: false }, ...prior];
  checks.sort((a, b) => a.offer.server_id.localeCompare(b.offer.server_id));
  for (const { offer, dispatched } of checks) {
    const same = !dispatched || (offer.server_id === destination.server_id && offer.grant_id === destination.grant_id);
    const server = await liveOffer(db, offer, state.actor, {
      lock: true, dispatched: dispatched && !destination.risk, preflight: same || Boolean(destination.risk),
      requireApproval: state.publicReads.has(offer.id),
    });
    checkAccess(server, same ? target : undefined);
  }
  if (destination.personal && checks.at(-1).offer.server_id !== destination.server_id) {
    checkAccess(await liveOffer(db, destination, state.actor, { lock: true, preflight: true }), target);
  }
}

function authorizeSend(pool, offer, state, pending, { signal, metrics, take, markDispatched, guard, verification }) {
  return (method, send, assertReady) => {
    const started = performance.now();
    let measured = false;
    const measure = () => {
      if (!measured) elapsed(metrics, 'permissionMs', started);
      measured = true;
    };
    return withTransaction(pool, async db => {
      if (state.authorize) await state.authorize(db, signal);
      if (method === 'tools/call' && pending.revalidate) {
        await pending.revalidate(db).catch(() => { throw new McpError('revoked'); });
      }
      await liveDispatchOffer(db, state, offer, method, Boolean(offer.risk || guard || verification), pending.server);
      signal.throwIfAborted();
      assertReady?.();
      if (method === 'tools/call') {
        const denied = guard?.() ?? take(() => {
          measure();
          send();
          markDispatched();
        });
        if (denied) throw new McpError(denied.error.code === 'TOOL_PAUSED' ? 'tool_paused' : 'turn_limit');
        return;
      }
      measure();
      send();
    }).finally(measure);
  };
}

function modelOutput(offer) {
  const { output, helpers } = offer.definition;
  if (!helpers || !output?.properties?.operationId) return output;
  const { operationId, ...properties } = output.properties;
  if (!Object.keys(properties).length) return;
  return { ...output, properties, required: (output.required ?? []).filter(key => key !== 'operationId') };
}

function validateResult(response, target, offer, operationId, secrets) {
  const data = mcpData(response, secrets, target.result_bytes);
  const output = offer.definition.output;
  if (output && (!response.structuredContent || !validMcpArguments(output, response.structuredContent, target.result_bytes))) {
    throw new McpError('malformed');
  }
  if (offer.helper && !response.structuredContent) throw new McpError('malformed');
  if (!offer.risk && !offer.personal && failedPublicRead(data.value)) throw new McpError('tool_error');
  if (offer.risk && (data.value?.ok === false || data.value?.success === false)) throw new McpError('tool_error');
  if (!offer.risk || operationId) attestSnapshot(data, response.structuredContent, offer);
  if (operationId) {
    if (!bindOperationReceipt(data, response.structuredContent, operationId)) throw new McpError('malformed');
    delete data.value.operationId;
  }
  return data;
}

function turnCredentials() {
  const byGrant = new Map();
  return (grant, ...values) => {
    const secrets = byGrant.get(grant) ?? new Set();
    for (const value of values) {
      if (!value) continue;
      secrets.add(value);
      registerTraceSecrets([value, encodeURIComponent(value)]);
    }
    if (grant) byGrant.set(grant, secrets);
    return [...secrets];
  };
}

function attemptCredentials(pool, key, state, offer, pending) {
  const scope = offer.grant_id ?? offer.server_id;
  const protect = server => state.protect(scope, resolveServer(key, server).credential, refreshCredential(key, server));
  const renewAccess = async (active, failure) => {
    active.throwIfAborted();
    if (state.authorize) await state.authorize(undefined, active);
    if (failure?.httpStatus === 401) {
      const current = await liveOffer(pool, offer, state.actor, { preflight: true });
      if (!current.renewal_due && current.secret === pending.server.secret) throw failure;
    }
    const pins = { [offer.server_id]: offer.grant_id };
    if (offer.risk) {
      for (const source of allEvidence(state).values()) {
        if (!source.personal) continue;
        if (pins[source.server_id] && pins[source.server_id] !== source.grant_id) throw new McpError('revoked');
        pins[source.server_id] = source.grant_id;
      }
    }
    try {
      await renewGrants(pool, key, state.actor, { pins, signal: active, protect: state.protect });
    } catch (error) {
      if (error.details?.code === 'MCP_OAUTH_RETRY') pending.outage = true;
      throw error;
    }
    active.throwIfAborted();
    pending.server = await liveOffer(pool, offer, state.actor);
    protect(pending.server);
    return resolveServer(key, pending.server);
  };
  protect(pending.server);
  return { protect, renewAccess, protectSession: id => state.protect(scope, id) };
}

async function reserveApproved(pool, state, offer, pending, reserveAction) {
  try { return await reserveAction(); }
  catch (error) {
    if (error.details?.code === 'WEB_ACTION_STALE') {
      await withTransaction(pool, db => liveDispatchOffer(db, state, offer, 'tools/call', true, pending.server));
    }
    throw new McpError('revoked');
  }
}

async function executeAttempt(pool, key, transport, state, offer, args, context) {
  const { callKey, attempt, signal, take, metrics, guard, reserveAction, members } = context;
  let operationId, approved;
  const pending = await timed(metrics, 'permissionMs', () =>
    reserveMcp(pool, state.actor, state.turnId, offer, callKey, attempt, signal, state.loop.policy, state.authorize));
  metrics.charged = null;
  metrics.settlement = 'unknown';
  const cancel = new AbortController();
  const combined = AbortSignal.any([signal, cancel.signal]);
  let dispatched = false, result, failure, unwatch, plainAck;
  try {
    const { protect, renewAccess, protectSession } = attemptCredentials(pool, key, state, offer, pending);
    unwatch = periodicRevocation(pool, offer, state.actor, cancel, () => dispatched);
    const target = pending.server.renewal_due ? await renewAccess(combined) : resolveServer(key, pending.server);
    const beforeSend = authorizeSend(pool, offer, state, pending, {
      signal: combined, metrics, take, guard, verification: context.verification, markDispatched: () => { dispatched = true; },
    });
    const response = await state.connection.call(target, offer.remote_name, args, {
      ...transport, signal: combined, metrics, beforeSend, protectSession, protectTrace: registerTraceSecrets, renewAccess: offer.personal && renewAccess,
      checkCatalog: async (tools, active) => {
        const catalog = normalizeCatalog(tools, resolveServer(key, pending.server));
        for (const tool of members ?? [offer]) {
          const match = catalog.find(item => item.name === tool.remote_name);
          if (!match?.definition.schema || match.fingerprint !== tool.fingerprint) throw new McpError('revoked');
        }
        if (!members) return;
        active.throwIfAborted();
        checkAccess(await liveOffer(pool, offer, state.actor, { preflight: true }), pending.server);
        active.throwIfAborted();
        if (approved) pending.revalidate = approved.revalidate;
        else approved = await reserveApproved(pool, state, offer, pending, reserveAction);
        if (!approved?.id) throw new McpError('revoked');
        if (offer.definition.helpers) operationId = approved.id;
        return operationId;
      },
      beforeConnect: state.authorize && (signal => state.authorize(undefined, signal)),
      awaitPrevious: pending.queued ? signal => waitForMcpSettlement(pool, state.turnId, pending, signal) : undefined,
    });
    const secrets = protect(await liveOffer(pool, offer, state.actor, { dispatched: true }));
    if (state.authorize) await state.authorize(undefined, combined);
    combined.throwIfAborted();
    const data = await timed(metrics, 'bodyMs', () => validateResult(response, target, offer, operationId, secrets));
    result = state.results.success(externalName(offer.id), data, response.structuredContent, context.verification);
    // actionMembers returns a singleton only for an approved personal write without receipt helpers.
    plainAck = dispatched && members?.length === 1 && !offer.helper && plainTextReply(response, data.value);
  } catch (error) {
    let reason = cancel.signal.reason ?? (pending.outage && !signal.aborted ? new McpError('unavailable') : error);
    if (!signal.aborted && reason?.code !== 'revoked') {
      try {
        const current = await liveOffer(pool, offer, state.actor, { dispatched: true, preflight: !dispatched });
        if (reason.httpStatus === 401 && (current.renewal_due || current.secret !== pending.server.secret)) reason = new McpError('auth');
      }
      catch (gate) { if (gate.code === 'revoked') reason = gate; }
    }
    failure = reason instanceof McpError ? reason : new McpError(signal.aborted ? 'cancelled' : 'network');
  } finally {
    unwatch?.();
    const outcome = failure?.code ?? 'ok';
    const settled = await withTransaction(pool, db => settleMcp(db, pending.server, pending.id, outcome, failure, undefined, dispatched));
    if (settled) {
      if (!offer.risk && offer.personal && failure?.code === 'auth' && failure.httpStatus === 401) state.gaps.set(offer.server_id, 'expired');
      metrics.charged = Number(dispatched);
      metrics.settlement = 'settled';
      if (plainAck) state.plainAcks?.add(result);
    }
  }
  if (failure) throw Object.assign(failure, { dispatched });
  // Observations participate in delivery checks but cannot become proposal dependencies.
  const evidence = context.verification ? state.observations : state.used;
  evidence.set(offer.id, offer);
  return result;
}

function proposalValidator(pool, state, snapshots) {
  return async (counts, total, signal, db) => {
    signal.throwIfAborted();
    const demand = new Map();
    for (const [name, count] of counts) {
      const offer = snapshots.get(name);
      if (!offer) throw new McpError('revoked');
      demand.set(offer, count);
    }
    const validate = conn => checkProposedMcp(conn, state.actor, state.turnId, demand, state.loop.policy, total);
    if (db) await validate(db);
    else await withTransaction(pool, validate);
    signal.throwIfAborted();
  };
}

function bindTurn(pool, key, transport, actor, requestId, offers, signal, loop, assertAccess, gaps, protect) {
  const connection = createMcpTurn(signal);
  const authorize = assertAccess && (async (db, activeSignal) => {
    activeSignal.throwIfAborted();
    try { await assertAccess(db); }
    catch { throw new McpError('revoked'); }
    activeSignal.throwIfAborted();
  });
  const state = { actor, gaps, turnId: stableTurn(actor.id, requestId), used: new Map(), observations: new Map(), publicReads: new Set(),
    results: verificationResults(), plainAcks: new WeakSet(), loop, connection, authorize, protect };
  return bindOffers(pool, key, transport, state, signal, offers, assertAccess);
}

async function modelOffers(pool, actor, snapshots, lookup) {
  if (!await requireAccess(pool, actor)) throw revoked();
  const current = await approvedOffers(pool, actor, { forModel: true });
  const retained = current.filter(row => {
    const original = snapshots.get(externalName(row.id));
    return original && (!row.personal || original.config_revision === row.config_revision)
      && isDeepStrictEqual(offerRevision(original), offerRevision(row));
  });
  return new Set(retained.filter(row => !row.helper && (!row.risk || actionMembers(row, retained))).map(lookup).filter(Boolean));
}

async function checkDelivery(pool, state, db) {
  const ordered = [...allEvidence(state).values()].sort((a, b) => a.server_id.localeCompare(b.server_id));
  if (state.gaps.size) {
    // Connection changes lock the server row even when there is no grant row to lock.
    if (db) {
      if (!await requireAccess(db, state.actor, false, true)) throw revoked();
      const ids = [...state.gaps.keys(), ...ordered.map(offer => offer.server_id)];
      await db.query('SELECT id FROM mcp_servers WHERE id=ANY($1) ORDER BY id FOR UPDATE', [ids]);
    }
    const current = await connectionGaps(db ?? pool, state.actor);
    for (const [id, status] of state.gaps) if (current.get(id) !== status) throw revoked();
  }
  for (const offer of ordered) {
    await liveOffer(db ?? pool, offer, state.actor, { lock: Boolean(db), dispatched: true, requireApproval: state.publicReads.has(offer.id) });
  }
}

function bindOffers(pool, key, transport, state, signal, offers, assertAccess) {
  const { connection, loop, actor, authorize } = state;
  const snapshots = new Map();
  const boundById = new Map();
  const lookup = offer => boundById.get(offer.id);
  for (const offer of offers) {
    const members = actionMembers(offer, offers);
    if (offer.risk && !members) continue;
    const { schema, description, retrySafe } = offer.definition;
    const name = externalName(offer.id);
    snapshots.set(name, offer);
    const displayHint = externalDisplayHint(offer.remote_name);
    const definition = { type: 'function', name, description: `${offer.remote_name}: ${description}`, parameters: schema, strict: false };
    const bound = {
      service: offer.service,
      bindPublicRead() {
        state.publicReads.add(offer.id);
        if (!state.used.has(offer.id)) state.observations.set(offer.id, offer);
      },
      effect: members ? 'staged_write' : 'read', external: true, personal: offer.personal, managesAttempts: true, definition, displayHint,
      taskRevision: offerRevision(offer),
      resultSchema: modelOutput(offer),
      ...(members && actionAdapter(members, actor, lookup)),
      ...(members && { mcpSources: () => [...state.used.values()].map(item => [item.id, offerRevision(item)]) }),
      limits: { callsPerTurn: offer.calls_per_turn, consecutiveFailures: offer.consecutive_failures },
      validate: (args, { partial } = {}) => validMcpArguments(partial ? { ...schema, required: [] } : schema, args),
      async authorizeReuse(workSignal = signal) {
        workSignal.throwIfAborted();
        try {
          await withTransaction(pool, async db => {
            if (authorize) await authorize(db, workSignal);
            await liveOffer(db, offer, actor, { lock: true, reuse: true });
          });
        }
        catch (error) { return failed(name, error instanceof McpError ? error.code : 'unavailable'); }
        workSignal.throwIfAborted();
        state.used.set(offer.id, offer);
      },
      execute(args, { progress, onRetry, onAdmission, guard, reserveAction, signal: workSignal = signal } = {}) {
        return loop.run(bound, args, async (take, valid) => {
          if (!valid) return failed(name, 'invalid_arguments');
          if (members && !reserveAction) return failed(name, 'unavailable');
          const callKey = hash([offer.id, canonical(args)]);
          const run = (attempt, metrics) => executeAttempt(pool, key, transport, state, offer, args,
            { callKey, attempt, signal: workSignal, take, metrics, guard, members, reserveAction });
          return runAttempts(bound, loop, run, retrySafe && !guard?.taskAttempt, workSignal, { progress, onRetry });
        }, workSignal, onAdmission);
      },
    };
    boundById.set(offer.id, bound);
  }
  const exposed = offers.filter(offer => !offer.helper).map(lookup).filter(Boolean);
  const assertDelivery = async db => {
    try {
      await checkDelivery(pool, state, db);
    } catch {
      throw revoked();
    }
  };
  return {
    offers: exposed, loop, assertDelivery,
    modelOffers: () => modelOffers(pool, actor, snapshots, lookup),
    describeAccess: (actions, visible = exposed) => describeAccess(visible, actions, snapshots, state.gaps),
    close() {
      state.plainAcks = undefined;
      connection.close();
    },
    plainVerificationAck: result => state.plainAcks?.has(result) === true && !signal?.aborted && actor.viewer.live() === true,
    losslessVerification: state.results.losslessVerification,
    ...bindVerification(offers, lookup, { loop, signal, failed, dispatch: verificationDispatch(pool, key, transport, state) }),
    validateProposal: proposalValidator(pool, state, snapshots),
    async assertModelEvidence() {
      if (!state.used.size && !state.observations.size && !state.gaps.size) return;
      if (!assertAccess) return assertDelivery();
      await withTransaction(pool, async db => {
        await assertAccess(db);
        await assertDelivery(db);
      });
    },
  };
}

function verificationDispatch(pool, key, transport, state) {
  return async (write, row, offer, args, callKey, signal) => {
    if (state.used.get(write.id) !== write) return failed(offer.definition.name, 'unavailable');
    // Share admission and attempt accounting without reading or populating the ordinary loop cache.
    const take = submit => state.loop.take(offer, submit);
    const run = (attempt, metrics) => executeAttempt(pool, key, transport, state, row, args,
      { callKey, attempt, signal, take, metrics, verification: true });
    const result = await runAttempts(offer, state.loop, run, false, signal, {});
    signal.throwIfAborted();
    if (['MCP_REVOKED', 'MCP_AUTH'].includes(result.error?.code)) throw revoked();
    if (result.error?.code === 'MCP_CANCELLED') throw new DOMException('Aborted', 'AbortError');
    // Deselection can invalidate a personal offer without changing its execution revision.
    if (result.error?.code === 'MCP_UNAVAILABLE') {
      for (const source of [write, row]) {
        try { await liveOffer(pool, source, state.actor, { dispatched: true }); }
        catch (error) {
          if (['revoked', 'unavailable'].includes(error.code)) throw revoked();
          throw error;
        }
      }
    }
    return result;
  };
}

async function runAttempts(offer, loop, run, retrySafe, signal, { progress, onRetry }) {
  const { definition: { name }, displayHint } = offer;
  let transient;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const started = performance.now();
    const metrics = { requests: 0, initializations: 0, businessRequests: 0, charged: 0, queueStatus: 'not_entered', settlement: 'not_reserved' };
    const trace = outcome => record('mcp.attempt', outcome, {
      tool: name, attempt, ms: Math.round(performance.now() - started),
      mcp: { ...metrics, handshakeRequests: metrics.requests - metrics.businessRequests },
    });
    try {
      diagnose('mcp.attempt', 'started', { attempt });
      const success = await withProgress(attempt > 1 ? progress : undefined, 'external_retry', signal,
        () => run(attempt, metrics), undefined, displayHint);
      trace('completed');
      loop.observe(offer, success);
      return success;
    } catch (error) {
      const code = error instanceof McpError ? error.code : signal.aborted ? 'cancelled' : 'unavailable';
      trace(code);
      if (signal.aborted) return failed(name, 'cancelled');
      const result = failed(name, code === 'auth_blocked' ? 'auth' : code);
      if (code === 'auth' && offer.effect === 'read') readDenial(result, offer.personal, error.httpStatus);
      loop.observe(offer, result);
      if (transient && ['quota', 'cooldown', 'tool_paused', 'turn_limit'].includes(code)) return failed(name, transient);
      if (attempt === 2 || metrics.settlement === 'unknown' || error?.dispatched || error?.localQueue || !retrySafe ||
          !retryable.has(code) || loop.paused(offer) || loop.exhausted()) {
        return result;
      }
      await onRetry?.(result);
      transient = code;
    }
  }
}

export function mcpRuntime(pool, key, transport) {
  const health = healthRunner(pool, key, transport);
  return {
    renewAction: (actor, proposal) => renewActionGrants(pool, key, actor, proposal),
    reconcile(actor, proposal, policy) {
      return reconcileAction({ pool, turn: this.turn }, actor, proposal, toolLoop(policy));
    },
    connections: mcpConnections(pool, key),
    admin: mcpAdmin(pool, key, health, transport),
    health,
    async turn(actor, requestId, signal, loop = toolLoop(), assertAccess, { guidance } = {}) {
      if (!actor?.viewer?.live()) return;
      const protect = turnCredentials();
      await renewGrants(pool, key, actor, { allowPartial: true, signal, protect });
      const offers = await approvedOffers(pool, actor, { key });
      const gaps = guidance ? await connectionGaps(pool, actor) : new Map();
      if (offers.length || gaps.size) return bindTurn(pool, key, transport, actor, requestId, offers, signal, loop, assertAccess, gaps, protect);
    },
  };
}
