import { literalIn, toolScalars } from './tool-result.mjs';

export function sourceInputIn(text, input) {
  if (!literalIn(text, input)) return false;
  if (!/^[\w-]+$/u.test(input)) return true;
  return new RegExp('(?<![\\w-])' + RegExp.escape(input) + '(?![\\w-])', 'u').test(text);
}

function sourceClauses(goal) {
  return goal.split(/[：:，,；;、。！？!?\r\n]+/u)
    .map(clause => clause.trim().replace(/^(?:并\s*|and\s+)/iu, '')).filter(Boolean);
}

function frame(span, input) {
  if (!sourceInputIn(span, input)) return;
  const offset = span.indexOf(input);
  const before = span.slice(0, offset), after = span.slice(offset + input.length);
  if (!before.trim() || !after.trim() || span.indexOf(input, offset + input.length) !== -1) return;
  return { before, after };
}

function pairedClauses(clauses, span, input) {
  const parts = frame(span, input);
  if (!parts) return [];
  const { before, after } = parts;
  return clauses.flatMap(other => {
    if (other === span || !other.startsWith(before) || !other.endsWith(after)) return [];
    const value = other.slice(before.length, -after.length);
    return value.trim() && value !== input ? [{ span: other, value }] : [];
  });
}

export function userBindings(step) {
  return Object.values(step?.arguments ?? {}).filter(binding => binding.source === 'user').map(binding => binding.ref);
}

export function readScope(goal, rows) {
  const clauses = sourceClauses(goal);
  return rows.flatMap(proof => {
    if (!proof.resultSchema || !['read', 'none'].includes(proof.effect) || proof.grounded) return [];
    return [...toolScalars(proof.subjectArgs ?? proof.args)].flatMap(input =>
      clauses.filter(span => sourceInputIn(span, input)).flatMap(basis =>
        pairedClauses(clauses, basis, input).map(other => ({ ...other, basis, proof: proof.id }))));
  });
}

// Conflicting repeated labels can locate an exact mention, but cannot authorize a repair or prove a claim.
export function separateRepeatedSpans(inventory, pairs, steps = []) {
  const grouped = Map.groupBy(inventory, item => item.span);
  const byStep = new Map(steps.map(step => [step.id, step]));
  return inventory.map(item => {
    if (grouped.get(item.span).length < 2 || item.conflicted) return item;
    const inputs = [...(item.inputs ?? []), ...userBindings(byStep.get(item.step))];
    if (!inputs.length || inputs.every(input => sourceInputIn(item.span, input))) return item;
    const matches = new Set(pairs.filter(pair => pair.basis === item.span && inputs.includes(pair.value)).map(pair => pair.span));
    return { ...item, span: matches.size === 1 ? [...matches][0] : item.span, conflicted: true };
  });
}
