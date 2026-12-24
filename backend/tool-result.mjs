export function toolSuccess(tool, data) {
  return { tool, ok: true, data, error: null };
}

export function toolFailure(tool, code, message) {
  return { tool, ok: false, data: null, error: { code, message } };
}

export function toolEvidenceData(result) {
  return result?.data?.source === 'untrusted_external_data' ? result.data.value : result?.data;
}

export function hasToolEvidence(result) {
  const data = toolEvidenceData(result);
  return result?.ok === true && data != null && data !== '' && (typeof data !== 'object' || Object.keys(data).length > 0);
}

export function* toolScalars(data, { includeBooleanAndNull = false } = {}) {
  const pending = [data];
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === 'string' || typeof value === 'number' || includeBooleanAndNull && (typeof value === 'boolean' || value === null)) {
      yield String(value);
    }
    else if (value && typeof value === 'object') {
      for (const child of Object.values(value)) pending.push(child);
    }
  }
}

export function literalIn(text, value, flags = 'u') {
  const number = /^-?\d+(?:\.\d+)?$/u.test(value);
  const left = number ? '(?<![\\w+−-])(?<!\\d\\.)' : /^\w/u.test(value) ? '(?<!\\w)' : '';
  const right = number ? '(?!\\w|\\.\\d)' : /\w$/u.test(value) ? '(?!\\w)' : '';
  return new RegExp(left + RegExp.escape(value) + right, flags).exec(text)?.[0];
}

export function toolScalarIn(text, value) {
  return typeof value === 'string' && value.length <= 240 &&
    /\p{Script=Han}|\p{N}|\p{L}.*\p{L}/u.test(value) && Boolean(literalIn(text, value));
}

export function readSubjects(args, question) {
  const subjects = new Set();
  for (const value of toolScalars(args)) {
    if (value.length < 2 || value.length > 120) continue;
    const span = literalIn(question, value, 'iu');
    if (span) subjects.add(span);
    if (subjects.size === 4) break;
  }
  return subjects.size ? [...subjects] : undefined;
}

const invalidArguments = new Set(['INVALID_ARGUMENTS', 'INVALID_TIME_ZONE', 'MCP_INVALID_ARGUMENTS', 'URL_NOT_PROVIDED',
  'INVALID_EXPRESSION', 'INVALID_DATE', 'DIVISION_BY_ZERO', 'DATE_OUT_OF_RANGE', 'INVALID_REMINDER_TIME',
  'REMINDER_TIME_IN_PAST', 'INVALID_REMINDER_TEXT']);
const emptyResults = new Set(['MCP_NO_DATA', 'NO_DATA', 'EMPTY_PAGE', 'REMINDER_NOT_FOUND']);

export const isInvalidToolArgument = code => invalidArguments.has(code);
export const isEmptyToolResult = code => emptyResults.has(code);

export function toolFailureReason(failure) {
  const code = failure?.error?.code ?? failure?.code;
  // Transport errors use lowercase codes before the MCP result envelope is constructed.
  const normalized = typeof code === 'string' && /^[a-z_]+$/u.test(code) ? 'MCP_' + code.toUpperCase() : code;
  if (failure?.name === 'TimeoutError' || normalized === 'TIMEOUT' || normalized === 'MCP_TIMEOUT') return 'timeout';
  if (isEmptyToolResult(normalized)) return 'no_data';
  if (isInvalidToolArgument(normalized) || normalized === 'INVALID_URL' || normalized === 'REMINDER_CODE_REQUIRED') return 'invalid_arguments';
  return 'unavailable';
}

export class ToolError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
