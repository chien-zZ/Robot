import { extractContentText, hasInlineThought, reasoningTypes } from './model-content.mjs';

const efforts = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
export const validEffort = value => efforts.has(value) || value === 'provider_default';
export const normalizeEffort = value => validEffort(value) ? value : 'none';
export const isNbilitySol = ({ base, model }) => base === 'https://api.nbility.ai/v1' && model === 'gpt-6.1-sol';

export function reasoningWire(candidate, path) {
  const requested = normalizeEffort(candidate.reasoningEffort);
  const target = URL.parse(candidate.base);
  const deepSeek = target?.origin === 'https://api.deepseek.com';
  const chat = path === '/chat/completions';
  const deepSeekChat = deepSeek && chat;
  if (requested === 'provider_default' || (requested === 'none' && chat && isNbilitySol(candidate))) {
    return { requested, sent: null, fields: {}, deepSeekChat };
  }
  const sent = deepSeek ? ({ minimal: 'low', medium: 'high', xhigh: 'high' }[requested] ?? requested) : requested;
  if (!chat) return { requested, sent, fields: { reasoning: { effort: sent } }, deepSeekChat };
  const fields = deepSeekChat
    ? { thinking: { type: sent === 'none' ? 'disabled' : 'enabled' }, ...(sent !== 'none' && { reasoning_effort: sent }) }
    : { reasoning_effort: sent };
  return { requested, sent, fields, deepSeekChat };
}

export function reportedEffort(data) {
  const values = [data?.reasoning?.effort, data?.reasoning_effort, data?.thinking?.type === 'disabled' ? 'none' : undefined]
    .filter(value => efforts.has(value));
  const thinkingEnabled = data?.thinking?.type === 'enabled' || data?.thinking?.enabled === true || data?.reasoning?.enabled === true;
  return { reported: values[0] ?? null, effortConflict: new Set(values).size > 1, thinkingEnabled };
}

const hasText = value => typeof value === 'string' && /\S/u.test(value);
const hasParts = parts => Array.isArray(parts) && parts.some(part => hasText(part?.text) || hasText(part?.content));

function hasReasoning(item) {
  return hasText(item?.reasoning_content) || hasText(item?.reasoning) || hasParts(item?.reasoning_details) ||
    (reasoningTypes.has(item?.type) && (hasText(item.text) || hasText(item.content) || hasParts(item.content) || hasParts(item.summary)));
}

function hasMessageThought(message, inline) {
  const { content } = message ?? {};
  return hasReasoning(message) || (Array.isArray(content) && content.some(hasReasoning)) ||
    (inline && hasInlineThought(extractContentText(content)));
}

export function observedReasoning(data) {
  return (Array.isArray(data?.choices) && data.choices.some(choice =>
    hasMessageThought(choice?.message, true) || hasMessageThought(choice?.delta, false))) ||
    (Array.isArray(data?.output) && data.output.some(item => hasMessageThought(item, true))) ||
    hasReasoning(data?.item) || (['response.reasoning_text.delta', 'response.reasoning_summary_text.delta'].includes(data?.type) &&
      hasText(data?.delta));
}

export function rejectedEffort(data) {
  const { param, code, message } = data?.error ?? {};
  const field = /\b(?:reasoning(?:[._]effort)?|thinking(?:\.type)?)\b/iu;
  return field.test(param ?? '') ||
    (field.test(message ?? '') && /unsupported|not supported|invalid|unknown|unrecognized|allowed|available|不支持|无效/iu.test([code, message].join(' ')));
}

export function reasoningStatus(requested, sent, reported, conflict, rejected = false, reasoningObserved = false) {
  // A provider report cannot confirm that an omitted setting was applied.
  if (requested === 'none' && sent === null) return 'unconfirmed';
  if (rejected) return 'unsupported';
  if (conflict || (sent !== null && reported !== null && sent !== reported) ||
      ((reported ?? sent) === 'none' && reasoningObserved)) return 'mismatch';
  if (reported !== null) return 'confirmed';
  return requested === 'provider_default' ? 'provider_default' : 'unconfirmed';
}

export function requestsChatUsage(base) {
  return ['https://api.openai.com', 'https://api.deepseek.com', 'https://openrouter.ai'].includes(URL.parse(base)?.origin);
}
