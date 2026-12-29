const scalarTypes = new Set(['null', 'boolean', 'string', 'integer', 'number']);
const plain = value => value != null && Object.getPrototypeOf(value) === Object.prototype;
export const reservedBindingKeys = Object.freeze(['__proto__', 'prototype', 'constructor']);
const maxArrayLength = 2 ** 32 - 1;
export const maxResultIndex = maxArrayLength - 1;

export const validResultKey = key => typeof key === 'string' && key.length > 0 && key.length <= 120 && !reservedBindingKeys.includes(key);
export const validResultIndex = index => Number.isSafeInteger(index) && index >= 0 && index <= maxResultIndex;
const arrayLengthFits = (length, schema) => length >= (schema.minItems ?? 0) && length <= (schema.maxItems ?? maxArrayLength);
const field = (schema, key) => Object.hasOwn(schema.properties ?? {}, key) ? schema.properties[key] : undefined;

// Copy only the public shape, without defaults, examples or metadata from the registration.
export function copyResultSchema(schema, depth = 0) {
  if (!plain(schema) || depth > 12) throw new TypeError('Unsupported local tool result schema');
  const { type, required = [], minItems = 0, maxItems = maxArrayLength } = schema;
  if (type === 'object' && plain(schema.properties) && schema.additionalProperties === false) {
    if (!Array.isArray(required) || [...required].some(key => !validResultKey(key) || !field(schema, key))) {
      throw new TypeError('Invalid required local tool result field');
    }
    const properties = Object.fromEntries(Object.keys(schema.properties).sort().map(key => {
      if (!validResultKey(key)) throw new TypeError('Invalid local tool result field');
      return [key, copyResultSchema(schema.properties[key], depth + 1)];
    }));
    return Object.freeze({ type, properties: Object.freeze(properties), additionalProperties: false,
      ...(required.length && { required: Object.freeze([...new Set(required)].sort()) }) });
  }
  if (type === 'array') {
    if (!Number.isSafeInteger(minItems) || !Number.isSafeInteger(maxItems) || minItems < 0 || maxItems > maxArrayLength || minItems > maxItems) {
      throw new TypeError('Invalid local tool result array bounds');
    }
    return Object.freeze({ type, items: copyResultSchema(schema.items, depth + 1),
      ...(minItems && { minItems }), ...(maxItems !== maxArrayLength && { maxItems }) });
  }
  if (scalarTypes.has(type)) return Object.freeze({ type });
  if (Array.isArray(type) && type.length && [...type].every(item => scalarTypes.has(item))) {
    const types = [...new Set(type)].sort();
    return Object.freeze({ type: types.length === 1 ? types[0] : Object.freeze(types) });
  }
  throw new TypeError('Unsupported local tool result schema');
}

function pathItem(schema, part) {
  if (schema.type === 'object' && validResultKey(part)) return field(schema, part);
  if (schema.type === 'array' && validResultIndex(part) && part < (schema.maxItems ?? maxArrayLength)) return schema.items;
}

export function resultPathSchema(schema, path) {
  for (const part of path) {
    schema = pathItem(schema, part);
    if (!schema) return;
  }
  return schema;
}

export function compatibleResultType(source, target) {
  if (!target?.type) return true;
  const types = [target.type].flat();
  if (source.type === 'object' && types.includes('object')) {
    const required = new Set([...(source.required ?? []), ...(target.required ?? [])]);
    const allowed = key => {
      const from = field(source, key), to = field(target, key);
      return Boolean(from && (to ? compatibleResultType(from, to) : target.additionalProperties !== false));
    };
    return required.size <= (target.maxProperties ?? Infinity) && [...required].every(allowed) &&
      (!target.minProperties || Object.keys(source.properties).filter(allowed).length >= target.minProperties);
  }
  if (source.type === 'array' && types.includes('array')) {
    const minimum = Math.max(source.minItems ?? 0, target.minItems ?? 0);
    return arrayLengthFits(minimum, source) && arrayLengthFits(minimum, target) &&
      (minimum === 0 || compatibleResultType(source.items, target.items));
  }
  return [source.type].flat().some(type => types.includes(type) ||
    (type === 'integer' && types.includes('number')) || (type === 'number' && types.includes('integer')));
}

function matchesResultSchema(value, schema) {
  return [schema.type].flat().some(type => {
    if (type === 'object') return plain(value) && (schema.required ?? []).every(key => Object.hasOwn(value, key)) &&
      Object.entries(value).every(([key, item]) => field(schema, key)
        ? matchesResultSchema(item, schema.properties[key]) : schema.additionalProperties === true && validResultKey(key));
    if (type === 'array') return Array.isArray(value) && arrayLengthFits(value.length, schema) &&
      value.every(item => matchesResultSchema(item, schema.items));
    if (type === 'null') return value === null;
    if (type === 'integer') return Number.isSafeInteger(value);
    if (type === 'number') return Number.isFinite(value);
    return typeof value === type;
  });
}

export function resultPathValue(value, path, schema) {
  for (const part of path) {
    const traversable = typeof part === 'number' ? validResultIndex(part) && Array.isArray(value) : validResultKey(part) && plain(value);
    if (!traversable || !Object.hasOwn(value, part)) return;
    if (schema) {
      if (Array.isArray(value) && !arrayLengthFits(value.length, schema)) return;
      schema = pathItem(schema, part);
      if (!schema) return;
    }
    value = value[part];
  }
  if (!schema || matchesResultSchema(value, schema)) return value;
}
