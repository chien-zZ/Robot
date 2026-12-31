const thinkBlock = /<think\b[^>]*>[\s\S]*?<\/think>/giu;
const openThink = /<think\b[^>]*(?:>[\s\S]*)?$/iu;
const closeThink = /<\/think>/giu;
export const reasoningTypes = new Set(['reasoning', 'thinking', 'thought']);
const hiddenTypes = new Set([...reasoningTypes, 'reasoning_text', 'summary_text']);
const contentTypes = new Set(['text', 'output_text', 'refusal', ...hiddenTypes]);

export function unsupportedPart(part) {
  if (typeof part === 'string') return false;
  if (!part || typeof part !== 'object' || Array.isArray(part)) return true;
  return !contentTypes.has(part.type) && !(part.type === undefined && typeof part.text === 'string');
}

export function embeddedOperation(content) {
  if (Array.isArray(content)) return content.some(unsupportedPart);
  return content != null && typeof content !== 'string';
}

export function stripThinking(value) {
  if (typeof value !== 'string') return '';
  let text = value.replace(thinkBlock, '');
  const closing = [...text.matchAll(closeThink)];
  if (closing.length) {
    const last = closing.at(-1);
    text = text.slice(last.index + last[0].length);
  }
  text = text.replace(openThink, '');
  return text.trim();
}

export function extractContentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const part of content) {
    if (typeof part === 'string') {
      parts.push(part);
      continue;
    }
    if (!part || typeof part !== 'object' || hiddenTypes.has(part.type)) continue;
    if (typeof part.text === 'string') parts.push(part.text);
    else if (typeof part.content === 'string' && part.type === 'text') parts.push(part.content);
  }
  return parts.join('');
}

function partialTagTail(buffer, tag) {
  const lower = buffer.toLowerCase();
  const max = Math.min(buffer.length, tag.length - 1);
  for (let len = max; len >= 1; len--) {
    if (tag.startsWith(lower.slice(-len))) return len;
  }
  return 0;
}

export function createThinkFilter(onText, onThought) {
  let inThink = false;
  let pending = '';

  function drain(final = false) {
    while (pending) {
      if (inThink) {
        const match = /<\/think>/iu.exec(pending);
        const keep = match ? 0 : partialTagTail(pending, '</think>');
        if (onThought && /\S/u.test(pending.slice(0, match?.index ?? pending.length - keep))) onThought();
        if (match) {
          pending = pending.slice(match.index + match[0].length);
          inThink = false;
          continue;
        }
        if (final) { pending = ''; return; }
        pending = keep ? pending.slice(-keep) : '';
        return;
      }
      const open = /<think\b[^>]*>/iu.exec(pending);
      const strayClose = /<\/think>/iu.exec(pending);
      if (strayClose && (!open || strayClose.index < open.index)) {
        pending = pending.slice(strayClose.index + strayClose[0].length);
        continue;
      }
      if (open) {
        if (open.index > 0) onText(pending.slice(0, open.index));
        pending = pending.slice(open.index + open[0].length);
        inThink = true;
        continue;
      }
      const openPrefix = /<think\b[^>]*$/iu.exec(pending);
      if (final) {
        onText(openPrefix ? pending.slice(0, openPrefix.index) : pending);
        pending = '';
        return;
      }
      const keep = Math.max(partialTagTail(pending, '<think>'), partialTagTail(pending, '</think>'));
      const hold = openPrefix ? Math.max(keep, pending.length - openPrefix.index) : keep;
      const emitLen = pending.length - hold;
      if (emitLen > 0) {
        onText(pending.slice(0, emitLen));
        pending = pending.slice(emitLen);
      }
      return;
    }
  }

  return {
    push(chunk) {
      if (typeof chunk !== 'string' || !chunk) return;
      pending += chunk;
      drain(false);
    },
    flush() { drain(true); },
  };
}

export function hasInlineThought(value) {
  if (!/<think\b/iu.test(value)) return false;
  let observed = false;
  const filter = createThinkFilter(() => {}, () => { observed = true; });
  filter.push(value);
  filter.flush();
  return observed;
}

