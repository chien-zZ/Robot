import { record } from './agent-trace.mjs';
import { buildChatRequest, buildResponsesRequest, chatRefused } from './model-adapter.mjs';
import { classifyFailoverError } from './model-pool.mjs';
import { McpError } from './mcp-transport.mjs';
import { reviewEnvelopeFailure } from './reply-review.mjs';
import { resultPathValue } from './task-result-schema.mjs';
import { toolEvidenceData, hasToolEvidence, isEmptyToolResult } from './tool-result.mjs';
import { vetoWebReply } from './web-stream.mjs';
import { verifyEffect } from './web-verification-agent.mjs';

function slots(budget) {
  const { generated, limit } = budget.taskUsage();
  // Keep a summary request even when the configurable final slot is disabled.
  return Math.min(limit - generated - 1, budget.remainingGeneration());
}

async function decide({ client, turn, generationBudget, verificationPolicy }, signal, instructions, material) {
  if (slots(generationBudget) < 1) return;
  const content = JSON.stringify(material);
  let result;
  try {
    result = await client.select((candidate, context) => {
      const build = candidate.protocol === 'chat' ? buildChatRequest : buildResponsesRequest;
      const system = [verificationPolicy, '遵守身份和安全规则。仅按本次核验协议输出，面向用户的回复格式不适用。', instructions]
        .filter(Boolean).join('\n\n');
      const { path, body } = build(candidate.model, system, [{ role: 'user', content }]);
      return client.postCandidate(candidate, path, body, 'completion_verify', context);
    }, { signal, maxAttempts: 1 });
  } catch (error) {
    if (error.details || error.status && error.name !== 'UpstreamFailoverError' || error.cause?.status) throw error;
    signal.throwIfAborted();
    const { reason } = classifyFailoverError(error, signal);
    if (!(error instanceof SyntaxError || error.name === 'UpstreamFailoverError' ||
        ['network_error', 'timeout', 'budget_exceeded'].includes(reason))) throw error;
    return;
  }
  const parsed = result?.parsed;
  if (parsed?.refused || Array.isArray(parsed?.raw?.choices) && parsed.raw.choices.some(chatRefused)) vetoWebReply(turn);
  signal.throwIfAborted();
  if (!result?.response?.ok || !parsed || reviewEnvelopeFailure(parsed) || !parsed.text || Buffer.byteLength(parsed.text) > 8192) return;
  if (parsed.protocol === 'chat' && parsed.raw.choices[0]?.finish_reason !== 'stop') return;
  return parsed.text;
}

function linkedReads({ approvalInputs, offers, mcpTurn }, outcomes, reads) {
  const before = new Map();
  for (const id of approvalInputs) {
    const { status, result, args, identity } = outcomes.get(id) ?? {};
    const offer = offers.get(identity?.capability);
    if (status === 'completed' && reads.includes(offer) && hasToolEvidence(result) && result.tool === offer.definition.name) {
      const data = toolEvidenceData(result);
      if (!mcpTurn.losslessVerification(result) || typeof data !== 'object' || Array.isArray(data) ||
          !resultPathValue(data, [], offer.resultSchema)) return;
      before.set(id, { offer, args, data });
    }
  }
  return before;
}

// An acknowledgement supplies no selector. Require an exact approved result
// binding or an approved selector echoed by its own linked lookup.
function linkedTarget(step, args, before) {
  return Object.entries(step.arguments ?? {}).some(([key, binding]) => {
    const value = args[key];
    if (!(typeof value === 'string' && value.trim() || Number.isSafeInteger(value))) return false;
    return step.dependsOn.some(id => {
      const row = before.get(id);
      if (!row) return false;
      if (binding.source === 'result') {
        return binding.ref === id && resultPathValue(row.data, binding.path, row.offer.resultSchema) === value;
      }
      return Object.values(row.args).includes(value) && Object.values(row.data).includes(value);
    });
  });
}

async function pendingAfterTimeout(error, pending, { signal, workSignal, turn, mcpTurn, client }) {
  signal.throwIfAborted();
  if (!workSignal.aborted || workSignal.reason?.name !== 'TimeoutError' ||
      error !== workSignal.reason && !(error.name === 'AbortError' && error.cause === workSignal.reason)) throw error;
  if (!pending) return;
  await turn.authority.assertAccess();
  await mcpTurn.assertModelEvidence();
  await client.session.assertHistory?.();
  signal.throwIfAborted();
  return pending;
}

