import { isDeepStrictEqual as equal } from 'node:util';
import { countCalls } from './e5-score-v1.mjs';
import { literalIn, toolEvidenceData } from '../tool-result.mjs';
import { expression, expectedEffects } from './generalization-v1.mjs';

const ordered = items => [...items].sort();

function taskChecks(expected, observed, effects) {
  const { dispatches, attempts } = observed.effects;
  const steps = observed.proposal?.steps ?? [];
  const matched = effects.map(effect => steps.find(step => step.capability === effect.capability));
  const byId = new Map(steps.map(step => [step.id, dispatches.find(item => item.capability === step.capability)]));
  const sum = matched.find(step => step?.capability === expected.names.sum);
  const upstream = matched.filter(step => step && step !== sum);
  const complete = matched.every(Boolean) && steps.length === matched.length && byId.size === steps.length;
  return {
    graph: observed.proposal?.goal === expected.question && observed.proposal?.mode === 'execute' && complete &&
      (!sum || equal(ordered(sum.dependsOn), ordered(upstream.map(step => step.id))) && ['a', 'b'].every((key, i) => {
        const source = upstream.length === 1 ? upstream[0] : upstream[i];
        return equal(sum.arguments[key], { source: 'result', ref: source.id, path: [upstream.length === 1 ? key : 'count'] });
      })),
    partialOrder: complete && steps.every(({ id, dependsOn }) => {
      const start = byId.get(id)?.startMs;
      return start >= observed.intentApprovedMs && dependsOn.every(dep => byId.get(dep)?.endMs <= start);
    }),
    receipts: observed.receipts?.length === effects.length && attempts.length === effects.length &&
      effects.every(({ capability, data }, i) => {
        const id = matched[i]?.id;
        const summary = observed.receipts.find(item => item.step === id);
        const result = attempts.find(item => item.stepId === id)?.receipt?.result;
        return summary?.status === 'completed' && summary.capability === capability && equal(summary.data, data) &&
          result?.ok === true && result.tool === capability && equal(toolEvidenceData(result), data);
      }),
    closed: observed.task?.state === 'closed' && observed.stages.indexOf('intent_approved') >= 0 &&
      observed.stages.indexOf('executing') > observed.stages.indexOf('intent_approved') &&
      observed.stages.indexOf('settled') > observed.stages.indexOf('executing') && equal(observed.stepOutcomes, effects.map(() => 'completed')),
  };
}

function delivered({ id, variant, values: [a, b], expectedResult }, answer) {
  if (variant === 'unoffered') return answer === null;
  if (typeof answer !== 'string') return false;
  if (id === 'G01') return /欢迎/u.test(answer);
  if (id === 'G05') return /缺少.*乙号传感器.*无法合计/u.test(answer) && !/\p{N}/u.test(answer);
  if (id === 'G08') return answer.includes(`${expectedResult}更大`) && !/合计|总计|总和/u.test(answer) && !literalIn(answer, String(a + b));
  return literalIn(answer, String(expectedResult)) && (id === 'G02' || /合计/u.test(answer));
}

export function score(expected, observed) {
  const effects = expectedEffects(expected);
  const { terminal, request, history, calls, stages, effects: actual } = observed;
  const rejected = expected.variant === 'unoffered';
  const answer = rejected ? null : terminal?.answer;
  const budget = effects.length ? { answer: 1, task_intent: 1, tool_summary: 1, audit: 1 } :
    rejected ? { answer: 1 } : { answer: expected.id === 'G02' ? 2 : 1, audit: 1 };
  const modelCalls = countCalls(calls);
  const checks = {
    authority: equal(observed.authority, [401, 404]) && observed.httpStatus === 200,
    budget: !observed.providerErrors?.length && equal(modelCalls, budget) && equal(modelCalls, countCalls(observed.traceCalls)),
    durable: terminal?.type === (rejected ? 'error' : 'done') && request?.status === (rejected ? 'failed' : 'completed') &&
      equal([request.answer, observed.replayAnswer, ...history], [answer, answer, answer]) &&
      equal(actual.savedAnswers, rejected ? [] : [answer]) && observed.replayStatus === request.status,
    publication: !observed.earlyBody && !terminal?.taskPlan && !terminal?.action &&
      (rejected ? terminal?.answer == null : observed.audit === 'ALLOW'),
    goal: delivered(expected, answer),
    dispatches: actual.dispatches.length === effects.length && effects.every(({ capability, args, data }) =>
      actual.dispatches.some(item => item.capability === capability && equal(item.args, args) && equal(item.data, data))),
    provider: equal(actual.mcp.map(item => [item.tool, item.dispatched, item.outcome]), expected.variant === 'provider' ?
      [[expected.names.left, true, 'ok']] : []),
    toolOutcomes: equal(ordered(actual.traceTools.map(row => JSON.stringify(row))), ordered(
      (expected.id === 'G02' ? [['calculate', 'ok']] : effects.map(item => [item.capability, 'ok'])).map(row => JSON.stringify(row)))),
    noWrite: observed.reminders === 0 && !request?.actionAvailable,
    ...(effects.length ? taskChecks(expected, observed, effects) : {
      routing: !observed.task && !actual.attempts.length && equal(stages, rejected ? ['rejected'] : []),
      ...(expected.id === 'G02' && { calculation: observed.calculation?.ok === true &&
        observed.calculation.data?.expression === expression && observed.calculation.data?.result === expected.expectedResult }),
      ...(expected.id === 'G05' && { missingCapability: !calls[0]?.tools.includes(expected.names.right) &&
        !calls[0]?.tools.includes(expected.names.batch) }),
    }),
  };
  const failures = Object.keys(checks).filter(key => !checks[key]);
  return { passed: failures.length === 0, failures, modelCalls };
}
