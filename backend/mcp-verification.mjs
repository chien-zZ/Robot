import { isDeepStrictEqual } from 'node:util';
import { hash, validMcpArguments } from './mcp-catalog.mjs';
import { McpError } from './mcp-transport.mjs';
import { taskPlanTool } from './task-plan.mjs';
import { toolSuccess } from './tool-result.mjs';
import { withProgress } from './web-progress.mjs';

const stepId = new RegExp(taskPlanTool.parameters.properties.steps.items.properties.id.pattern, 'u');

// mcpData already parsed JSON, trimmed and redacted the reply. Require the original single block
// to match exactly. Only its eligibility to be discarded matters, never what it says.
export function plainTextReply(response, value) {
  if (typeof value !== 'string' || !Array.isArray(response.content) || response.content.length !== 1 ||
      !Object.keys(response).every(key => ['content', 'isError', 'resultType'].includes(key)) || response.isError === true) return false;
  const [block] = response.content;
  if (block?.type !== 'text' || block.text !== value || Object.keys(block).length !== 2) return false;
  return /\p{L}/u.test(value) && /^[\p{L}\p{M}\p{N}\p{Zs}.,!?;’…，。！？；、（）()—-]+$/u.test(value) && !/\b(?:Basic|Bearer)\s+\S/iu.test(value);
}

// Keep the original response out of the proof. Only this turn's exact result object carries provenance.
export function verificationResults() {
  const lossless = new WeakSet();
  return {
    success(name, data, structured, verification) {
      const result = toolSuccess(name, data);
      if (structured && isDeepStrictEqual(data.value, structured)) lossless.add(result);
      else if (verification) throw new McpError('malformed');
      return result;
    },
    losslessVerification: result => lossless.has(result),
  };
}

// Authority comes from the private approved rows, never a public name or a caller's copy of a descriptor.
export function bindVerification(offers, lookup, { loop, signal, failed, dispatch }) {
  const writes = new Map();
  const reads = new Map();
  const claimed = new Set();
  for (const row of offers) {
    const bound = lookup(row);
    if (!bound || row.helper || !row.personal || !row.server_id || !row.grant_id) continue;
    if (row.risk && bound.effect === 'staged_write') writes.set(bound, row);
    else if (!row.risk && bound.effect === 'read' && !row.definition.helpers && row.definition.readOnly !== 'blocked') reads.set(bound, row);
  }

  function verificationReads(write) {
    const source = writes.get(write);
    if (!source) return [];
    const eligible = [];
    for (const [offer, row] of reads) {
      if (!offer.lookupOperation && !offer.operation && row.server_id === source.server_id && row.grant_id === source.grant_id) {
        eligible.push(offer);
      }
    }
    return eligible;
  }

  async function verifyRead(write, offer, args, { step, pass, signal: active = signal, progress } = {}) {
    const work = signal && active !== signal ? AbortSignal.any([signal, active]) : active;
    work.throwIfAborted();
    if (!verificationReads(write).includes(offer)) return failed('mcp', 'unavailable');
    const row = reads.get(offer);
    const name = offer.definition.name;
    if (typeof step !== 'string' || !stepId.test(step) || ![1, 2].includes(pass)) return failed(name, 'invalid_arguments');
    // One slot per step/pass across all tools and argument variants, including a rebound turn.
    const callKey = 'verify:' + hash([step, pass]);
    if (claimed.has(callKey)) return failed(name, 'duplicate');
    if (loop.exhausted()) return failed(name, 'turn_limit');
    if (loop.paused(offer)) return failed(name, 'tool_paused');
    if (!validMcpArguments(row.definition.schema, args)) {
      const result = failed(name, 'invalid_arguments');
      loop.observe(offer, result);
      return result;
    }
    const input = structuredClone(args);
    claimed.add(callKey);
    const result = await withProgress(progress, 'external_tool', work, () => {
      work.throwIfAborted();
      return dispatch(writes.get(write), row, offer, input, callKey, work);
    }, result => result.ok ? 'completed' : 'failed', offer.displayHint);
    work.throwIfAborted();
    return result;
  }

  return { verificationReads, verifyRead };
}