async function canDispatch(reads, mcpTurn, signal) {
  // All eligible reads share a service and grant. Check live quota without
  // reserving a call. Transport still admits the actual selected query.
  for (const offer of reads) {
    try {
      await mcpTurn.validateProposal(new Map([[offer.definition.name, 1]]), 1, signal);
      return true;
    } catch (error) {
      if (!(error instanceof McpError)) throw error;
      if (['cooldown', 'quota', 'turn_limit'].includes(error.code)) return false;
      if (error.code !== 'tool_paused') throw error;
    }
  }
  return false;
}

export async function observeEffect(options, step, write, args, result, outcomes) {
  const { actionDecision, approvedStep, checkpoint, taskGoal, generationBudget, toolLoop, mcpTurn, turn, workSignal, signal } = options;
  const probes = checkpoint?.probes;
  if (!probes || !actionDecision || approvedStep !== step.id || !turn?.authority || !turn.completeSaved || !turn.actionDecision ||
      !options.webReply || !hasToolEvidence(result) || result.error || result.tool !== step.capability || !generationBudget) return;
  const structured = mcpTurn.losslessVerification(result);
  if (!structured && !(write.external && write.effect === 'staged_write' && typeof toolEvidenceData(result) === 'string' &&
      mcpTurn.plainVerificationAck?.(result) === true)) return;
  signal.throwIfAborted();
  const live = await mcpTurn.modelOffers?.();
  const eligible = mcpTurn.verificationReads(write).filter(offer => !live || live.has(offer));
  const linked = linkedReads(options, outcomes, eligible);
  if (!linked || !structured && !linkedTarget(step, args, linked)) return;
  const passes = new Map();
  const capacity = await probes.capacity(eligible.filter(offer => !toolLoop.paused(offer)));
  const reads = [...capacity.keys()].filter(offer => capacity.get(offer) > 0);
  const required = options.completionInventory || checkpoint.approvalCount > 1 ? 2 : 1;
  const maxPasses = Math.min(2, slots(generationBudget) - required, toolLoop.remainingDispatches(), Math.max(0, ...capacity.values()));
  signal.throwIfAborted();
  if (workSignal.aborted && workSignal.reason?.name !== 'TimeoutError') workSignal.throwIfAborted();
  if (workSignal.aborted || maxPasses < 1 || !await canDispatch(reads, mcpTurn, signal)) return probes.settle(passes, undefined, true);
  let requests = 0, observation, pending, unavailable = false, invalid = false, checkedPass;
  const onPending = value => {
    if (value.state === 'pending' && value.pass === 1 && value.offer === passes.get(1)) pending = value;
  };
  const ask = (instructions, material) => {
    if (requests !== passes.size || requests > maxPasses) return;
    record('task.verification', requests++ ? 'assess' : 'select');
    return decide(options, workSignal, instructions, material);
  };
  const read = async (offer, input, pass) => {
    workSignal.throwIfAborted();
    if (pass !== passes.size + 1 || pass > maxPasses || requests !== pass || !reads.includes(offer) ||
        slots(generationBudget) < 1 || toolLoop.paused(offer) || toolLoop.exhausted() || !await probes.reserve(offer, pass)) return;
    passes.set(pass, offer);
    const fresh = await mcpTurn.verifyRead(write, offer, input, { step: step.id, pass, signal: workSignal, progress: turn.progress });
    // A later response must be judged independently. A timeout while assessing it
    // cannot resurrect a pending observation from before this new evidence.
    pending = undefined;
    checkedPass = undefined;
    if (!fresh?.ok) {
      unavailable = !isEmptyToolResult(fresh?.error?.code);
      invalid = fresh?.error?.code === 'MCP_MALFORMED';
      return fresh;
    }
    const data = toolEvidenceData(fresh);
    if (!mcpTurn.losslessVerification(fresh) || !data || typeof data !== 'object' || Array.isArray(data)) {
      invalid = true;
      return;
    }
    checkedPass = pass;
    return fresh;
  };
  try {
    observation = await verifyEffect({ goal: taskGoal, write, args, returned: structured ? toolEvidenceData(result) : {},
      before: [...linked.values()], reads, read, ask, signal: workSignal, maxPasses, onPending });
  } catch (error) {
    observation = await pendingAfterTimeout(error, pending, options);
  }
  signal.throwIfAborted();
  if (invalid) observation = undefined;
  if (passes.size) await probes.settle(passes, observation, unavailable, checkedPass);
  record('task.verification', observation?.state ?? 'unknown');
}
