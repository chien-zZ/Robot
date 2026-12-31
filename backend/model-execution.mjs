import { observedReasoning, reasoningStatus, reportedEffort } from './model-reasoning.mjs';
import { estimateFlashCny, isOfficialFlash, matchesFlash } from './deepseek-pricing.mjs';

export const tokenFields = ['input_tokens', 'output_tokens', 'total_tokens', 'cache_hit_tokens', 'cache_miss_tokens',
  'cache_write_tokens', 'reasoning_tokens'];
export const count = value => Number.isSafeInteger(value) && value >= 0;
export const amount = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;

const purposeStages = new Map(Object.entries({
  answer: 'generation', knowledge_answer: 'generation', rewrite: 'generation', tool_summary: 'generation',
  // Trace readers still group historical requests. modelRoleForPurpose rejects new dispatches.
  search_supplement: 'search',
  audit: 'review', reaudit: 'review', preference: 'decision', travel_plan: 'decision',
  web_intent: 'decision', task_intent: 'generation', connection_test: 'probe',
  completion_check: 'generation', completion_repair: 'generation', completion_verify: 'generation',
  mcp_responsibility: 'generation',
}));
export const modelPurposeStage = purpose => purposeStages.get(purpose);

function providerUsage(usage, openRouter) {
  const input = usage?.input_tokens_details;
  const prompt = usage?.prompt_tokens_details;
  const fields = [
    [usage?.input_tokens, usage?.prompt_tokens],
    [usage?.output_tokens, usage?.completion_tokens],
    [usage?.total_tokens],
    [input?.cached_tokens, prompt?.cached_tokens, usage?.prompt_cache_hit_tokens],
    [usage?.prompt_cache_miss_tokens],
    [input?.cache_write_tokens, prompt?.cache_write_tokens],
    [usage?.output_tokens_details?.reasoning_tokens, usage?.completion_tokens_details?.reasoning_tokens],
  ];
  const values = fields.map(aliases => [...new Set(aliases.filter(count))]);
  const tokens = Object.fromEntries(tokenFields.flatMap((key, i) =>
    values[i].length === 1 ? [[key, values[i][0]]] : []));
  const conflicting = tokenFields.filter((_, i) => values[i].length > 1 || fields[i].some(value => value != null && !count(value)));
  const costUsd = usage?.cost_usd ?? ((openRouter || usage?.currency === 'USD') ? usage?.cost : undefined);
  return { tokens, conflicting, costUsd };
}

function reconcile(tokens, conflicting) {
  const { input_tokens: input, output_tokens: output, total_tokens: total, cache_hit_tokens: hit,
    cache_miss_tokens: miss, cache_write_tokens: write, reasoning_tokens: reasoning } = tokens;
  if (count(total) && ((count(input) && total < input) || (count(output) && total < output) ||
      (count(input) && count(output) && total !== input + output))) conflicting.add('total_tokens');
  if (count(input)) {
    if (count(hit) && (hit > input || (count(miss) && hit + miss !== input))) conflicting.add('cache_hit_tokens');
    if (count(miss) && (miss > input || (count(hit) && hit + miss !== input))) conflicting.add('cache_miss_tokens');
    if (count(write) && write > input) conflicting.add('cache_write_tokens');
    if (count(hit) && hit <= input && !count(miss) &&
        !['input_tokens', 'cache_hit_tokens', 'cache_miss_tokens'].some(key => conflicting.has(key))) {
      tokens.cache_miss_tokens = input - hit;
    }
  }
  if (count(reasoning) && count(output) && reasoning > output) conflicting.add('reasoning_tokens');
  for (const key of conflicting) if (tokenFields.includes(key)) delete tokens[key];
  return tokens;
}

export function modelExecution({ requested, sent }, base, { model, now = Date.now } = {}) {
  const start = performance.now();
  const flash = isOfficialFlash(base, model);
  const startedAt = flash ? now() : null;
  const openRouter = URL.parse(base)?.origin === 'https://openrouter.ai';
  let firstOutputMs = null;
  let reported = null;
  let effortConflict = false;
  let thought = false;
  let costUsd = null;
  let matchedModel = true;
  let finalUsage;
  const tokens = {};
  const conflicting = new Set();
  return {
    firstOutput() { firstOutputMs ??= Math.round(performance.now() - start); },
    noteThought() { thought = true; },
    observe(data, final = false) {
      const effort = reportedEffort(data);
      effortConflict ||= effort.effortConflict || (reported !== null && effort.reported !== null && reported !== effort.reported);
      reported ??= effort.reported;
      thought ||= effort.thinkingEnabled || observedReasoning(data);
      const usage = providerUsage(data?.usage, openRouter);
      for (const [key, value] of Object.entries(usage.tokens)) if (count(tokens[key]) && value < tokens[key]) conflicting.add(key);
      Object.assign(tokens, usage.tokens);
      for (const key of usage.conflicting) conflicting.add(key);
      if (amount(usage.costUsd)) costUsd = usage.costUsd;
      if (flash) {
        matchedModel &&= matchesFlash(data?.model);
        if (final && data?.usage) finalUsage = reconcile({ ...usage.tokens }, new Set(usage.conflicting));
      }
    },
    snapshot(unsupported = false, completed = false) {
      const conflicts = new Set(conflicting);
      const usage = reconcile({ ...tokens }, conflicts);
      const elapsed = performance.now() - start;
      const estimatedCostCny = completed && flash && matchedModel && !conflicts.size ? estimateFlashCny(finalUsage, startedAt, elapsed) : null;
      return {
        requestedEffort: requested, sentEffort: sent, reportedEffort: effortConflict ? null : reported,
        reasoningStatus: reasoningStatus(requested, sent, reported, effortConflict, unsupported, thought || usage.reasoning_tokens > 0),
        firstOutputMs, ms: Math.round(elapsed), tokens: usage, costUsd, estimatedCostCny, usageConflict: conflicts.size > 0,
      };
    },
  };
}
