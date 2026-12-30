import { record } from './agent-trace.mjs';
import { isUncertainToolFailure } from './local-tool-registry.mjs';
import { missingToolPrerequisite, ordinaryToolPhase, groundedToolPhase, toolAllowedInBatch, toolRequiresFirstBatch } from './tool-phase.mjs';
import { isEmptyToolResult, isInvalidToolArgument, toolScalars } from './tool-result.mjs';
import { completionReview } from './web-completion.mjs';
import { completionLedger, takeInventory, visibleCompletionText } from './web-completion-proof.mjs';
import { sourceInputIn } from './web-completion-scope.mjs';
import { authorizeCompletionRead } from './web-task-decision.mjs';
import { reconsiderGoal } from './web-goal-coverage.mjs';

function eligibleLocalRepair(offer, args, ledger, loop) {
  return offer && ['none', 'read'].includes(offer.effect) && !offer.external &&
    !offer.lookupOperation && !offer.resolveAction &&
    offer.available?.() !== false && offer.validate(args) && !ledger.seen(offer, args) && !loop.paused(offer);
}

export function directCompletion(client, state, options, goal, rules, runTool) {
  const ledger = completionLedger(goal);
  let inventory, ran, conflicting, localRepairs;
  const { toolLoop: loop, workSignal, generationBudget } = options;
  // Review may recognize a protected operation without admitting it for direct dispatch or repair.
  const assessmentOffers = (offers = state.offered) => state.protectedPlanOffers.length
    ? new Map([...offers, ...state.protectedPlanOffers]) : offers;
  const available = () => !ran && !conflicting && !state.revoked && !state.uncertainWrite && !state.writeFailure;
  return {
    get active() { return Boolean(inventory); },
    identify(parsed) {
      inventory = takeInventory(parsed, goal, assessmentOffers());
      if (state.protectedPlanOffers.length && inventory) state.deliveryInventory = this.review()?.material().inventory;
    },
    reconsider(parsed) {
      if (!available()) return;
      const next = reconsiderGoal(state, options, parsed, goal, inventory?.items);
      // The restricted continuation must not remove local capabilities from the separate repair review.
      if (next) localRepairs ??= [...state.offered].filter(([, offer]) => !offer.external);
      return next;
    },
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
      const offered = localRepairs ? new Map([...localRepairs, ...state.offered]) : state.offered;
      const repair = async candidates => {
        const phase = session ? groundedToolPhase : ordinaryToolPhase;
        if (!options.tasks.mayRepairDirect || workSignal.aborted || loop.exhausted() || state.round >= loop.policy.toolBatches ||
            !generationBudget?.canRepair()) return;
        const selected = candidates.find(({ tool, args, span }) => {
          const offer = offered.get(tool);
          return eligibleLocalRepair(offer, args, ledger, loop) && toolAllowedInBatch(offer, phase, state.round, 1) && !toolRequiresFirstBatch(offer) &&
            !offer.phase?.terminalOnSuccess &&
            (session ? offer.groundedReceipt : [...toolScalars(args)].every(value => sourceInputIn(span, value))) &&
            !missingToolPrerequisite(offer.phase, name => state.completedTools.has(name));
        });
        if (!selected) return;
        if (session) await session.validateDispatch('knowledge_answer', workSignal);
        if (!await authorizeCompletionRead(client, state, goal, options, selected) || workSignal.aborted) return;
        const { tool, args } = selected;
        const offer = offered.get(tool);
        const previous = state.calls;
        const call = { name: tool, arguments: JSON.stringify(args), call_id: 'completion-repair' };
        state.calls = [call];
        try {
          record('task.repair', 'started', { tool });
          const { result } = await runTool(call, offer);
          if (result?.ok) return selected;
        } finally { state.calls = previous; }
      };
      const review = completionReview(client, { ...state, offered }, options, { goal, inventory: inventory?.items ?? [], ledger, repair, rules,
        assessmentOffers: assessmentOffers(offered),
        validateEvidence: session && (signal => session.validateDispatch('knowledge_answer', signal)) });
      return { ...review, recover(draft, audit, feedback) {
        if (!available()) return draft;
        ran = true;
        options.onToolCloseout?.();
        return review.recover(draft, audit, feedback);
      } };
    },
    finish(draft, session) {
      draft = visibleCompletionText(draft);
      if (!draft) throw Error('模型未提供可审核的答复正文');
      const review = this.review(session);
      if (review && (inventory || options.independentReview && review.requiresCoverage)) return review.recover(draft);
      if (!session && review) options.onCompletionReview?.(review);
      return draft;
    },
  };
}
