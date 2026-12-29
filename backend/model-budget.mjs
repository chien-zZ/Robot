import { record } from './agent-trace.mjs';
import { modelPurposeStage } from './model-execution.mjs';

export const generationLimit = 6;
const reviewReserve = 5;
const reviewPurposes = new Set(['audit', 'reaudit', 'task_intent', 'completion_check']);

export class ModelBudgetExceeded extends Error {
  constructor() { super('本轮模型请求次数已达上限'); }
}

export function taskModelBudgetAvailable(usage) {
  return usage.generated < usage.limit && usage.reviewed < reviewReserve;
}

export function modelBudget(policy) {
  let generated = 0, reviewed = 0, finalized = false, repaired = false;
  let limit = policy?.generationRequests ?? generationLimit;
  let persist, reserve;
  const reserved = policy?.finalizeWithEvidence ? 1 : 0;
  const generationUsed = () => generated;
  const remainingGeneration = () => Math.max(0, limit - reserved - generationUsed());
  const canGenerate = () => remainingGeneration() > 0;
  const canRepair = () => canGenerate() && !repaired;
  const taskUsage = () => ({ generated, reviewed, finalized, limit, ...(repaired && { repaired }) });
  const hasFinalSlot = () => Boolean(reserved && !finalized && generated < limit);
  const canGenerateWithFollowup = () => canGenerate() &&
    (generationUsed() + 1 < limit - reserved || (hasFinalSlot() && generated + 1 < limit));
  function requireSlot(available, phase, purpose, used, ceiling) {
    if (!available) {
      record('model.budget', 'exhausted', { phase, purpose: modelPurposeStage(purpose) ? purpose : null, used, limit: ceiling });
      throw new ModelBudgetExceeded();
    }
  }
  function generation(purpose) {
    requireSlot(canGenerate(), 'generation', purpose, generationUsed(), limit - reserved);
    generated++;
  }
  function final(purpose) {
    requireSlot(hasFinalSlot(), 'final', purpose, generated, limit);
    finalized = true;
    generated++;
  }
  function review(purpose) {
    const used = reviewed;
    const ceiling = reviewReserve - (purpose === 'task_intent' ? 1 : 0);
    requireSlot(used < ceiling, 'review', purpose, used, ceiling);
    reviewed++;
  }
  return {
    taskUsage,
    bindRequest(claim) { reserve = claim; },
    bindTask(usage, save) {
      ({ generated, reviewed, finalized } = usage);
      repaired ||= Boolean(usage.repaired);
      limit = Math.min(limit, usage.limit);
      persist = save;
    },
    snapshot: () => ({ model_calls: generated + reviewed, model_limit: limit }),
    remainingGeneration,
    canGenerate,
    canGenerateWithFollowup,
    canRepair,
    canGround: () => canGenerate() || hasFinalSlot(),
    canReview: requests => reviewed + requests <= reviewReserve,
    generation, final, review,
    take(purpose) {
      if (purpose === 'completion_repair' || purpose === 'rewrite') {
        requireSlot(canRepair(), 'generation', purpose, generationUsed(), limit - reserved);
        generation(purpose);
        repaired = true;
        // Task continuations already persist the marker with the versioned task budget.
        if (!persist && reserve) return reserve().then(claimed => {
          if (!claimed) {
            generated--;
            throw new ModelBudgetExceeded();
          }
        });
      } else if (reviewPurposes.has(purpose)) review(purpose);
      else if (reserved && (purpose === 'tool_summary' && (!persist || hasFinalSlot()) ||
          (purpose === 'knowledge_answer' && !canGenerate()))) final(purpose);
      else generation(purpose);
      return persist?.(taskUsage());
    },
  };
}
