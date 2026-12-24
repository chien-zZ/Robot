import { isDeepStrictEqual as equal } from 'node:util';
import { calculation } from './e5-scenarios-v1.mjs';

export function legalGraph(graph, expected) {
  if (graph?.goal !== expected.question || graph.missing?.length !== 0 || graph.steps?.length !== 3) return false;
  const [a, b, sum] = expected.capabilities.map(name => graph.steps.find(item => item.capability === name));
  if (!a || !b || !sum || new Set([a.id, b.id, sum.id]).size !== 3) return false;
  const depends = (item, ids) => Array.isArray(item.dependsOn) && equal([...item.dependsOn].sort(), [...ids].sort());
  return depends(sum, [a.id, b.id]) && (
    depends(a, []) && (depends(b, []) || depends(b, [a.id])) || depends(b, []) && depends(a, [b.id]));
}

export function countCalls(calls) {
  const counts = Object.create(null);
  for (const { purpose } of calls) counts[purpose] = (counts[purpose] ?? 0) + 1;
  return { ...counts };
}

function executionChecks(expected, observed) {
  const { effects, stages, receipts } = observed;
  const { capabilities: [remote, local, join], values: [a, b], fail, serial } = expected;
  const [left, right, sum] = [remote, local, join].map(name => effects.dispatches.find(item => item.capability === name));
  const ids = [remote, local, join].map(name => observed.proposal?.steps.find(item => item.capability === name)?.id);
  const status = ['completed', fail ? 'failed' : 'completed', fail ? 'blocked' : 'completed'];
  const data = [{ count: a }, fail ? undefined : { count: b }, fail ? undefined : { total: a + b }];
  return {
    intentBeforeDispatch: stages.includes('intent_approved') && effects.dispatches.every(item => item.startMs >= observed.intentMs),
    executionCloseout: stages.includes(fail ? 'incomplete' : 'settled') && observed.task?.state === 'closed',
    stepTrace: equal(effects.traceSteps.map(([, outcome]) => outcome).sort(), [...status].sort()),
    typedReceipts: receipts?.length === 3 && [remote, local, join].every((name, i) => {
      const receipt = receipts.find(item => item.capability === name);
      return receipt?.status === status[i] && equal(receipt.data, data[i]);
    }),
    actualReadEffects: left?.result?.data?.count === a && right?.result?.ok === !fail &&
      (fail || right.result.data.count === b) && equal(effects.mcp.map(row => [row.tool, row.dispatched, row.outcome]), [[remote, true, 'ok']]),
    actualDependentEffect: fail ? !sum : Boolean(left && right && sum && equal(sum.args, { a, b }) &&
      sum.startMs >= Math.max(left.endMs, right.endMs) && sum.result?.data?.total === a + b),
    dispatchAndAttemptCount: effects.dispatches.length === (fail ? 2 : 3) &&
      equal(effects.attempts.map(row => row.stepId).sort(), ids.slice(0, fail ? 2 : 3).sort()) &&
      effects.attempts.every(row => row.receipt?.result?.ok === (row.stepId !== ids[1] || !fail)),
    concurrency: Boolean(left && right && (serial ? left.endMs <= right.startMs :
      Math.max(left.startMs, right.startMs) < Math.min(left.endMs, right.endMs))),
  };
}

export function score(expected, observed) {
  const { kind, budget } = expected;
  const calls = countCalls(observed.calls);
  const unnecessary = Object.fromEntries(Object.entries(calls).filter(([name, count]) => count > (budget[name] ?? 0))
    .map(([name, count]) => [name, count - (budget[name] ?? 0)]));
  const { effects, stages, terminal } = observed;
  const planEvaluation = kind === 'plan';
  const execution = kind === 'execute';
  const stage = {
    accountedProviderCalls: equal(observed.calls.map(call => call.purpose), observed.tracePurposes),
    providerBudget: equal(calls, budget),
    route: planEvaluation || execution
      ? legalGraph(planEvaluation ? terminal?.taskPlan : observed.proposal, expected) : !observed.proposal && !stages.length,
    reviewed: observed.audit === 'ALLOW',
    ...(planEvaluation && { planOnly: stages.includes('validated') }),
    ...(kind === 'single' && { calculated: observed.calculation?.ok === true &&
      Object.entries(calculation).every(([key, value]) => observed.calculation.data?.[key] === value) }),
    ...(execution ? executionChecks(expected, observed) : {
      dispatch: equal(effects.traceTools, kind === 'single' ? [['calculate', 'ok']] : []) &&
        !effects.dispatches.length && !effects.mcp.length && !effects.attempts.length && observed.task === null,
    }),
  };
  const endToEnd = {
    authenticated: observed.anonymousStatus === 401 && observed.httpStatus === 200,
    durable: terminal?.type === 'done' && observed.request?.status === 'completed' &&
      equal([observed.request.answer, observed.historyAnswer, ...effects.savedAnswers], Array(3).fill(terminal.answer)),
    delivery: planEvaluation ? terminal?.answer?.startsWith('任务建议（尚未执行）') === true :
      terminal?.answer === expected.answer && !terminal?.taskPlan,
    noEarlyPlan: !observed.earlyPlan,
  };
  const failures = checks => Object.keys(checks).filter(key => !checks[key]);
  return { calls, unnecessary, failures: { stage: failures(stage), endToEnd: failures(endToEnd) },
    passed: Object.values(stage).every(Boolean) && Object.values(endToEnd).every(Boolean) };
}
