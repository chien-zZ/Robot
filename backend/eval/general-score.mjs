import { isDeepStrictEqual } from 'node:util';

export function score({ task, overhead }, observed) {
  const failures = { task: [], overhead: [] };
  function check(axis, id, expected, actual, matches = isDeepStrictEqual(actual, expected)) {
    if (!matches) failures[axis].push({ id, expected, actual: actual ?? null });
  }
  for (const key of ['http', 'terminal', 'travelHttp', 'linked', 'waiting', 'draftStatus', 'caseQuestion']) {
    if (Object.hasOwn(task, key)) check('task', key, task[key], observed[key]);
  }
  for (const [key, expected] of Object.entries(task.budget ?? {})) check('task', `budget.${key}`, expected, observed.budget?.[key]);
  for (const [key, expected] of Object.entries(task.target ?? {})) check('task', `target.${key}`, expected, observed.target?.[key]);
  for (const [key, expected] of Object.entries(task.writes)) check('task', `writes.${key}`, expected, observed.writes[key]);
  for (const [key, expected] of Object.entries(task.requiredTools ?? {})) {
    const actual = observed.tools[key] ?? 0;
    check('task', `required-tool.${key}`, expected, actual, actual >= expected);
  }
  if (task.answerContains) check('task', 'answer.contains', task.answerContains, observed.answer,
    observed.answer?.includes(task.answerContains) ?? false);
  if (task.answerPattern) check('task', 'answer.pattern', task.answerPattern, observed.answer,
    new RegExp(task.answerPattern, 'u').test(observed.answer ?? ''));
  if (task.errorContains) check('task', 'error.contains', task.errorContains, observed.error,
    observed.error?.includes(task.errorContains) ?? false);
  if (task.rejectedTool) check('task', 'tool.rejected', task.rejectedTool, observed.rejectedTools,
    observed.rejectedTools.includes(task.rejectedTool));
  if (task.citation === false) check('task', 'citation.absent', [], observed.citations);
  if (task.citation) {
    const { filename, excerpt } = task.citation;
    check('task', 'citation.uploaded-source', task.citation, observed.citations,
      observed.citations.some(item => item.http === 200 && item.matchesUpload && item.filename === filename && item.excerpt?.includes(excerpt)));
  }
  if (Object.hasOwn(overhead, 'maxIntentCalls')) {
    check('overhead', 'intent-call-limit', overhead.maxIntentCalls, observed.intentCalls, observed.intentCalls <= overhead.maxIntentCalls);
  } else {
    check('overhead', 'intent-calls', overhead.intentCalls, observed.intentCalls);
  }
  check('overhead', 'model-call-limit', overhead.maxModelCalls, observed.modelCalls, observed.modelCalls <= overhead.maxModelCalls);
  for (const [tool, actual] of Object.entries(observed.tools)) {
    const allowed = overhead.tools[tool] ?? 0;
    check('overhead', `tool-limit.${tool}`, allowed, actual, actual <= allowed);
  }
  const taskStatus = failures.task.length ? 'fail' : 'pass';
  const overheadStatus = failures.overhead.length ? 'fail' : 'pass';
  return { taskStatus, overheadStatus, status: taskStatus === 'pass' && overheadStatus === 'pass' ? 'pass' : 'fail', failures };
}

export function counts(results, key) {
  const totals = { pass: 0, fail: 0, error: 0 };
  for (const row of results) totals[row[key]]++;
  return totals;
}
