import { record } from './agent-trace.mjs';
import { knowledgeToolName } from './assistant-tools.mjs';
import { dispatchAuthorizedLocalTool } from './local-tool-registry.mjs';
import { isInvalidToolArgument, readSubjects, toolFailure } from './tool-result.mjs';
import { toolAllowedInBatch } from './tool-phase.mjs';
import { localDisplayHint } from './web-progress-display.mjs';
import { finishToolProgress, progressFailure, toolTraceOutcome, withProgress } from './web-progress.mjs';

export function toolArguments(call) {
  try { return JSON.parse(call.arguments); }
  catch { return undefined; }
}

// Keep exact arguments in the server-side binding. Expose only request-anchored subjects to the reviewer.
export function observeMcpResult(options, call, result, subjects, offer) {
  const args = toolArguments(call);
  const anchored = subjects ?? readSubjects(args, options.taskGoal ?? options.userMessage ?? '');
  const publicRead = offer?.external === true && offer.effect === 'read' && offer.personal === false && offer.definition.name === call.name;
  const callId = options.independentReview?.bindMcp?.(call.name, args, anchored, publicRead);
  if (publicRead && callId && result?.ok && result.tool === call.name) offer.bindPublicRead?.();
  options.onMcpResult?.({
    tool: call.name, result, ...(publicRead && { publicRead }), ...(callId && { callId }), ...(anchored && { subjects: anchored }),
    ...(Number.isInteger(call.taskIndex) && { taskIndex: call.taskIndex }),
  });
}

export async function executeWebTool(call, offer, protocol, local, hasPrerequisite, details,
  { progress, signal, workSignal, loop, guard, reserveAction, batch }) {
  const hint = offer.external ? offer.displayHint : localDisplayHint(offer.definition.name);
  const traceDetail = { ...details, ...(offer.external && { externalTool: true }) };
  let result, failure, admission, started, validatedArgs;
  let ms = null;
  const onAdmission = accepted => {
    admission = accepted;
    if (!offer.external && accepted === 'dispatched') started = performance.now();
  };
  try {
    result = await withProgress(progress, offer.external ? 'external_tool' : 'local_tool', workSignal, step => {
      signal?.throwIfAborted();
      const args = toolArguments(call);
      const context = { hasPrerequisite, progress, signal: workSignal, onAdmission,
        onRetry: failure => finishToolProgress(step, workSignal, failure),
        onValidated: value => {
          validatedArgs = value;
          record('tool.admission', 'validated', details, value);
        } };
      if (workSignal?.aborted) return toolFailure(call.name, 'TOOL_TURN_LIMIT', '本轮查询时间已用完。');
      if (batch && !toolAllowedInBatch(offer, batch.phase, batch.index, batch.size)) {
        return toolFailure(call.name, 'TOOL_NOT_AVAILABLE', '本轮无法使用该工具。');
      }
      const denied = guard?.();
      if (denied) return denied;
      if (offer.managesAttempts) return offer.execute(args, { ...context, guard, reserveAction });
      return loop.run(offer, args, async take => {
        const takeDispatch = guard ? submit => guard() ?? take(submit) : take;
        try {
          const execution = { ...context, takeDispatch, reserveAction, operation: guard?.operation };
          return await (reserveAction ? dispatchAuthorizedLocalTool(offer, args, execution) : offer.execute(args, execution));
        }
        finally { if (started !== undefined) ms = Math.round(performance.now() - started); }
      }, workSignal, onAdmission, { fresh: guard?.freshRead, checkReuse: () => offer.checkDispatch?.(args, context) });
    }, result => result.ok ? 'completed' : progressFailure(workSignal, result), hint);
  } catch (error) {
    failure = error;
    signal?.throwIfAborted();
    if (!workSignal?.aborted) throw error;
    result = toolFailure(call.name, 'TOOL_TURN_LIMIT', '本轮查询时间已用完。');
  } finally {
    const code = result?.error?.code;
    const outcome = admission ?? (isInvalidToolArgument(code) ? 'invalid' : 'denied');
    const status = result?.ok ? 'ok' : toolTraceOutcome(signal?.aborted ? signal : workSignal, failure ?? result, outcome);
    record('tool.result', status, { ...traceDetail, code: guard ? undefined : code, admission: outcome, ms },
      guard || offer.external || call.name === knowledgeToolName ? undefined : result);
  }
  if (!guard && call.name === knowledgeToolName && !result.ok) return { answer: result.error.message };
  if (!guard && call.name === knowledgeToolName && !result.data.evidence.length) return { result };
  const reminderEndsTurn = local.intent === call.name && offer.phase?.terminalOnSuccess;
  if (result.ok && call.name === 'list_reminders' && reminderEndsTurn && Array.isArray(result.data?.reminders)) {
    record('tool.destination', 'direct_reply', details);
    const answer = local.list(result.data.reminders);
    return guard ? { result, answer } : { answer };
  }
  if (guard) return { result, admission, validatedArgs };
  const reminder = result.data?.reminder;
  if (result.ok && offer.effect === 'staged_write' && reminderEndsTurn && local.hasPendingReminder(reminder)) {
    record('tool.destination', 'pending_commit', { ...details, code: reminder.code });
    return { answer: local.confirmation(call.name, reminder) };
  }
  const output = JSON.stringify(result);
  const destinationPayload = protocol === 'chat'
    ? { role: 'tool', tool_call_id: call.call_id, content: output }
    : { type: 'function_call_output', call_id: call.call_id, output };
  record('tool.destination', 'model_input', { ...details, nextAttempt: details.attempt && details.attempt + 1 },
    offer.external || call.name === knowledgeToolName ? undefined : destinationPayload);
  return { output, result, admission, validatedArgs };
}
