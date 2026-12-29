import { attemptId, record } from './agent-trace.mjs';
import { answerLimit, offeredFunctionNames } from './model-adapter.mjs';
import { validToolSummary } from './tool-closeout.mjs';
import { vetoWebReply } from './web-stream.mjs';
import { groundedToolPhase, ordinaryToolPhase, toolAllowedInBatch } from './tool-phase.mjs';

const encryptedReasoning = 'reasoning.encrypted_content';

export function validKnowledgeDecision(state, parsed) {
  if (state.calls.length !== 1) return false;
  const [call] = state.calls;
  const offer = state.offered.get(call.name);
  if (!toolAllowedInBatch(offer, ordinaryToolPhase, state.round, state.calls.length)) return false;
  return validGroundedCall(call, parsed);
}

function validGroundedCall(call, parsed) {
  return parsed.protocol === 'chat'
    ? !call.legacy && parsed.finishReason === 'tool_calls' && typeof call.raw.function?.arguments === 'string'
    : parsed.finishReason === 'completed' && typeof call.raw.arguments === 'string' &&
      (call.raw.status === undefined || call.raw.status === 'completed') &&
      parsed.output.every(item => ['message', 'reasoning', 'function_call'].includes(item?.type));
}

function availableGroundedTools(state, options, tools) {
  const { toolLoop, workSignal, generationBudget } = options;
  if (toolLoop.exhausted() ||
      state.round >= toolLoop.policy.toolBatches ||
      workSignal.aborted || !generationBudget?.canGenerateWithFollowup()) return [];
  return tools?.filter(tool => {
    const offer = state.offered.get((tool.function ?? tool).name);
    return offer?.groundedReceipt && toolAllowedInBatch(offer, groundedToolPhase, state.round, 1) && !toolLoop.paused(offer);
  }) ?? [];
}

export async function continueKnowledge(client, state, next, options) {
  const session = options.knowledgeSession();
  const { tools, tool_choice, parallel_tool_calls, include, ...body } = next;
  const chat = state.protocol === 'chat';
  const allowed = availableGroundedTools(state, options, tools);
  if (allowed.length) body.tools = allowed;
  if (chat) body.messages = [{ role: 'system', content: session.instructions }, ...body.messages.slice(1)];
  else {
    body.instructions = session.instructions;
    if (allowed.length && include?.includes(encryptedReasoning)) body.include = [encryptedReasoning];
  }
  const purpose = 'knowledge_answer';
  const { response, parsed } = await client.postPinned(state.candidate, chat ? '/chat/completions' : '/responses', body, purpose, {
    signal: allowed.length ? options.workSignal : options.signal,
    validateEvidence: activeSignal => session.validateDispatch(purpose, activeSignal),
  });
  if (parsed?.refused) vetoWebReply(options.turn);
  const calls = parsed?.toolCalls ?? [];
  if (response.ok && !parsed?.invalidDecision && !parsed?.invalidToolCalls) {
    if (validToolSummary(parsed)) {
      if (state.completion?.active) state.calculations ??= [];
      const draft = parsed.text.slice(0, answerLimit);
      const checked = await (state.completion?.finish(draft, session) ?? draft);
      const answer = await session.answer(checked, { calculations: state.calculations, protocol: state.protocol,
        completionChecked: state.completion?.active,
        completion: state.completion?.active ? undefined : state.completion?.review(session) });
      options.onKnowledgeAccepted?.();
      return answer;
    }
    const names = new Set(offeredFunctionNames(state.protocol, body));
    if (calls.length && calls.length <= 12 && !options.workSignal.aborted && options.generationBudget?.canGround() &&
        calls.every(call => names.has(call.name) && validGroundedCall(call, parsed))) {
      return { response, parsed, body };
    }
  }
  record('tool.guard', 'grounded_reply_rejected', { attempt: attemptId(response), calls: calls.length });
  throw Error('知识库模型回复格式无效');
}
