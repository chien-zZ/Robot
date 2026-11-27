export function toolSuccess(tool, data) {
  return { tool, ok: true, data, error: null };
}

export function toolFailure(tool, code, message) {
  return { tool, ok: false, data: null, error: { code, message } };
}

export class ToolError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
