import { knowledgeToolName } from './assistant-tools.mjs';
import { problem } from './http-errors.mjs';
import { toolWorkWindow } from './tool-closeout.mjs';
import { answerLimit } from './model-adapter.mjs';
import { exclusiveProposal, finishTaskDecision } from './web-task-decision.mjs';
import { continueTask, taskContinuationName } from './web-task-continuation.mjs';
import { toolSuccess } from './tool-result.mjs';
import { taskGraphOffers } from './web-task-receipts.mjs';
import { staleAction } from './web-task-actions.mjs';
import { runTaskExecution } from './web-task-execution.mjs';
import { executeWebTool } from './web-tool-execution.mjs';

export async function executeTaskGraph(client, state, batches, options, local, { observe, render }) {
  let session, terminalReply;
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
      const call = { name: step.capability, arguments: JSON.stringify(args) };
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
    completionInventory: active.graph.inventory,
    signal, knowledgeSession, input, rules, ...window,
  }, local, {
    observe: (call, offer, result) => {
      if (result?.ok && !offer.external) options.onLocalResult?.(result);
    },
    render: parsed => parsed.text.slice(0, answerLimit),
  });
}

export function taskDecisionHandler(client, state, options, local, pending, question, {
  buildTools, observe, render, requiresClock,
}) {
  function execute(batches, active, tools = local, offers = state.offered, authorizedText = question, goal = question) {
    const deadline = Math.min(options.deadline ?? Infinity, active?.deadline ?? Infinity);
    const signal = active && (options.signal ? AbortSignal.any([options.signal, active.signal]) : active.signal);
    const continuation = active && { checkpoint: active.checkpoint, taskGoal: goal, completionInventory: active.graph.inventory,
      signal, ...toolWorkWindow({ signal, deadline }, options.toolLoop.policy) };
    if (continuation && tools.taskKnowledgeSession) continuation.knowledgeSession = tools.taskKnowledgeSession;
    const activeState = { ...state, offered: offers };
    const activeOptions = { ...options, ...continuation };
    return executeTaskGraph(client, activeState, batches, activeOptions, tools, {
      observe: (call, offer, result) => observe(activeState, call, offer, result, activeOptions, tools, authorizedText),
      render: (parsed, terminal) => render(activeState, parsed, activeOptions,
        requiresClock(goal), terminal ? { ...tools, intent: undefined } : tools),
    });
  }

  return parsed => {
    if (parsed.toolCalls.some(call => call.name === taskContinuationName)) {
      if (!exclusiveProposal(state, parsed, taskContinuationName)) throw problem(422, '本轮未能确认任务续办请求。');
      const tools = (text, goal) => {
        let session;
        const knowledgeSession = options.resumedKnowledgeSession && (() => session ??= options.resumedKnowledgeSession(goal));
        return { ...buildTools(goal, { ...options, userMessage: text, signal: options.workSignal, knowledgeSession }),
          taskKnowledgeSession: knowledgeSession };
      };
      return continueTask(parsed.toolCalls[0], options, pending, question, tools, execute);
    }
    const offers = new Map([...state.offered, ...state.protectedPlanOffers]);
    return finishTaskDecision(client, { ...state, offered: offers }, parsed, options,
      (batches, active) => execute(batches, active, local, offers), question);
  };
}
