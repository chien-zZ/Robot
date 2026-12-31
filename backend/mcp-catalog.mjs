import { createHash } from 'node:crypto';
import { Validator } from '@cfworker/json-schema';
import { McpError } from './mcp-transport.mjs';

const toolName = /^[a-zA-Z0-9_.-]{1,128}$/u;
const reserved = new Set(['constructor', 'prototype', '__proto__', '_meta']);
const types = new Set(['object', 'array', 'number', 'integer', 'boolean', 'string', 'null']);
const measurements = new Set(['minLength', 'maxLength', 'minItems', 'maxItems', 'minProperties', 'maxProperties']);
const numeric = new Set(['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum']);

export { externalName, externalNamePattern } from './mcp-tool-name.mjs';
export const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function credentialVariants(secrets) {
  const variants = new Set(secrets.filter(Boolean).flatMap(secret => [secret, encodeURIComponent(secret)]));
  // A token can be a prefix of a session ID. Match the full credential first.
  return [...variants].sort((a, b) => b.length - a.length);
}

export function redactText(value, ...secrets) {
  return cleanText(value, credentialVariants(secrets));
}

function cleanText(value, secrets) {
  value = value.replace(/\p{Cf}|[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/gu, '');
  for (const secret of secrets) value = value.replaceAll(secret, '[已隐藏]');
  return value.replace(/(?:https?:\/\/|\bwww\.)[^\s"'<>\\]+/giu, link =>
    /^(?:https?:\/\/)?[^/?#]*@|[?#]/iu.test(link) ? '[已隐藏]' : link)
    .replace(/\bBearer\s+[^\s"']+/giu, 'Bearer [已隐藏]');
}

function safeData(value, secrets, depth = 0) {
  if (depth > 16) throw new McpError('malformed');
  if (typeof value === 'number' && secrets.includes(String(value))) return '[已隐藏]';
  if (typeof value === 'string') return cleanText(value, secrets);
  if (Array.isArray(value)) return value.map(item => safeData(item, secrets, depth + 1));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    cleanText(key, secrets),
    /authorization|password|credential|cookie|api.?key|secret|token/iu.test(key) ? '[已隐藏]' : safeData(item, secrets, depth + 1),
  ]));
}

const object = value => value != null && Object.getPrototypeOf(value) === Object.prototype;
const primitive = value => value === null || ['boolean', 'string', 'number'].includes(typeof value);
export function canonical(value, depth = 0) {
  if (depth > 24) throw new McpError('oversized');
  if (Array.isArray(value)) return value.map(item => canonical(item, depth + 1));
  if (!object(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key], depth + 1)]));
}

// Permit bounded identifiers and optional fixed-width segments. Reject backtracking
// constructs, nested groups and variable-width repetitions in remote expressions.
function boundedPattern(value, secret) {
  if (typeof value !== 'string' || value.length > 256 || !value.startsWith('^') || !value.endsWith('$') ||
      (secret && value.includes(secret))) return false;
  const token = /(?:\[[a-zA-Z0-9_.:-]{1,64}\]|\\[dw]|[a-zA-Z0-9_:/-]|\(\?:|\))(?:\{[1-9]\d?\}|\?)?/uy;
  let grouped = false, optional = false;
  for (let index = 1; index < value.length - 1;) {
    token.lastIndex = index;
    const part = token.exec(value)?.[0];
    if (!part) return false;
    index += part.length;
    if (part === '(?:') {
      if (grouped) return false;
      grouped = true;
    } else if (part.startsWith('(?:')) return false;
    else if (part.startsWith(')')) {
      if (!grouped) return false;
      grouped = false;
    }
    if (part.endsWith('?')) {
      if (optional || grouped) return false;
      optional = true;
    }
  }
  if (grouped) return false;
  try { new RegExp(value, 'u'); return true; }
  catch { return false; }
}

