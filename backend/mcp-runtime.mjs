import { problem } from './http-errors.mjs';
import { withTransaction } from './storage-query.mjs';
import { toolFailure, toolSuccess } from './tool-result.mjs';
import { diagnose, record, registerTraceSecrets } from './agent-trace.mjs';
import { withProgress } from './web-progress.mjs';
import { externalDisplayHint } from './web-progress-display.mjs';
import { mcpAdmin } from './mcp-admin.mjs';
import { canonical, externalName, hash, mcpData, validMcpArguments } from './mcp-catalog.mjs';
import { approvedOffers, checkProposedMcp, liveOffer, periodicRevocation, reserveMcp, waitForMcpSettlement } from './mcp-dispatch.mjs';
import { healthRunner, settleMcp } from './mcp-health.mjs';
import { resolveServer } from './mcp-store.mjs';
import { createMcpTurn, McpError } from './mcp-transport.mjs';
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

async function liveDispatchOffer(db, state, destination, validateEvidence) {
  if (!validateEvidence || !state.used.size) return liveOffer(db, destination, state.actor, { lock: true });
  const prior = [...state.used.values()].map(offer => ({ offer, dispatched: true }));
  const checks = [{ offer: destination, dispatched: false }, ...prior];
  checks.sort((a, b) => a.offer.server_id.localeCompare(b.offer.server_id));
  let current;
  for (const { offer, dispatched } of checks) {
    const server = await liveOffer(db, offer, state.actor, { lock: true, dispatched });
    if (!dispatched) current = server;
  }
  return current;
}

