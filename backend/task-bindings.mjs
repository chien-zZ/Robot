import { toolEvidenceData } from './tool-result.mjs';
import {
  compatibleResultType, reservedBindingKeys, resultPathSchema, resultPathValue, validResultIndex, validResultKey,
} from './task-result-schema.mjs';

const plain = value => value != null && Object.getPrototypeOf(value) === Object.prototype;
const validPathKey = key => validResultKey(key) || validResultIndex(key);
const exact = (value, ...fields) => Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));

function validResultBinding(step, binding, target, resultSchema) {
  if (!exact(binding, 'source', 'ref', 'path') || !step.dependsOn.includes(binding.ref) ||
      !Array.isArray(binding.path) || binding.path.length > 12 || !binding.path.every(validPathKey)) return false;
  const source = resultSchema(binding.ref);
  if (!source) return true;
  const selected = resultPathSchema(source, binding.path);
  return Boolean(selected && compatibleResultType(selected, target));
}

export function validateTaskBindings(step, offer, missing, referenced, userMessages, resultSchema) {
  const schema = offer.definition?.parameters;
  const bindings = step.arguments;
  if (schema?.type !== 'object' || typeof offer.validate !== 'function' || !plain(bindings) ||
      (schema.required ?? []).some(key => !Object.hasOwn(bindings, key))) return false;
  const known = [];
  for (const [key, binding] of Object.entries(bindings)) {
    if (!Object.hasOwn(schema.properties ?? {}, key) || reservedBindingKeys.includes(key) || !plain(binding)) return false;
    if (binding.source === 'literal' && exact(binding, 'source', 'value')) known.push([key, binding.value]);
    else if (binding.source === 'user' && exact(binding, 'source', 'ref') && typeof binding.ref === 'string' &&
      binding.ref.trim() && userMessages.some(message => message.includes(binding.ref))) known.push([key, binding.ref]);
    else if (binding.source === 'result' && validResultBinding(step, binding, schema.properties[key], resultSchema)) continue;
    else if (binding.source === 'missing' && exact(binding, 'source', 'ref') && missing.has(binding.ref)) referenced.add(binding.ref);
    else return false;
  }
  return offer.validate(Object.fromEntries(known), { partial: known.length !== Object.keys(bindings).length });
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
