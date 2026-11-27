import { record } from './agent-trace.mjs';

const generationLimit = 6;
// Search review can audit, make two supplement attempts, rewrite and audit again.
const reviewReserve = 5;

export class ModelBudgetExceeded extends Error {
  constructor() { super('本轮模型请求次数已达上限'); }
}

export function modelBudget() {
  let used = 0;
  function take(limit, phase, purpose) {
    if (used >= limit) {
      record('model.budget', 'exhausted', { phase, purpose, used, limit });
      throw new ModelBudgetExceeded();
    }
    used += 1;
  }
  return {
    generation: purpose => take(generationLimit, 'generation', purpose),
    review: purpose => take(generationLimit + reviewReserve, 'review', purpose),
  };
}