function authorizeSend(pool, offer, state, revision, { signal, metrics, take, markDispatched, guard }) {
  return (method, send, assertReady) => {
    const started = performance.now();
    let measured = false;
    const measure = () => {
      if (!measured) elapsed(metrics, 'permissionMs', started);
      measured = true;
    };
    return withTransaction(pool, async db => {
      if (state.authorize) await state.authorize(db, signal);
      const current = await liveDispatchOffer(db, state, offer, method === 'tools/call' && Boolean(guard));
      if (current.revision !== revision) throw new McpError('unavailable');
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

async function executeAttempt(pool, key, transport, state, offer, args, { callKey, attempt, signal, take, metrics, guard }) {
  const pending = await timed(metrics, 'permissionMs', () =>
    reserveMcp(pool, state.actor, state.turnId, offer, callKey, attempt, signal, state.loop.policy, state.authorize));
  metrics.charged = null;
  metrics.settlement = 'unknown';
  const cancel = new AbortController();
  const combined = AbortSignal.any([signal, cancel.signal]);
  let dispatched = false, result, failure, unwatch;
  try {
    const target = resolveServer(key, pending.server);
    registerTraceSecrets([target.credential, target.credential && encodeURIComponent(target.credential)]);
    unwatch = periodicRevocation(pool, offer, state.actor, cancel);
    const beforeSend = authorizeSend(pool, offer, state, target.revision, {
      signal: combined, metrics, take, guard, markDispatched: () => { dispatched = true; },
    });
    const response = await state.connection.call(target, offer.remote_name, args, {
      ...transport, signal: combined, metrics, beforeSend, protectTrace: registerTraceSecrets,
      beforeConnect: state.authorize && (signal => state.authorize(undefined, signal)),
      awaitPrevious: pending.queued ? signal => waitForMcpSettlement(pool, state.turnId, pending, signal) : undefined,
    });
    await liveOffer(pool, offer, state.actor, { dispatched: true });
    if (state.authorize) await state.authorize(undefined, combined);
    combined.throwIfAborted();
    result = await timed(metrics, 'bodyMs', () => mcpData(response, target.credential, target.result_bytes));
  } catch (error) {
    let reason = cancel.signal.reason ?? error;
    if (!signal.aborted && reason?.code !== 'revoked') {
      try { await liveOffer(pool, offer, state.actor, { dispatched: true }); }
      catch (gate) { if (gate.code === 'revoked') reason = gate; }
    }
    failure = reason instanceof McpError ? reason : new McpError(signal.aborted ? 'cancelled' : 'network');
  } finally {
    unwatch?.();
    const outcome = failure?.code ?? 'ok';
    const settled = await withTransaction(pool, db => settleMcp(db, pending.server, pending.id, outcome, failure, undefined, dispatched));
    if (settled) {
      metrics.charged = Number(dispatched);
      metrics.settlement = 'settled';
    }
  }
  if (failure) throw Object.assign(failure, { dispatched });
  state.used.set(offer.id, offer);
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

function bindTurn(pool, key, transport, actor, requestId, offers, signal, loop, assertAccess) {
  const connection = createMcpTurn(signal);
  const authorize = assertAccess && (async (db, activeSignal) => {
    activeSignal.throwIfAborted();
    try { await assertAccess(db); }
    catch { throw new McpError('revoked'); }
    activeSignal.throwIfAborted();
  });
  const state = { actor, turnId: stableTurn(actor.id, requestId), used: new Map(), loop, connection, authorize };
  const snapshots = new Map();
  const exposed = offers.map(offer => {
    const { schema, description, retrySafe } = offer.definition;
    const name = externalName(offer.id);
    snapshots.set(name, offer);
    const displayHint = externalDisplayHint(offer.remote_name);
    const definition = { type: 'function', name, description: `${offer.remote_name}: ${description}`, parameters: schema, strict: false };
    const bound = {
      effect: 'read', external: true, managesAttempts: true, definition, displayHint,
      taskRevision: [offer.server_revision, offer.tool_revision, offer.dispatch_revision, offer.tool_dispatch_revision],
      limits: { callsPerTurn: offer.calls_per_turn, consecutiveFailures: offer.consecutive_failures },
      // The schema validator annotates its input, so use a copy for the partial schema.
      validate: (args, { partial } = {}) => validMcpArguments(partial ? structuredClone({ ...schema, required: [] }) : schema, args),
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
      },
      execute(args, { progress, onRetry, onAdmission, guard, signal: workSignal = signal } = {}) {
        return loop.run(bound, args, async (take, valid) => {
          if (!valid) return failed(name, 'invalid_arguments');
          const callKey = hash([offer.id, canonical(args)]);
          const run = (attempt, metrics) => executeAttempt(pool, key, transport, state, offer, args,
            { callKey, attempt, signal: workSignal, take, metrics, guard });
          return runAttempts(bound, loop, run, retrySafe && !guard?.taskAttempt, workSignal, { progress, onRetry });
        }, workSignal, onAdmission);
      },
    };
    return bound;
  });
  const assertDelivery = async db => {
    try {
      const ordered = [...state.used.values()].sort((a, b) => a.server_id.localeCompare(b.server_id));
      for (const offer of ordered) await liveOffer(db ?? pool, offer, state.actor, { lock: Boolean(db), dispatched: true });
    } catch {
      throw revoked();
    }
  };
  return {
    offers: exposed, loop, close: connection.close, assertDelivery,
    validateProposal: proposalValidator(pool, state, snapshots),
    async assertModelEvidence() {
      if (!state.used.size) return;
      if (!assertAccess) return assertDelivery();
      await withTransaction(pool, async db => {
        await assertAccess(db);
        await assertDelivery(db);
      });
    },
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
      const data = await withProgress(attempt > 1 ? progress : undefined, 'external_retry', signal,
        () => run(attempt, metrics), undefined, displayHint);
      trace('completed');
      const success = toolSuccess(name, data);
      loop.observe(offer, success);
      return success;
    } catch (error) {
      const code = error instanceof McpError ? error.code : signal.aborted ? 'cancelled' : 'unavailable';
      trace(code);
      if (signal.aborted) return failed(name, 'cancelled');
      const result = failed(name, code === 'auth_blocked' ? 'auth' : code);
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
    admin: mcpAdmin(pool, key, health, transport),
    health,
    async turn(actor, requestId, signal, loop = toolLoop(), assertAccess) {
      if (!actor?.viewer?.live()) return;
      const offers = await approvedOffers(pool);
      if (offers.length) return bindTurn(pool, key, transport, actor, requestId, offers, signal, loop, assertAccess);
    },
  };
}