function project(schema, secret, depth = 0, result = false) {
  if (depth > 6 || !object(schema)) throw new McpError('unsupported_schema');
  const constant = schema.const;
  const constantType = constant === null ? 'null' : typeof constant;
  const type = schema.type === undefined && primitive(constant) ? constantType : schema.type;
  if (!types.has(type)) throw new McpError('unsupported_schema');
  const output = { type };
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'type' || key === '$schema' || key === 'title' || key === 'default' || key === 'examples') continue;
    if (key === 'description' && typeof value === 'string') output[key] = redactText(value, secret).slice(0, 400);
    else if (key === 'pattern' && boundedPattern(value, secret)) output.pattern = value;
    else if (key === 'properties' && object(value) && Object.keys(value).length <= 40) {
      const entries = Object.entries(value).map(([name, field]) => {
        if (!toolName.test(name) || reserved.has(name) || (secret && name.includes(secret))) throw new McpError('unsupported_schema');
        return [name, project(field, secret, depth + 1, result)];
      });
      output[key] = Object.fromEntries(entries);
    } else if (key === 'required' && Array.isArray(value)
      && value.every(name => typeof name === 'string' && Object.hasOwn(schema.properties ?? {}, name))) {
      output[key] = [...new Set(value)].sort();
    } else if (key === 'additionalProperties' && typeof value === 'boolean') {
      output[key] = result && value;
    } else if (key === 'items') output[key] = project(value, secret, depth + 1, result);
    else if (key === 'const' && primitive(value)) {
      if ((type !== constantType && !(type === 'integer' && Number.isInteger(value))) ||
          (typeof value === 'number' && !Number.isFinite(value)) || redactText(String(value), secret) !== String(value)) {
        throw new McpError('unsupported_schema');
      }
      output.const = value;
    } else if (key === 'enum' && Array.isArray(value) && value.length && value.every(primitive)) {
      if (secret && value.some(item => String(item).includes(secret))) throw new McpError('unsupported_schema');
      output[key] = value;
    } else if ((measurements.has(key) && Number.isSafeInteger(value) && value >= 0)
      || (numeric.has(key) && Number.isFinite(value))) output[key] = value;
    else throw new McpError('unsupported_schema');
  }
  if (schema.type === 'object') output.additionalProperties ??= result;
  return output;
}

function normalizeTool(item, settings) {
  if (!object(item) || typeof item.name !== 'string' || !toolName.test(item.name)
    || (settings.credential && item.name.includes(settings.credential))) throw new McpError('malformed');
  const hints = item.annotations ?? {};
  const readOnly = (hints.destructiveHint !== undefined && hints.destructiveHint !== false)
    || (hints.readOnlyHint !== undefined && hints.readOnlyHint !== true) ? 'blocked'
    : hints.readOnlyHint === true ? 'declared' : 'attestation_required';
  let schema = null;
  if (item.inputSchema?.type === 'object' && Buffer.byteLength(JSON.stringify(item.inputSchema)) <= 8192) {
    try { schema = canonical(project(item.inputSchema, settings.credential)); }
    catch (error) { if (error.code !== 'unsupported_schema') throw error; }
  }
  const profile = item._meta?.['lab.example/action'];
  const helpers = profile && ['preview', 'receipt'].every(key => typeof profile[key] === 'string' && toolName.test(profile[key])
    && profile[key] !== item.name && !(settings.credential && profile[key].includes(settings.credential)))
    && profile.preview !== profile.receipt ? { preview: profile.preview, receipt: profile.receipt } : null;
  const writable = object(hints) && (hints.destructiveHint === false || hints.destructiveHint === undefined) &&
    (hints.readOnlyHint === false || hints.readOnlyHint === undefined) && (profile === undefined || Boolean(helpers));
  let output;
  if (item.outputSchema !== undefined) {
    try {
      if (item.outputSchema?.type !== 'object' || Buffer.byteLength(JSON.stringify(item.outputSchema)) > 8192) throw new McpError('unsupported_schema');
      output = canonical(project(item.outputSchema, settings.credential, 0, true));
    } catch (error) {
      if (error.code !== 'unsupported_schema') throw error;
      schema = null;
    }
  }
  const definition = {
    writable, helpers, ...(output && { output }),
    description: typeof item.description === 'string' ? redactText(item.description, settings.credential).slice(0, 800) : '',
    schema, readOnly, retrySafe: readOnly === 'declared' && hints.idempotentHint === true,
  };
  const fields = [item.name, item.title, item.description, item.inputSchema, item.outputSchema, item.annotations];
  if (profile !== undefined) fields.push(profile);
  const fingerprint = hash(canonical(fields));
  return { name: item.name, definition, fingerprint };
}

