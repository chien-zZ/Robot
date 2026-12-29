import { externalNamePattern } from './mcp-catalog.mjs';
import { ModelBudgetExceeded } from './model-budget.mjs';
import { toolFailure, toolSuccess } from './tool-result.mjs';
import { isTaskDecision } from './task-plan.mjs';
import { copyResultSchema } from './task-result-schema.mjs';
import { missingToolPrerequisite } from './tool-phase.mjs';

const effects = new Set(['none', 'read', 'staged_write']);
const objectSchemaKeys = new Set(['type', 'properties', 'required', 'additionalProperties']);
const fieldSchemaKeys = new Set(['type', 'description', 'minimum', 'maximum']);
const invalidResult = 'INVALID_TOOL_RESULT';
const executionFailed = 'TOOL_EXECUTION_FAILED';
const effectRunners = new WeakMap();
const calendarObservations = new WeakMap();

// Private host provenance, never reconstructed from tool output or provider metadata.
export function markCalendarObservation(result, instant, timeZone) {
  calendarObservations.set(result, Object.freeze({ instant: new Date(instant).getTime(), timeZone }));
  return result;
}

export function calendarObservation(result) {
  return calendarObservations.get(result);
}
const recoveryFlags = new Set(['deterministic', 'revalidate', 'freshRead']);

export function dispatchAuthorizedLocalTool(offer, args, state) {
  return effectRunners.get(offer)(args, state);
}

function plainObject(value) {
  return value != null && Object.getPrototypeOf(value) === Object.prototype;
}

function supportedField(field) {
  if (!plainObject(field) || Object.keys(field).some(key => !fieldSchemaKeys.has(key))) return false;
  const { type, description, minimum, maximum } = field;
  if (description !== undefined && typeof description !== 'string') return false;
  if (type === 'string') return minimum === undefined && maximum === undefined;
  return type === 'integer' && (minimum === undefined || Number.isSafeInteger(minimum)) &&
    (maximum === undefined || Number.isSafeInteger(maximum)) && !(minimum > maximum);
}

// The supported subset is a closed, flat object with string and safe-integer fields.
function copyParameters(schema) {
  if (!plainObject(schema) || Object.keys(schema).some(key => !objectSchemaKeys.has(key))) {
    throw new TypeError('Unsupported local tool parameters');
  }
  const { type, properties, required = [], additionalProperties } = schema;
  if (type !== 'object' || additionalProperties !== false || !plainObject(properties) || !Array.isArray(required) ||
      required.some(key => typeof key !== 'string' || !Object.hasOwn(properties, key)) ||
      Object.values(properties).some(field => !supportedField(field))) {
    throw new TypeError('Unsupported local tool parameters');
  }
  const fields = Object.fromEntries(Object.entries(properties).map(([key, field]) => [key, Object.freeze({ ...field })]));
  return Object.freeze({
    type, properties: Object.freeze(fields),
    ...(Object.hasOwn(schema, 'required') ? { required: Object.freeze([...required]) } : {}),
    additionalProperties,
  });
}

function validArguments(schema, args, partial = false) {
  return plainObject(args) && (partial || (schema.required ?? []).every(key => Object.hasOwn(args, key))) &&
    Object.entries(args).every(([key, value]) => {
      if (!Object.hasOwn(schema.properties, key)) return false;
      const { type, minimum, maximum } = schema.properties[key];
      if (type === 'string') return typeof value === 'string';
      return Number.isSafeInteger(value) && (minimum === undefined || value >= minimum) &&
        (maximum === undefined || value <= maximum);
    });
}

function exactFields(value, keys) {
  return plainObject(value) && Reflect.ownKeys(value).length === keys.length && keys.every(key => {
    const field = Object.getOwnPropertyDescriptor(value, key);
    return field?.enumerable && Object.hasOwn(field, 'value');
  });
}

function jsonValue(_, value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value) ||
      Array.isArray(value) || plainObject(value)) return value;
  throw new TypeError('Non-JSON tool data');
}

