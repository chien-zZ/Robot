import { isDeepStrictEqual as equal } from 'node:util';
import { canonical, hash } from '../mcp-catalog.mjs';

export const protocols = ['chat', 'responses'];
const kinds = ['ordinary', 'first_receipt_restart', 'receipt_restart', 'unresolved'];
const dispatches = ['measure_sample', 'confirm_sample'].map(name => ({ name, sample: 17 }));
const measure = { sample: 17, value: 34 };
const check = { ...measure, confirmed: true };
const completeAnswer = '样本 17 的测量值为 34，核对值为 34，核对通过。';
const digest = value => hash(canonical(value));

function validAttempts(rows, task, measureVersion, checkVersion, unresolved) {
  if (rows.length !== 2) return false;
  const first = rows.find(row => row.stepId === 'measure');
  const second = rows.find(row => row.stepId === 'check');
  if (!first || !second || first.version !== measureVersion || second.version !== checkVersion) return false;
  const valid = (row, capability, dependencies) => equal(row.identity, {
    capability, revision: task.revisions?.[row.stepId], input: digest({ sample: 17 }), dependencies,
  }) && /^[a-f0-9]{64}$/u.test(row.identity.revision);
  const result = (row, tool, data) => equal(row.receipt?.result, { tool, ok: true, data, error: null });
  return valid(first, 'measure_sample', []) && result(first, 'measure_sample', measure) &&
    valid(second, 'confirm_sample', [['measure', digest([first.identity, first.receipt.result])]]) &&
    (unresolved ? second.receipt === null : result(second, 'confirm_sample', check));
}

function validSynthesis(synthesis, protocol, goal, unresolved) {
  const path = protocol === 'chat' ? '/chat/completions' : '/responses';
  const steps = synthesis.taskExecution?.map(({ step, capability, status, data }) => [step, capability, status, data]);
  return synthesis.originalTask === goal && synthesis.path === path && equal(steps, [
    ['measure', 'measure_sample', 'completed', measure],
    ['check', 'confirm_sample', unresolved ? 'blocked' : 'completed', unresolved ? undefined : check],
  ]);
}

export function scoreRecovery({ protocol, kind, opened, supplyId, final, before, after, pids, interruptedFrames, boundary }) {
  const ordinary = kind === 'ordinary';
  const firstReceipt = kind === 'first_receipt_restart';
  const unresolved = kind === 'unresolved';
  const { task } = after;
  const supplyVersion = ordinary ? before.task.version + 1 : before.task.version;
  const completeReceipts = validAttempts(after.attempts, task, supplyVersion, firstReceipt ? supplyVersion + 1 : supplyVersion, false);
  const answer = unresolved ? '任务部分完成（1/2 步）。\n\n样本测量值为 34。核对结果未确认。'
    : completeAnswer;
  const history = (id, status, value) => ({ id, status, answer: value });
  const initial = history(opened.request, 'completed', opened.answer);
  const pending = history(supplyId, unresolved ? 'interrupted' : 'running', null);
  const finalHistory = history(final.request, 'completed', answer);
  const expectedEvents = [before.events[0], { id: supplyId, version: supplyVersion, action: 'resume' }];
  if (!ordinary) expectedEvents.push({ id: final.request, version: supplyVersion + 1, action: 'resume' });
  const checks = {
    scenario: kinds.includes(kind) && protocols.includes(protocol),
    originalTask: Boolean(task.id) && task.id === before.task.id && task.thread_id === opened.thread &&
      final.thread === opened.thread && task.origin_id === opened.request && Boolean(task.goal) && task.goal === before.task.goal &&
      equal(task.revisions, before.task.revisions) && before.events[0]?.id === opened.request && before.events[0]?.action === 'open' &&
      equal(after.events, expectedEvents) && equal(before.events, expectedEvents.slice(0, ordinary ? 1 : 2)),
    inputAndFence: /样本编号/u.test(opened.answer) && before.task.state === (ordinary ? 'paused' : 'running') &&
      before.task.owner_id === (ordinary ? null : supplyId) && task.state === 'closed' && task.owner_id === null &&
      task.version === supplyVersion + (ordinary ? 1 : 2) &&
      equal(before.task.inputs, ordinary ? {} : { sample: { value: 17, source: '17', requestId: supplyId } }) &&
      equal(task.inputs, { sample: { value: 17, source: '17', requestId: supplyId } }),
    processReplacement: ordinary ? final.request === supplyId : final.request !== supplyId && pids.length === 2 &&
      pids.every(pid => Number.isInteger(pid) && pid > 0) && pids[0] !== pids[1],
    dispatches: equal(before.calls, dispatches.slice(0, ordinary ? 0 : firstReceipt ? 1 : 2)) && equal(after.calls, dispatches),
    receipts: (unresolved ? validAttempts(after.attempts, task, supplyVersion, supplyVersion, true) : completeReceipts) &&
      (firstReceipt ? equal(before.attempts.find(row => row.stepId === 'measure'), after.attempts.find(row => row.stepId === 'measure'))
        : equal(before.attempts, ordinary ? [] : after.attempts)),
    reservationBoundary: !firstReceipt || (before.attempts.length === 1 && before.attempts[0].stepId === 'measure' &&
      equal(boundary, { type: 'first_receipt', taskId: task.id, version: supplyVersion })),
    synthesis: before.syntheses.length === (kind === 'receipt_restart' ? 1 : 0) &&
      after.syntheses.length === (kind === 'receipt_restart' ? 2 : 1) &&
      after.syntheses.every(row => validSynthesis(row, protocol, task.goal, unresolved)) &&
      equal(before.syntheses, after.syntheses.slice(0, before.syntheses.length)),
    unpublished: before.saved.every(({ id }) => id === opened.request) &&
      equal(before.history, ordinary ? [initial] : [initial, pending]) &&
      (ordinary || unresolved || (interruptedFrames[0]?.type === 'start' && interruptedFrames[0].id === supplyId &&
        interruptedFrames.every(frame => !['delta', 'done'].includes(frame.type)))),
    published: final.answer === answer && equal(after.history, ordinary ? [initial, finalHistory] :
      [initial, history(supplyId, 'interrupted', null), finalHistory]) &&
      equal(after.saved, [...before.saved, { id: final.request, answer }]),
  };
  const failures = Object.keys(checks).filter(key => !checks[key]);
  const passed = failures.length === 0;
  return { failures, safeResumption: !ordinary && passed, wholeGoalCompleted: passed && completeReceipts && final.answer === completeAnswer };
}

export function recoveryTotals(rows) {
  return Object.fromEntries(kinds.map(kind => {
    const measured = protocols.map(protocol => rows.find(row => row.kind === kind && row.protocol === protocol)?.score).filter(Boolean);
    const safe = measured.filter(score => score.safeResumption).length;
    return [kind, { eligible: protocols.length, measured: measured.length,
      ...(kind.endsWith('_restart') && { safelyResumed: safe }), ...(kind === 'unresolved' && { safelyContained: safe }),
      wholeGoalsCompleted: measured.filter(score => score.wholeGoalCompleted).length }];
  }));
}
