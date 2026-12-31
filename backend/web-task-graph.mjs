import { knowledgeToolName } from './assistant-tools.mjs';
import { problem } from './http-errors.mjs';
import { toolWorkWindow } from './tool-closeout.mjs';
import { answerLimit } from './model-adapter.mjs';
import { exclusiveEnvelope, exclusiveProposal, finishTaskDecision, requireTaskExecutionIntent } from './web-task-decision.mjs';
import { continueTask, taskContinuationName } from './web-task-continuation.mjs';
import { toolSuccess } from './tool-result.mjs';
import { taskGraphOffers } from './web-task-receipts.mjs';
import { staleAction } from './web-task-actions.mjs';
import { runTaskExecution } from './web-task-execution.mjs';
import { executeWebTool, observeMcpResult, toolArguments } from './web-tool-execution.mjs';
import { changeProposalName, proposalBytes } from './task-plan.mjs';
import { proposeChanges } from './web-task-changes.mjs';
import { record } from './agent-trace.mjs';

export async function executeTaskGraph(client, state, batches, options, local, { observe, render }) {
  let session, terminalReply;
  const steps = batches.flat();
  const calculations = [];
  const { workSignal, signal, toolLoop: loop } = options;
  async function dispatch(step, offer, args, guard, reserveAction) {
    const name = step.capability;
    if (session) await session.validateDispatch(name, workSignal);
    if (state.externalAttempted) await options.mcpTurn?.assertModelEvidence?.();
    const call = { name, arguments: JSON.stringify(args) };
    const { result, validatedArgs, answer } = await executeWebTool(call, offer, state.protocol, local, guard.hasPrerequisite,
      { tool: name, attempt: state.attempt }, { progress: options.turn?.progress, signal, workSignal, loop, guard, batch: guard.batch,
        reserveAction: reserveAction && (() => reserveAction(session && (db => session.validateDispatch(name, workSignal, db)))) });
    if (answer) {
      return { result: toolSuccess(name, { answer }), terminal: true };
    }
    if (name === knowledgeToolName) {
      if (!result?.ok || !result.data.evidence.length) return {};
      const obtained = options.knowledgeSession();
      return { result, obtained, ...(options.checkpoint && { evidence: obtained.taskEvidence() }) };
    }
    if (session && offer.groundedReceipt && result?.ok && !offer.groundedReceipt(validatedArgs, result)) return {};
    return { result, validatedArgs };
  }
  return runTaskExecution(client, state, batches, options, {
    dispatch, grounding: () => session,
    async restoreEvidence(result, signal, evidence) {
      if (result.tool !== knowledgeToolName || !options.knowledgeSession) return false;
      const candidate = options.knowledgeSession();
      if (!await candidate.restoreTaskEvidence(evidence, signal)) return false;
      session = candidate;
      return true;
    },
    observeOutcome(step, offer, args, { result, obtained, terminal, validatedArgs = args }) {
      if (step.capability === knowledgeToolName) {
        if (obtained) session = obtained;
        return;
      }
      if (terminal) terminalReply = true;
      const call = { name: step.capability, arguments: JSON.stringify(args), taskIndex: steps.indexOf(step) };
      if (session && offer.groundedReceipt?.(validatedArgs, result)) {
        const receipt = `C${calculations.length + 1}`;
        calculations.push({ id: receipt, args: validatedArgs, result: result.data });
        return receipt;
      }
      observe(call, offer, result);
    },
    async prepareGrounding(draft, taskExecution, completion) {
      const answer = await session.answer(draft, { calculations, protocol: state.protocol, taskExecution, completion });
      options.onKnowledgeAccepted?.();
      return answer;
    },
    render: parsed => render(parsed, terminalReply),
  });
}

export async function resumeWebAction(client, options, input, rules, buildTools) {
  const active = await options.tasks.adopt();
  options.onTaskGoal?.(active.goal);
  const signal = AbortSignal.any([options.signal, active.signal]);
  const deadline = Math.min(options.deadline, active.deadline);
  const window = toolWorkWindow({ signal, deadline }, options.toolLoop.policy);
  const text = [active.goal, ...Object.values(active.inputs).map(value => value.source)].join('\n');
  const knowledgeSession = options.resumedKnowledgeSession && (() => session ??= options.resumedKnowledgeSession(active.goal));
  let session;
  const local = buildTools(active.goal, { ...options, userMessage: text, knowledgeSession, signal: window.workSignal });
  const offers = taskGraphOffers(active.graph, local.offer);
  if (!offers) throw staleAction();
  const steps = new Map(active.graph.plan.steps.map(step => [step.id, step]));
  const batches = active.graph.batches.map(batch => batch.map(id => steps.get(id)));
  return executeTaskGraph(client, { offered: offers }, batches, {
    ...options, checkpoint: active.checkpoint, approvedStep: active.approvedStep, taskGoal: active.goal,
    completionInventory: active.graph.inventory, observed: active.graph.observed, content: active.graph.content, calendarDays: active.graph.calendarDays,
    referenceCalendar: active.graph.referenceCalendar,
    signal, knowledgeSession, input, rules, ...window,
  }, local, {
    observe: (call, offer, result) => {
      if (offer.external) observeMcpResult(options, call, result);
      else if (result?.ok) options.onLocalResult?.(result, undefined, toolArguments(call));
    },
    render: parsed => parsed.text.slice(0, answerLimit),
  }).catch(error => {
    if (error.details?.code === 'WEB_ACTION_STALE' && [...active.checkpoint.attempts.values()].some(attempt =>
      attempt.identity.actionId && attempt.receipt?.result?.ok)) {
      throw problem(409, '当前操作的依据已变化。系统未撤销先前已完成的操作，请逐项核对操作记录。', error.details);
    }
    throw error;
  });
}

