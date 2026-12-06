export function problem(status, message, details) {
  const error = Object.assign(new Error(message), { status });
  if (details !== undefined) error.details = details;
  return error;
}
