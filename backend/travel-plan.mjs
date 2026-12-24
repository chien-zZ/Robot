import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { record } from './agent-trace.mjs';
import { ModelBudgetExceeded } from './model-budget.mjs';
import { ToolError } from './tool-result.mjs';

export { travelDraftMode } from './travel-demo.mjs';

// v0.1 has one legal dependency graph. The proposal may list its steps in any order.
const graph = [
  {
    step_id: 'classify', tool: 'classify_receipt', dependencies: [],
    input_refs: ['question'], success_criteria: 'single_receipt',
  },
  {
    step_id: 'evidence', tool: 'resolve_policy', dependencies: ['classify'],
    input_refs: ['question', 'classify'], success_criteria: 'grounded_checklist',
  },
  {
    step_id: 'draft', tool: 'create_draft', dependencies: ['evidence'],
    input_refs: ['evidence'], success_criteria: 'grounded_draft',
  },
];
export const travelTools = Object.freeze(graph.map(step => step.tool));

export function travelPlan(task_id, plan_version) {
  return { task_id, plan_version, steps: structuredClone(graph) };
}

function requirePlan(condition, code) {
  if (!condition) throw new ToolError(code, '差旅计划校验未通过。');
}

export function validateTravelPlan(plan, { task_id, plan_version, remainingSteps }) {
  requirePlan(typeof task_id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(task_id)
    && task_id === plan?.task_id, 'INVALID_TASK');
  requirePlan(Number.isSafeInteger(plan_version) && plan_version > 0 && plan_version === plan.plan_version, 'STALE_PLAN');
  requirePlan(Number.isSafeInteger(remainingSteps) && remainingSteps >= graph.length, 'STEP_BUDGET_EXCEEDED');
  requirePlan(Array.isArray(plan.steps) && plan.steps.length === graph.length, 'INVALID_STEPS');
  const steps = new Map(plan.steps.map(step => [step?.step_id, step]));
  requirePlan(steps.size === graph.length, 'DUPLICATE_STEP');
  // Exact edges exclude cycles, missing prerequisites and references to unrelated outputs.
  const ordered = graph.map(step => steps.get(step.step_id));
  const expected = travelPlan(task_id, plan_version);
  requirePlan(isDeepStrictEqual({ ...plan, steps: ordered }, expected), 'INVALID_PLAN');
  return expected;
}

const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const hex = /^[0-9a-f]{32}$/;

function grounded(data, receipt) {
  const { checklist, citations } = data;
  if (data.status !== 'grounded' || data.receipt !== receipt || !Array.isArray(checklist) || !checklist.length
    || !Array.from(checklist).every(line => nonempty(line) && /\[[1-9]\d*\]/u.test(line))
    || !Array.isArray(citations) || !citations.length) return false;
  const valid = Array.from(citations).every(source => nonempty(source?.document_id) && hex.test(source.document_id)
    && Number.isSafeInteger(source.ordinal) && source.ordinal > 0 && nonempty(source.text));
  if (!valid || new Set(citations.map(source => `${source.document_id}:${source.ordinal}`)).size !== citations.length) return false;
  const markers = checklist.join('\n').matchAll(/\[(\d+)\]/gu);
  const cited = new Set(Array.from(markers, match => Number(match[1])));
  return cited.size === citations.length && citations.every((_, index) => cited.has(index + 1));
}

function groundedDraft(data, evidence) {
  const { draft_number, digest } = data;
  return nonempty(draft_number) && /^TRD-[0-9a-f]{32}$/.test(draft_number)
    && nonempty(digest) && /^[0-9a-f]{64}$/.test(digest)
    && isDeepStrictEqual(data, {
      draft_number, digest, status: 'draft', ticket_number: null,
      checklist: evidence.checklist, citations: evidence.citations,
    });
}

function outcome(step, result, outputs) {
  const write = step.tool === 'create_draft';
  const uncertain = write ? 'waiting_reconciliation' : 'failed';
  if (result?.tool !== step.tool) return uncertain;
  if (result.ok === false && result.data === null && result.error?.code === 'WRITE_NOT_APPLIED') return 'failed';
  if (result.ok !== true || result.error !== null || !result.data) return uncertain;
  const data = result.data;
  if (['clarification_required', 'insufficient_evidence'].includes(data.status)) {
    return isDeepStrictEqual(data, { status: data.status }) ? data.status : uncertain;
  }
  switch (step.success_criteria) {
    case 'single_receipt':
      return data.status === 'classified' && nonempty(data.receipt) ? 'succeeded' : 'failed';
    case 'grounded_checklist':
      return grounded(data, outputs.classify.receipt) ? 'succeeded' : 'failed';
    case 'grounded_draft':
      return groundedDraft(data, outputs.evidence) ? 'waiting_confirmation' : uncertain;
    default:
      return 'failed';
  }
}