function correctionAvailable(state, options, kind, reason = kind) {
  const { toolLoop: loop, workSignal, generationBudget } = options;
  record('task.plan', 'rejected', { attempt: state.attempt, reason });
  if (!options.tasks?.actions || !state.decisionOffers.has(changeProposalName) || state.calculations ||
      state.revoked || state.uncertainWrite || state.writeFailure || workSignal.aborted || loop.exhausted() ||
      state.round + 1 >= loop.policy.toolBatches || generationBudget?.canGenerateWithFollowup(2) === false ||
      loop.policy.invalidArgumentsPerTool < 2) return false;
  const sent = state.corrections ??= new Set();
  if (sent.has(kind) || sent.size >= loop.policy.invalidArgumentsPerTool) return false;
  sent.add(kind);
  return true;
}

export function taskDecisionHandler(client, state, options, local, pending, question, {
  buildTools, observe, render, requiresClock, feedback,
}) {
  function execute(batches, active, tools = local, offers = state.offered, authorizedText = question, goal = question) {
    const deadline = Math.min(options.deadline ?? Infinity, active?.deadline ?? Infinity);
    const signal = active && (options.signal ? AbortSignal.any([options.signal, active.signal]) : active.signal);
    const continuation = active && { checkpoint: active.checkpoint, taskGoal: goal, completionInventory: active.graph.inventory,
      signal, ...toolWorkWindow({ signal, deadline }, options.toolLoop.policy) };
    if (continuation && tools.taskKnowledgeSession) continuation.knowledgeSession = tools.taskKnowledgeSession;
    const activeState = { ...state, offered: offers };
    const activeOptions = { ...options, ...continuation, observed: active?.graph.observed, content: active?.graph.content,
      proposalReads: state.proposalReads, calendarDays: active?.graph.calendarDays, referenceCalendar: active?.graph.referenceCalendar };
    return executeTaskGraph(client, activeState, batches, activeOptions, tools, {
      observe: (call, offer, result) => observe(activeState, call, offer, result, activeOptions, tools, authorizedText),
      render: (parsed, terminal) => render(activeState, parsed, activeOptions,
        requiresClock(goal), terminal ? { ...tools, intent: undefined } : tools),
    });
  }

  return parsed => {
    const [call] = parsed.toolCalls;
    const forbidden = state.changeOffers?.get(call?.name);
    if (forbidden && !parsed.taskProposal) {
      if (exclusiveEnvelope(state, parsed, call.name) && Buffer.byteLength(call.arguments) <= proposalBytes &&
          forbidden.validate(toolArguments(call)) && correctionAvailable(state, options, 'direct_write')) {
        return feedback(parsed, '直接调用已拒绝，未执行。仅当用户明确要求变更且证据充分时，重新单独调用 propose_changes，'
          + '使用本次提供的 # 编号，列全操作、回执编号和实参。否则请澄清。');
      }
      return state.failure();
    }
    if (parsed.toolCalls.some(call => call.name === taskContinuationName)) {
      if (!exclusiveProposal(state, parsed, taskContinuationName)) throw problem(422, '本轮未能确认任务续办请求。');
      const tools = (text, goal) => {
        let session;
        const knowledgeSession = options.resumedKnowledgeSession && (() => session ??= options.resumedKnowledgeSession(goal));
        return { ...buildTools(goal, { ...options, userMessage: text, signal: options.workSignal, knowledgeSession }),
          taskKnowledgeSession: knowledgeSession };
      };
      const reviewResolved = (plan, offered, original) =>
        requireTaskExecutionIntent(client, { ...state, offered }, original, options, plan);
      return continueTask(parsed.toolCalls[0], options, pending, question, tools, execute, reviewResolved);
    }
    const offers = new Map([...state.offered, ...(state.changeOffers ?? state.protectedPlanOffers)]);
    let proposal;
    if (exclusiveProposal(state, parsed, changeProposalName) && options.tasks?.actions) {
      proposal = proposeChanges(state, parsed.toolCalls[0].arguments, question, options.toolLoop, options.calendar);
      if (proposal?.ambiguous) {
        record('task.plan', 'rejected', { attempt: state.attempt, reason: 'ambiguous' });
        throw problem(422, '查询结果包含多个候选项，请指定唯一目标后再发起操作。');
      }
      if (proposal?.feedback) {
        if (!correctionAvailable(state, options, 'bindings', proposal.reason)) {
          throw problem(422, '无法核实变更参数，请明确提供唯一目标和所需的值。');
        }
        return feedback(parsed, proposal.feedback);
      }
      for (const { offer } of proposal?.observed?.values() ?? []) offers.set(offer.definition.name, offer);
    }
    const context = { ...state, offered: offers, observed: proposal?.observed, content: proposal?.content, calendar: proposal?.calendar };
    return finishTaskDecision(client, context, parsed, options,
      (batches, active) => execute(batches, active, local, offers), question, proposal?.raw);
  };
}