function checkedResult(name, result) {
  try {
    if (exactFields(result, ['tool', 'ok', 'data', 'error']) && result.tool === name) {
      const { ok, data, error } = result;
      if (ok === true && error === null) return toolSuccess(name, JSON.parse(JSON.stringify(data, jsonValue)));
      if (ok === false && data === null && exactFields(error, ['code', 'message']) &&
          typeof error.code === 'string' && error.code.trim() && typeof error.message === 'string' && error.message.trim()) {
        return toolFailure(name, error.code, error.message);
      }
    }
  } catch {
    // A malformed, cyclic or unserializable result is discarded before it can reach a model or trace.
  }
  return toolFailure(name, invalidResult, '工具返回格式无效。');
}

export function isUncertainToolFailure(result) {
  return result.error?.code === invalidResult || result.error?.code === executionFailed;
}

function localOffer(entry, context) {
  const { definition, effect } = entry;
  const { name } = definition;
  const phase = typeof entry.phase === 'function' ? entry.phase(context) : entry.phase;
  const limits = typeof entry.limits === 'function' ? entry.limits(context) : entry.limits;
  const dispatchFailure = (args, state) => {
    const prerequisite = missingToolPrerequisite(phase, state?.hasPrerequisite);
    if (prerequisite) return entry.prerequisiteFailure?.(prerequisite) ??
      toolFailure(name, 'TOOL_NOT_AVAILABLE', '请先完成前置步骤。');
    return entry.checkDispatch?.(args, context, state);
  };
  async function execute(args, state) {
    if (context.signal?.aborted) return toolFailure(name, 'CANCELLED', '工具调用已取消。');
    if (entry.available(context) !== true) return toolFailure(name, 'TOOL_NOT_AVAILABLE', '本轮无法使用该工具。');
    if (!validArguments(definition.parameters, args)) {
      return toolFailure(name, 'INVALID_ARGUMENTS', entry.invalidArguments);
    }
    const denied = dispatchFailure(args, state);
    if (denied) return denied;
    state?.onValidated?.(args);
    let runState = state;
    if (entry.authorization) {
      const { reserveAction, ...execution } = state;
      runState = { ...execution, action: await reserveAction() };
      Object.freeze(args);
    } else if (context.assertAccess) {
      await context.assertAccess();
      if (entry.available(context) !== true) return toolFailure(name, 'TOOL_NOT_AVAILABLE', '本轮无法使用该工具。');
    }
    context.signal?.throwIfAborted();
    if (!entry.deferDispatch) {
      const denied = state?.takeDispatch?.();
      if (denied) return denied;
    }
    let result;
    try { result = await entry.run(args, context, runState); }
    catch (error) {
      context.signal?.throwIfAborted();
      if (error?.status || error instanceof ModelBudgetExceeded || error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error;
      return toolFailure(name, executionFailed, '工具执行失败。');
    }
    context.signal?.throwIfAborted();
    const checked = checkedResult(name, result);
    if (checked.ok && effect === 'read' && calendarObservations.has(result)) {
      calendarObservations.set(checked, calendarObservations.get(result));
    }
    return checked;
  }
  const offer = Object.freeze({
    definition, effect, execute: entry.authorization
      ? () => toolFailure(name, 'ACTION_REQUIRED', '请在会话中确认具体操作。') : execute,
    canonicalArguments: entry.canonicalArguments, deferDispatch: entry.deferDispatch, phase, limits,
    checkDispatch: (args, state) => validArguments(definition.parameters, args) ? dispatchFailure(args, state) : undefined,
    groundedReceipt: entry.groundedReceipt,
    resolveAction: entry.authorization?.resolve,
    taskRevision: entry.taskRevision, recovery: entry.recovery, resultSchema: entry.resultSchema,
    lookupOperation: entry.lookupOperation && (async (operation, db, signal) => {
      if (entry.available(context) !== true) return;
      const result = await entry.lookupOperation(operation, { db, signal });
      if (result !== undefined) return checkedResult(name, result);
    }),
    authorizeReuse: context.assertAccess,
    validate: (args, { partial } = {}) => validArguments(definition.parameters, args, partial),
    available: () => entry.available(context) === true,
  });
  if (entry.authorization) effectRunners.set(offer, execute);
  return offer;
}

export function createLocalToolRegistry(registrations) {
  const entries = new Map();
  for (const {
    definition, effect, available, run, canonicalArguments, phase, limits, taskRevision, authorization, checkDispatch, groundedReceipt,
    recovery, lookupOperation, prerequisiteFailure, resultSchema,
    deferDispatch = false, invalidArguments = '工具参数格式无效。',
  } of registrations) {
    const { type, name, description, strict, parameters } = definition;
    if (type !== 'function' || typeof name !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/u.test(name) ||
        typeof description !== 'string' || typeof strict !== 'boolean' || !effects.has(effect) ||
        typeof available !== 'function' || typeof run !== 'function' || typeof invalidArguments !== 'string' ||
        [canonicalArguments, checkDispatch, groundedReceipt, prerequisiteFailure].some(callback =>
          callback !== undefined && typeof callback !== 'function') ||
        typeof deferDispatch !== 'boolean') {
      throw new TypeError('Invalid local tool registration');
    }
    if (externalNamePattern.test(name)) throw new TypeError(`Reserved external tool name: ${name}`);
    if (isTaskDecision(name)) throw new TypeError(`Reserved control function name: ${name}`);
    if (entries.has(name)) throw new TypeError(`Duplicate local tool: ${name}`);
    if (authorization !== undefined && (!plainObject(authorization) || effect !== 'staged_write' || !Number.isSafeInteger(taskRevision) ||
        taskRevision < 1 || typeof authorization.resolve !== 'function' || deferDispatch)) {
      throw new TypeError('Invalid local action declaration');
    }
    if (recovery !== undefined && (!plainObject(recovery) || !Number.isSafeInteger(taskRevision) || taskRevision < 1 ||
        Object.entries(recovery).some(([key, value]) => !recoveryFlags.has(key) || value !== true) ||
        (recovery.deterministic && effect !== 'none') || (recovery.revalidate && !['none', 'read'].includes(effect)) ||
        (recovery.freshRead && (effect !== 'read' || deferDispatch)))) {
      throw new TypeError('Invalid local recovery declaration');
    }
    if (lookupOperation !== undefined && (typeof lookupOperation !== 'function' || effect !== 'read' || deferDispatch ||
        !Number.isSafeInteger(taskRevision) || taskRevision < 1)) {
      throw new TypeError('Invalid local operation lookup declaration');
    }
    const projection = Object.freeze({ type, name, description, strict, parameters: copyParameters(parameters) });
    entries.set(name, { definition: projection, effect, available, run, canonicalArguments, phase, limits, checkDispatch, groundedReceipt,
      recovery: recovery && Object.freeze({ ...recovery }), lookupOperation, prerequisiteFailure,
      resultSchema: resultSchema === undefined ? undefined : copyResultSchema(resultSchema),
      deferDispatch, invalidArguments, taskRevision, authorization: authorization && Object.freeze({ ...authorization }) });
  }
  return Object.freeze({
    names: Object.freeze([...entries.keys()]),
    effect: name => entries.get(name)?.effect,
    extend: extra => createLocalToolRegistry([...entries.values(), ...extra]),
    forTurn(context) {
      const offers = [...entries.values()].filter(entry =>
        (!entry.authorization || context.options?.tasks?.actions) && entry.available(context) === true).map(entry => localOffer(entry, context));
      const byName = new Map(offers.map(offer => [offer.definition.name, offer]));
      return {
        definitions: Object.freeze(offers.filter(offer => !offer.resolveAction).map(offer => offer.definition)),
        protectedOffers: Object.freeze(offers.filter(offer => offer.resolveAction)),
        taskResultSchemas: () => Object.fromEntries(offers.filter(offer => offer.resultSchema)
          .map(({ definition: { name }, resultSchema }) => [name, resultSchema])),
        offer: name => byName.get(name),
        async execute(name, args, state) {
          const offer = byName.get(name);
          if (offer) return offer.execute(args, state);
          if (entries.has(name)) return toolFailure(name, 'TOOL_NOT_AVAILABLE', '本轮无法使用该工具。');
          return toolFailure(name, 'UNKNOWN_TOOL', '未知本地工具。');
        },
      };
    },
  });
}