function attempt(task_id, plan_version, step) {
  // task_id is a trusted, globally scoped task identity, never a bare client request ID.
  const { step_id, tool } = step;
  const operation_key = createHash('sha256').update(JSON.stringify(['travel', task_id, step_id])).digest('hex').slice(0, 32);
  return { task_id, plan_version, step_id, tool, operation_key, attempt_id: randomUUID() };
}

// Only the receipt categories returned by the travel classifier are safe trace references.
const receiptReferences = new Map([
  ['车船票遗失', 'fare_ticket'],
  ['登机牌遗失', 'boarding_pass'],
  ['住宿发票遗失', 'hotel_invoice'],
]);

export function selectedTravelReceipt(code) {
  return [...receiptReferences].find(([, key]) => key === code)?.[0];
}

function stepTrace(status, step, result, meta, usage) {
  const wait_reason = { clarification_required: 'input', waiting_reconciliation: 'reconciliation' }[status];
  const state = wait_reason ? 'waiting' : { waiting_confirmation: 'succeeded', insufficient_evidence: 'failed' }[status] ?? status;
  const data = result?.data;
  const receipt_ref = status === 'succeeded' && step.tool === 'classify_receipt' ? receiptReferences.get(data.receipt) : undefined;
  record('plan.step', state, {
    ...meta, ...usage, decision: status,
    ...(receipt_ref && { receipt_ref }),
    ...(wait_reason && { wait_reason }),
    ...(status === 'succeeded' && step.tool === 'resolve_policy' && {
      evidence_refs: data.citations.slice(0, 10).map(({ document_id, ordinal }) => ({ document_id, ordinal })),
    }),
    ...(status === 'waiting_confirmation' && { draft_ref: data.draft_number }),
  });
}

// One executor per task. The caller owns authorization and supplies only bound capabilities.
export function createTravelExecutor({ task_id, question, currentVersion, tools, maxSteps, signal, classifiedReceipt }) {
  let remainingSteps = maxSteps;
  let running = false;
  let pendingWrite;

  async function execute(plan) {
    requirePlan(!running, 'TASK_RUNNING');
    const plan_version = currentVersion();
    const { steps } = validateTravelPlan(plan, { task_id, plan_version, remainingSteps: pendingWrite ? maxSteps : remainingSteps });
    if (pendingWrite) {
      requirePlan(pendingWrite.status !== 'waiting_confirmation', 'AWAITING_CONFIRMATION');
      return { ...pendingWrite };
    }
    requirePlan(nonempty(question), 'INVALID_QUESTION');
    const actions = steps.map(({ tool }) => tools?.[tool]);
    requirePlan(actions.every(action => typeof action === 'function'), 'UNAVAILABLE_TOOL');
    running = true;
    try {
      const outputs = { question };
      if (classifiedReceipt !== undefined) {
        const receipt = selectedTravelReceipt(classifiedReceipt);
        requirePlan(receipt, 'INVALID_RECEIPT');
        outputs.classify = { status: 'classified', receipt };
      }
      for (const [index, step] of steps.entries()) {
        signal?.throwIfAborted();
        requirePlan(currentVersion() === plan_version, 'STALE_PLAN');
        if (step.step_id === 'classify' && outputs.classify) continue;
        requirePlan(step.dependencies.every(id => Object.hasOwn(outputs, id)), 'UNSATISFIED_DEPENDENCY');
        const inputs = Object.fromEntries(step.input_refs.map(ref => [ref, structuredClone(outputs[ref])]));
        const meta = attempt(task_id, plan_version, step);
        remainingSteps--;
        const usage = { steps_used: maxSteps - remainingSteps, remaining_steps: remainingSteps };
        record('plan.step', 'running', {
          ...meta, ...usage, input_refs: step.input_refs, success_criteria: step.success_criteria,
        });
        let status, result;
        try {
          result = structuredClone(await actions[index]({ ...meta, inputs, signal }));
          status = outcome(step, result, outputs);
        } catch (error) {
          if (error instanceof ModelBudgetExceeded) throw error;
          status = step.tool === 'create_draft' ? 'waiting_reconciliation' : 'failed';
        }
        stepTrace(status, step, result, meta, usage);
        if (status !== 'succeeded') {
          const response = { ...meta, status };
          if (status === 'waiting_confirmation' || status === 'waiting_reconciliation') pendingWrite = { ...response };
          if (status === 'waiting_confirmation') {
            signal?.throwIfAborted();
            requirePlan(currentVersion() === plan_version, 'STALE_PLAN');
            response.draft = result.data;
          }
          return response;
        }
        outputs[step.step_id] = result.data;
      }
      throw new ToolError('MISSING_DRAFT', '差旅计划未生成草稿。');
    } finally {
      running = false;
    }
  }

  return execute;
}
