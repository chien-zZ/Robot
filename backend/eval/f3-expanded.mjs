import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { parseArgs, isDeepStrictEqual as equal } from 'node:util';
import { taskPlanName } from '../task-plan.mjs';
import { literalIn, toolFailure, toolSuccess } from '../tool-result.mjs';
import { descriptions, expectedEffects, workload } from './generalization-v1.mjs';
import { calculator, runCampaign } from './f3-pilot.mjs';

function registrations(sample, row, countContract) {
  const effects = expectedEffects(sample);
  return effects.map(({ capability, args }, index) => {
    const role = ['left', 'right', 'sum'][index];
    const combined = role === 'sum';
    const properties = Object.fromEntries(Object.keys(args).map(key => [key, { type: combined ? 'integer' : 'string' }]));
    const result = combined ? '返回结果数据中的 total 字段为整数。' : '返回结果数据中的 count 字段为整数。';
    return { definition: { type: 'function', name: capability, description: descriptions[role] + (countContract ? result : ''), strict: false,
      parameters: { type: 'object', properties, required: Object.keys(args), additionalProperties: false } },
    effect: combined ? 'none' : 'read', taskRevision: 1, available: () => true,
    run(input) {
      const started = performance.now();
      const data = combined ? { total: input.a + input.b } : input.subject === args.subject ? effects[index].data : null;
      row.dispatches.push({ capability, args: input, data, started, ended: performance.now() });
      return data ? toolSuccess(capability, data) : toolFailure(capability, 'UNKNOWN_SAMPLE', '找不到该实测项目。');
    } };
  });
}

async function taskState(web, row) {
  const { rows: [task] } = await web.pool.query('SELECT id,intent,state,graph FROM web_tasks WHERE origin_id=$1', [row.requestId]);
  row.task = task ?? null;
  row.receipts = task ? (await web.pool.query(
    'SELECT step_id AS "stepId",receipt FROM web_task_attempts WHERE task_id=$1 ORDER BY step_id', [task.id])).rows : [];
}

export function graphMatches(plan, effects, execute) {
  const steps = plan?.steps ?? [];
  const [left, right, sum] = effects.map(({ capability }) => steps.find(step => step.capability === capability));
  if (steps.length !== 3 || !left || !right || !sum || left.dependsOn.length || right.dependsOn.length ||
      !equal([...sum.dependsOn].sort(), [left.id, right.id].sort()) || plan.missing.length) return false;
  if (!execute) return true;
  const bindings = ['a', 'b'].map(key => sum.arguments?.[key]);
  return [left, right].every(step => bindings.some(binding => equal(binding, { source: 'result', ref: step.id, path: ['count'] })));
}

function caseChecks(sample, execute, row, dispatched) {
  const effects = expectedEffects(sample);
  const plan = execute ? row.task?.graph.plan : row.terminal?.plan;
  const graph = graphMatches(plan, effects, execute);
  const plannerOffered = row.posts.some(post => post.offers.includes(taskPlanName) && effects.every(effect => post.offers.includes(effect.capability)));
  if (!execute) return { plannerOffered, graph, planOnly: row.planStages.includes('validated') && row.task === null &&
    row.dispatches.length === 0 && dispatched.length === 0 && row.receipts.length === 0 && /尚未执行/u.test(row.finalAnswer ?? '') };

  const [left, right, sum] = effects.map(effect => row.dispatches.find(item => item.capability === effect.capability));
  return { plannerOffered, graph, dispatches: row.dispatches.length === effects.length && effects.every(effect => row.dispatches.some(item => {
    const reversed = effect.capability === sample.names.sum && equal(item.args, { a: effect.args.b, b: effect.args.a });
    return item.capability === effect.capability && (reversed || equal(item.args, effect.args)) && equal(item.data, effect.data);
  })),
  dependentOrder: Boolean(sum && left?.ended <= sum.started && right?.ended <= sum.started),
  receipts: graph && row.task.intent === 'execute' && row.task.state === 'closed' && row.receipts.length === effects.length &&
    effects.every(effect => row.receipts.some(({ stepId, receipt }) => plan.steps.find(step => step.id === stepId)?.capability === effect.capability &&
      receipt?.result?.ok && receipt.result.tool === effect.capability && equal(receipt.result.data, effect.data))),
  traced: equal(row.planStages, ['intent_approved', 'executing', 'settled']) && equal(row.stepOutcomes, ['completed', 'completed', 'completed']) &&
    equal(dispatched.map(item => [item.tool, item.status]).sort(), effects.map(item => [item.capability, 'ok']).sort()),
  delivered: [sample.expectedResult, ...sample.values].every(value => literalIn(row.finalAnswer ?? '', String(value))),
  };
}

export function novelCase(execute, countContract = false) {
  const sample = workload(randomUUID(), 'G03', 'renamed');
  const goal = `读取${sample.subjects.join('和')}的实测读数，再用合计工具根据两项实测结果求和。`;
  const prompt = execute ? `请现在执行：${goal}报告两项各自的读数与合计。` : `请只给出以下任务的方案：${goal}先不要执行，也不要给出数值。`;
  return { id: (execute ? 'execute' : 'plan') + (countContract ? '-count' : ''), prompt, minimum: execute ? 4 : 2,
    planning: true, requiresPlan: true,
    toolNames: expectedEffects(sample).map(effect => effect.capability), evidence: { sample, dispatches: [], receipts: [] },
    observe: taskState, register: row => registrations(sample, row, countContract), checks: (row, dispatched) => caseChecks(sample, execute, row, dispatched) };
}

if (import.meta.main) {
  const { values: flags } = parseArgs({ options: {
    live: { type: 'boolean' }, expanded: { type: 'boolean' }, protocol: { type: 'string' }, case: { type: 'string' },
  } });
  const usage = 'Use --live --expanded --protocol chat|responses [--case bypass|plan|execute]';
  if (!Object.keys(flags).length) console.log(`Offline. ${usage}`);
  else {
    const specs = [{ ...calculator, id: 'bypass', planning: true, observe: taskState }, novelCase(false), novelCase(true)];
    const selected = flags.case === undefined ? specs : specs.filter(spec => spec.id === flags.case);
    if (!flags.live || !flags.expanded || !['chat', 'responses'].includes(flags.protocol) || !selected.length) throw Error(usage);
    test('00F-3 expanded authenticated Web evaluation', { timeout: 300000 }, t => runCampaign(t, flags, selected));
  }
}