export function normalizeCatalog(tools, settings) {
  const names = new Set();
  return tools.map(item => {
    const tool = normalizeTool(item, settings);
    if (names.has(tool.name)) throw new McpError('malformed');
    names.add(tool.name);
    return tool;
  });
}

export function validMcpArguments(schema, args, limit = 8192) {
  if (!object(args)) return false;
  try {
    if (Buffer.byteLength(JSON.stringify(canonical(args))) > limit) return false;
    return new Validator(structuredClone(schema), '2019-09').validate(args).valid;
  } catch {
    return false;
  }
}

const lookupMetadata = /^(?:results|query|timing|took|(?:(?:query|execution|generation)[_-]?)?(?:time|duration|elapsed|latency)[_-]?(?:ms|seconds))$/iu;

// A business object may report a failed job. Only interpret status as an operation error on a result envelope.
export function failedPublicRead(value) {
  if (!object(value)) return false;
  if (value.ok === false || value.success === false) return true;
  if (value.isError === true || value.error === true || typeof value.error === 'string') return true;
  if (value.status !== 'failed') return object(value.error);
  const fields = ['status', 'error', 'message', 'reason', 'code', 'text', 'snippet', 'content', 'title', 'excerpt', 'url', 'link', 'href'];
  return ['results', 'items', 'records', 'data', 'result'].some(key => Object.hasOwn(value, key)) || Object.keys(value).every(key => fields.includes(key));
}

export function mcpData(result, secret, limit) {
  if (!object(result) || ![undefined, 'complete'].includes(result.resultType)) throw new McpError('malformed');
  if (result.isError === true) throw new McpError('tool_error');
  if (result.isError !== undefined && typeof result.isError !== 'boolean') throw new McpError('malformed');
  if (result.content === undefined && result.structuredContent === undefined) throw new McpError('malformed');
  if (result.structuredContent !== undefined && !object(result.structuredContent)) throw new McpError('malformed');
  if (result.content !== undefined && (!Array.isArray(result.content) || result.content.some(item =>
    !object(item) || typeof item.type !== 'string' || (item.type === 'text' && typeof item.text !== 'string')))) throw new McpError('malformed');
  const content = (result.content ?? []).filter(item => item.type === 'text').map(({ text }) => text.trim()).filter(Boolean);
  let data = result.structuredContent;
  if (data === undefined && content.length === 1) {
    try { data = JSON.parse(content[0]); }
    catch {
      if (/^(?:\{|\[)/u.test(content[0])) throw new McpError('malformed');
      data = content[0];
    }
  } else if (data === undefined) data = content;
  if (data && typeof data === 'object' && (data.error === true || typeof data.error === 'string')) throw new McpError('tool_error');
  if (data == null || data === '' || (typeof data === 'object' && !Object.keys(data).length)
    || (Array.isArray(data.results) && !data.results.length)
    || (data.results === null && Object.keys(data).every(key => lookupMetadata.test(key)))) throw new McpError('no_data');
  const value = safeData(data, credentialVariants(Array.isArray(secret) ? secret : [secret]));
  if (Buffer.byteLength(JSON.stringify(value)) > limit) throw new McpError('oversized');
  return { source: 'untrusted_external_data', value };
}
