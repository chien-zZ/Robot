import { record } from './agent-trace.mjs';
import { agentPolicy } from './agent-policy.mjs';
import { canonical, hash } from './mcp-catalog.mjs';
import { hasToolEvidence, isEmptyToolResult, isInvalidToolArgument, toolFailure } from './tool-result.mjs';

export const mcpOperationalFailures = Object.freeze([
  'timeout', 'network', 'upstream', 'rate_limited', 'auth', 'malformed', 'oversized', 'tool_error', 'endpoint', 'protocol', 'http', 'rpc_error',
  'session_expired',
]);
const mcpFaults = new Set(mcpOperationalFailures.map(code => 'MCP_' + code.toUpperCase()));
const nonOperational = new Set(['TOOL_PAUSED', 'TOOL_TURN_LIMIT', 'TOOL_DUPLICATE', 'TOOL_NOT_AVAILABLE', 'CANCELLED',
  'CURRENT_TIME_REQUIRED', 'REMINDER_CODE_REQUIRED', 'READ_LIMIT_REACHED', 'PRIVATE_CHAT_REQUIRED']);

function fingerprint(args) {
  try { return hash(canonical(args)); }
  catch { return undefined; }
}

export function toolLoop(settings) {
  const policy = agentPolicy(settings);
  const tools = new Map();
  let dispatches = 0;
  let evidence = 0;

  function state(offer) {
    const name = offer.definition.name;
    if (!tools.has(name)) tools.set(name, { calls: 0, failures: 0, invalid: 0, seen: new Map(), paused: false });
    return tools.get(name);
  }

  const failures = offer => Math.min(policy.consecutiveFailures, offer.limits?.consecutiveFailures ?? Infinity);
  const paused = offer => {
    const tool = state(offer);
    return tool.paused || tool.calls >= Math.min(policy.toolDispatchesPerTool, offer.limits?.callsPerTurn ?? Infinity) ||
      tool.failures >= failures(offer) || tool.invalid >= policy.invalidArgumentsPerTool;
  };
  const reject = (offer, code, message) => {
    record('tool.guard', code, { tool: offer.definition.name });
    return toolFailure(offer.definition.name, code, message);
  };
  const pausedResult = offer => reject(offer, 'TOOL_PAUSED', '本轮已暂停该工具，请使用其他依据。');
  const exhausted = () => dispatches >= policy.toolDispatches;

  function take(offer, submit) {
    if (exhausted()) return reject(offer, 'TOOL_TURN_LIMIT', '本轮已达到工具调用总量。');
    if (paused(offer)) return pausedResult(offer);
    // Keep admission, synchronous submission, and charging in the same call stack.
    submit?.();
    state(offer).calls++;
    dispatches++;
    record('tool.guard', 'dispatched', { tool: offer.definition.name, dispatches, toolDispatches: state(offer).calls });
  }

  function observe(offer, result) {
    const tool = state(offer);
    const code = result.error?.code;
    if (isInvalidToolArgument(code)) tool.invalid++;
    else if (result.ok || isEmptyToolResult(code)) tool.failures = 0;
    else if (code === 'MCP_TOOL_PAUSED' || code === 'MCP_AUTH' || code === 'MCP_COOLDOWN' || code === 'MCP_RATE_LIMITED' ||
      code === 'MCP_UNAVAILABLE' || code === 'MCP_REVOKED' || code === 'MCP_QUOTA') tool.paused = true;
    else if (offer.external ? mcpFaults.has(code) : !nonOperational.has(code)) tool.failures++;
  }

  async function run(offer, args, execute, signal, onAdmission, { fresh = false, checkReuse } = {}) {
    signal?.throwIfAborted();
    const tool = state(offer);
    const valid = offer.validate?.(args) ?? true;
    const key = valid && fingerprint(offer.canonicalArguments?.(args) ?? args);
    const previous = !fresh && key && tool.seen.get(key);
    const safe = offer.effect === 'read' || offer.effect === 'none';
    const name = offer.definition.name;
    if (previous?.ok && safe && policy.reuseReads) {
      const rejected = checkReuse?.();
      if (rejected) {
        observe(offer, rejected);
        return rejected;
      }
      const denied = await offer.authorizeReuse?.(signal);
      signal?.throwIfAborted();
      if (denied) return denied;
      if (offer.available?.() === false) return reject(offer, 'TOOL_NOT_AVAILABLE', '本轮无法使用该工具。');
      onAdmission?.('reused');
      record('tool.guard', 'reused', { tool: name });
      return previous;
    }
    if (paused(offer)) return pausedResult(offer);
    if (previous || (offer.effect === 'staged_write' && tool.writePending)) {
      return reject(offer, 'TOOL_DUPLICATE', '本轮已处理相同调用，请使用已有结果或更换查询条件。');
    }
    const trigger = submit => {
      const denied = take(offer, submit);
      if (!denied) onAdmission?.('dispatched');
      return denied;
    };
    const result = await execute(trigger, valid);
    if (!offer.managesAttempts || !valid) observe(offer, result);
    if (key && !nonOperational.has(result.error?.code) && !isInvalidToolArgument(result.error?.code)) {
      tool.seen.set(key, result);
    }
    if (safe && hasToolEvidence(result)) evidence++;
    if (result.ok && !safe) tool.writePending = true;
    return result;
  }

  return { policy, run, paused, take, observe, exhausted, evidence: () => evidence,
    remainingDispatches: () => policy.toolDispatches - dispatches,
    batchKey: calls => hash(calls.map(([name, args]) => name + ':' + (fingerprint(args) ?? 'invalid')).sort()) };
}
