import { record } from './agent-trace.mjs';
import { isUncertainToolFailure } from './local-tool-registry.mjs';
import { missingToolPrerequisite, ordinaryToolPhase, groundedToolPhase, toolAllowedInBatch, toolRequiresFirstBatch } from './tool-phase.mjs';
import { isEmptyToolResult, isInvalidToolArgument, toolScalars } from './tool-result.mjs';
import { completionReview } from './web-completion.mjs';
import { completionLedger, takeInventory } from './web-completion-proof.mjs';
import { sourceInputIn } from './web-completion-scope.mjs';
import { authorizeCompletionRead } from './web-task-decision.mjs';

export function directCompletion(client, state, options, goal, rules, runTool) {
  const ledger = completionLedger(goal);
  let inventory, ran, conflicting;
  const { toolLoop: loop, workSignal, generationBudget } = options;
  // Review may recognize a protected operation without admitting it for direct dispatch or repair.
  const assessmentOffers = () => state.protectedPlanOffers.length
    ? new Map([...state.offered, ...state.protectedPlanOffers]) : state.offered;
  const eligible = (offer, args) => offer && ['none', 'read'].includes(offer.effect) && !offer.external &&
    !offer.lookupOperation && !offer.resolveAction &&
    offer.available?.() !== false && offer.validate(args) && !ledger.seen(offer, args) && !loop.paused(offer);
  const available = () => !ran && !conflicting && !state.revoked && !state.uncertainWrite && !state.writeFailure;
  return {
    get active() { return Boolean(inventory); },
    identify(parsed) { inventory = takeInventory(parsed, goal, assessmentOffers()); },
    attempt(offer, args) {
      if (offer.effect === 'staged_write') conflicting = true;
      ledger.attempt(offer, args);
    },
    observe(offer, args, { result, admission }, receipt) {
      if (!result) return;
      const code = result.error?.code;
      if (!result.ok && (isUncertainToolFailure(result) || admission === 'dispatched' &&
          !isEmptyToolResult(code) && !isInvalidToolArgument(code))) ledger.unsafe(offer);
      ledger.add(offer, args, result, { receipt, resultSchema: offer.resultSchema });
    },
    review(session) {
      if (!available()) return;
      const repair = async candidates => {
        const phase = session ? groundedToolPhase : ordinaryToolPhase;
        const index = state.round;
        if (!options.tasks.mayRepairDirect || workSignal.aborted || loop.exhausted() || index >= loop.policy.toolBatches ||
            !generationBudget?.canRepair()) return;
        const selected = candidates.find(({ tool, args, span }) => {
          const offer = state.offered.get(tool);
          return eligible(offer, args) && toolAllowedInBatch(offer, phase, index, 1) && !toolRequiresFirstBatch(offer) &&
            !offer.phase?.terminalOnSuccess &&
            (session ? offer.groundedReceipt : [...toolScalars(args)].every(value => sourceInputIn(span, value))) &&
            !missingToolPrerequisite(offer.phase, name => state.completedTools.has(name));
        });
        if (!selected) return;
        if (session) await session.validateDispatch('knowledge_answer', workSignal);
        if (!await authorizeCompletionRead(client, state, goal, options) || workSignal.aborted) return;
        const { tool, args } = selected;
        const offer = state.offered.get(tool);
        const previous = state.calls;
        const call = { name: tool, arguments: JSON.stringify(args), call_id: 'completion-repair' };
        state.calls = [call];
        try {
          record('task.repair', 'started', { tool });
          const { result } = await runTool(call, offer);
          if (result?.ok) return selected;
        } finally { state.calls = previous; }
      };
      const review = completionReview(client, state, options, { goal, inventory: inventory?.items ?? [], ledger, repair, rules,
        assessmentOffers: assessmentOffers(),
        validateEvidence: session && (signal => session.validateDispatch('knowledge_answer', signal)) });
      return { ...review, recover(draft, audit) {
        if (!available()) return draft;
        ran = true;
        options.onToolCloseout?.();
        return review.recover(draft, audit);
      } };
    },
    finish(draft, session) {
      const review = this.review(session);
      if (inventory && review) return review.recover(draft);
      if (!session && review) options.onCompletionReview?.(review);
      return draft;
    },
  };
}
