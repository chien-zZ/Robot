import { toolEvidenceData } from './tool-result.mjs';
import {
  compatibleResultType, reservedBindingKeys, resultPathSchema, resultPathValue, validResultIndex, validResultKey,
} from './task-result-schema.mjs';

export const taskIdPattern = /^[a-z][a-z0-9_-]{0,31}$/u;
export const isTaskId = value => typeof value === 'string' && taskIdPattern.test(value);
const plain = value => value != null && Object.getPrototypeOf(value) === Object.prototype;
const validPathKey = key => validResultKey(key) || validResultIndex(key);
const exact = (value, ...fields) => Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));

function resultBindingFailure(step, binding, target, resultSchema) {
  if (!exact(binding, 'source', 'ref', 'path') || !isTaskId(binding.ref)) return 'binding_malformed';
  if (!step.dependsOn.includes(binding.ref)) return 'result_not_dependency';
  if (!Array.isArray(binding.path) || binding.path.length > 12 || !binding.path.every(validPathKey)) return 'result_path';
  const source = resultSchema(binding.ref);
  if (!source) return;
  const selected = resultPathSchema(source, binding.path);
  if (!selected) return 'result_path';
  if (!compatibleResultType(selected, target)) return 'result_type';
}

export function taskBindingFailure(step, offer, missing, referenced, userMessages, resultSchema) {
  const schema = offer.definition?.parameters;
  const bindings = step.arguments;
  if (schema?.type !== 'object' || typeof offer.validate !== 'function') return { rule: 'binding_schema' };
  if (!plain(bindings)) return { rule: 'arguments_malformed' };
  if ((schema.required ?? []).some(key => !Object.hasOwn(bindings, key))) return { rule: 'argument_required' };
  const known = [];
  const entries = Object.entries(bindings);
  for (const [argumentIndex, [key, binding]] of entries.entries()) {
    if (!Object.hasOwn(schema.properties ?? {}, key) || reservedBindingKeys.includes(key)) return { rule: 'argument_unknown', argumentIndex };
    if (!plain(binding)) return { rule: 'binding_malformed', argumentIndex };
    if (binding.source === 'literal' && exact(binding, 'source', 'value')) {
      known.push([key, binding.value]);
    } else if (binding.source === 'user' && exact(binding, 'source', 'ref') && typeof binding.ref === 'string' && binding.ref.trim()) {
      if (!userMessages.some(message => message.includes(binding.ref))) return { rule: 'user_unmatched', argumentIndex };
      known.push([key, binding.ref]);
    } else if (binding.source === 'result') {
      const rule = resultBindingFailure(step, binding, schema.properties[key], resultSchema);
      if (rule) return { rule, argumentIndex };
    } else if (binding.source === 'missing' && exact(binding, 'source', 'ref') && isTaskId(binding.ref)) {
      if (!missing.has(binding.ref)) return { rule: 'missing_unknown', argumentIndex };
      referenced.add(binding.ref);
    } else {
      return { rule: 'binding_malformed', argumentIndex };
    }
  }
  if (!offer.validate(Object.fromEntries(known), { partial: known.length !== entries.length })) return { rule: 'arguments_invalid' };
}

export function bindTaskArguments(bindings, outcomes, supplied = {}) {
  const entries = [];
  for (const [key, binding] of Object.entries(bindings)) {
    let value = binding.source === 'literal' ? binding.value : binding.ref;
    if (binding.source === 'missing') value = supplied[binding.ref]?.value;
    if (binding.source === 'result') {
      const { result, resultSchema } = outcomes.get(binding.ref) ?? {};
      if (!result?.ok) return;
      value = resultPathValue(toolEvidenceData(result), binding.path, resultSchema);
    }
    if (value === undefined) return;
    entries.push([key, value]);
  }
  return Object.fromEntries(entries);
}
