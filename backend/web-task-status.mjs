import { isDeepStrictEqual } from 'node:util';
import { record } from './agent-trace.mjs';
import { currentAction } from './mcp-actions.mjs';
import { hash } from './mcp-catalog.mjs';
import { rows } from './storage-query.mjs';
import { hasToolEvidence, toolEvidenceData, toolScalarIn, toolScalars } from './tool-result.mjs';
import { resultPathValue } from './task-result-schema.mjs';
import { sourceInputIn } from './web-completion-scope.mjs';
import { problem } from './http-errors.mjs';
import { incompleteCoverage } from './web-completion.mjs';
import { readWebAction, resolveWebAction, staleAction } from './web-task-actions.mjs';
import { observationFor } from './web-readback-store.mjs';

// A model, a stored message and a copy of the public step list cannot create this association.
const settlements = new WeakMap();
const progress = new WeakMap();

// A display-only reference appears beside the original card and in each later
// receipt. The ordinal separates identical operations, even with a digest collision.
export function approvalReference(card, index) {
  if (!card.id || index < 0) throw staleAction();
  const code = hash(['display', card.id]).slice(0, 8).replace(/[0-9a-f]/gu, digit => 'ABCDEFGHJKLMNPQR'[parseInt(digit, 16)]);
  return '确认单 ' + code + '-' + (index + 1);
}

export function hostProgress(decision, draft) {
  if (decision && decision.display === draft) return progress.get(decision);
}

export function initialApproval(reference) {
  const display = '请核对并确认本次操作（' + reference + '）。';
  const decision = Object.freeze({ display, verify: async signal => signal.throwIfAborted() });
  progress.set(decision, { approved: [], pending: { position: 1, reference, approved: false, executed: false } });
  return decision;
}

const observations = {
  satisfied: '复查时已观察到符合要求的状态，无法据此确定是否由本次操作造成',
  pending: '复查时仍在处理中',
  failed: '复查结果显示处理失败',
  not_met: '复查时尚未达到要求，无法据此判定操作失败',
  inconclusive: '已复查，但查询结果不足以确认这项操作是否达到要求',
};

function itemText({ workspace, operation, confirmed, parameters, reference, observation, unavailable } = {}, index, pending) {
  // Only catalog identifiers already shown on the approval card can label a call.
  // Never use a remote description, preview, target, argument or returned text.
  const service = typeof workspace === 'string' && /^[\p{L}\p{N}][\p{L}\p{N} _-]{0,47}$/u.test(workspace) ? workspace : '';
  const name = typeof operation === 'string' && /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/u.test(operation) ? operation : '';
  const label = [service, name].filter(Boolean).map(value => '`' + value + '`').join(' · ');
  const submitted = !pending && parameters ? '已按确认的 ' + parameters + ' 项参数提交。' : '';
  const status = unavailable ? '暂时无法查询处理结果' : '尚无可核实的完成回执';
  const outcome = confirmed ? '服务回执已确认该操作完成' : Object.hasOwn(observations, observation)
    ? '已收到响应。' + observations[observation] : '已收到响应，' + status;
  const title = [reference, !pending && label].filter(Boolean).join(' · ');
  return '- 第 ' + (index + 1) + ' 项' + (title ? '（' + title + '）' : '') + '：' + submitted + outcome + '。';
}

async function receiptDecision({ checkpoint, signal }, effects, active, nextStep, report) {
  const check = async (current, db) => {
    current.throwIfAborted();
    signal.throwIfAborted();
    const items = await checkpoint.verifyStatus(db, effects, nextStep);
    signal.throwIfAborted();
    current.throwIfAborted();
    return items;
  };
  const items = await check(active);
  const verify = async (current, db) => {
    if (!isDeepStrictEqual(await check(current, db), items)) throw staleAction();
  };
  const summaryOnly = !nextStep && effects.length === 1 && !items?.length;
  const lines = summaryOnly ? [] : effects.map((_, index) => itemText(items?.[index], index, nextStep));
  const reference = checkpoint.pendingReference;
  const next = nextStep && '第 ' + (effects.length + 1) + ' 项尚未执行，请核对' + (reference ? reference + ' ' : '') + '后决定是否批准。';
  const summary = summaryOnly ? '已成功执行工具调用并收到响应，涉及您确认的 1 项操作。'
    : effects.length > 1 ? `工具调用已收到响应，涉及您逐项确认的 ${effects.length} 项操作。` : '';
  const note = summary && !items?.some(item => item.confirmed || item.observation || item.unavailable) ? '实际处理结果未能核实。' : '';
  const display = [!nextStep && summary + note + '请核对操作记录，避免重复提交。', lines.join('\n'), next, report].filter(Boolean).join('\n\n');
  const decision = Object.freeze({ display, verify });
  progress.set(decision, {
    approved: effects.map((_, i) => ({ position: i + 1, reference: items?.[i]?.reference, parameterCount: items?.[i]?.parameters,
      responseReceived: true, completionReceiptVerified: items?.[i]?.confirmed === true,
      ...(items?.[i]?.unavailable && { queryUnavailable: true }),
      ...(items?.[i]?.observation && { observation: items[i].observation }) })),
    pending: nextStep ? { position: effects.length + 1, reference, approved: false, executed: false } : null,
  });
  return decision;
}

export async function pendingSettlement(options, steps, offers, outcomes, nextStep) {
  if (!options.actionDecision || !options.checkpoint?.verifyStatus || !(options.observed?.length || options.checkpoint.mcpApprovals)) return;
  if (!steps.some(step => step.id === nextStep) || options.observed?.some(id => outcomes.get(id)?.status !== 'completed')) throw staleAction();
  const effects = [];
  for (const { id, capability } of steps) {
    if (id === nextStep) break;
    const offer = offers.get(capability);
    if (options.observed ? options.observed.includes(id) : !offer?.resolveAction) continue;
    const { identity, args, result, status } = outcomes.get(id) ?? {};
    if (status !== 'completed' || !offer?.resolveAction || !identity || !hasToolEvidence(result)) throw staleAction();
    effects.push({ step: id, offer, identity, args, result });
  }
  if (effects.at(-1)?.step !== options.approvedStep) throw staleAction();
  return receiptDecision(options, effects, options.signal, nextStep);
}

export function bindSettlement(status, options, offers, ledger, outcomes, inventory = []) {
  const { checkpoint, approvedStep, observed, tasks, signal, taskGoal } = options;
  if (!options.actionDecision || !approvedStep || !checkpoint?.verifyStatus || !(observed?.length || checkpoint.mcpApprovals) ||
      status.length !== ledger.rows.length || status.some(step => step.status !== 'completed') ||
      observed?.some(id => !status.some(row => row.step === id))) return;
  const effects = [];
  for (const { step, capability } of status) {
    const proof = ledger.rows.find(row => row.step === step && row.tool === capability);
    if (!proof) return;
    if (observed ? observed.includes(step) : !offers.get(capability)?.resolveAction) {
      if (proof.effect !== 'read' && (observed || proof.effect !== 'none')) return;
      continue;
    }
    const offer = offers.get(capability);
    const { identity, args, result } = outcomes.get(step) ?? {};
    if (!proof.settledAction || !hasToolEvidence(result) || result.tool !== capability || result.error || !offer?.resolveAction || !identity) return;
    effects.push({ step, offer, identity, args, result });
  }
  if (effects.at(-1)?.step !== approvedStep) return;
  const settled = { tasks, taskGoal, ledger, effects, checkpoint, signal, inventory, offers, outcomes };
  settlements.set(status, settled);
  return settled;
}

// Keep only independently computed, typed numbers with user-supplied inputs
// and an approved draft. Never copy a model quote or an external result.
function reportText(settled, approved, audit) {
  const { effects, inventory, offers, ledger, outcomes, taskGoal } = settled;
  const requested = inventory.filter(item => !effects.some(effect => effect.step === item.step && effect.result.tool === item.tool));
  const reports = requested.map((item, index) => {
    const offer = offers.get(item.tool);
    const row = ledger.rows.find(proof => proof.step === item.step && proof.tool === item.tool);
    const proof = outcomes.get(item.step);
    const path = item.resultPath;
    const title = '第 ' + (index + 1) + ' 项查询或报告';
    if (approved && !item.conflicted && row?.resultSchema && Array.isArray(path) && !offer?.external &&
        offer?.recovery?.deterministic && proof?.identity?.dependencies?.length === 0 &&
        Object.values(row.args).every(value => sourceInputIn(taskGoal, String(value)))) {
      const value = resultPathValue(row.data, path, row.resultSchema);
      if (Number.isFinite(value) && toolScalarIn(approved, String(value))) return title + '的计算结果为 ' + value + '。';
    }
    if (requested.length === 1) return '如还需要单独的查询或报告，这部分内容尚未核实，本次未展示。';
    return title + '的内容未能安全核实，本次未展示。';
  });
  if (!reports.length && Array.isArray(audit?.items) && audit.items.some(item => item &&
      (item.tool === '' || ledger.rows.some(row => !row.settledAction && (row.id === item.proof || row.step === item.step))))) {
    return '本次仅说明上述操作的核实情况，不据此确认其他结果。';
  }
  return reports.join('\n');
}

export async function summaryReceipt(settled, options) {
  if (!settled || !options.turn?.authority || !options.turn.completeSaved || !options.webReply || !options.onTaskPlan ||
      !options.turn.actionDecision || settled.tasks !== options.turn.tasks || settled.taskGoal !== options.taskGoal) {
    throw problem(409, '操作结果待核对，请勿重复提交。', { code: 'WEB_ACTION_RECONCILIATION' });
  }
  const decision = await receiptDecision(settled, settled.effects, options.signal, undefined, reportText(settled));
  options.onTaskPlan(decision);
  return decision;
}

// Even an exact quote of untrusted MCP data could relay instructions or private fields.
// Other adapters retain the existing reviewed-summary constraints.
function supportedSummary(text, effects) {
  if (effects.some(({ result }) => result.data?.source === 'untrusted_external_data')) return false;
  if (!effects.some(({ offer }) => offer.external)) return true;
  let remaining = text;
  for (const { result } of effects) {
    const values = [...toolScalars(toolEvidenceData(result))].filter(value => value.trim() && remaining.includes(value));
    const [value] = values.sort((a, b) => b.length - a.length);
    if (!value) return false;
    remaining = remaining.replace(value, '\n');
  }
  return /^[\s\p{P}]*$/u.test(remaining);
}

export async function auditTaskReply(audit, review, options, signal, access, evidence) {
  const { taskExecution, turn } = options;
  const settled = settlements.get(taskExecution);
  if (!settled || !turn?.actionDecision || !turn.authority || !turn.completeSaved || !options.webReply || options.taskDecision ||
      settled.tasks !== turn.tasks || settled.taskGoal !== options.question || options.knowledgeSources || options.excerpts !== undefined) {
    return audit(review, options, signal, access);
  }
  settlements.delete(taskExecution);
  if (options.independentReview) {
    const decision = await receiptDecision(settled, settled.effects, signal);
    const items = progress.get(decision).approved;
    options.independentReview.setEffects(items.every(item => item.completionReceiptVerified) ? 'applied' : 'unknown');
    const checked = await audit(review, { ...options, incompleteSettlement: () => incompleteCoverage(settled.ledger) }, signal, access);
    if (checked?.fallback === 'date') return checked;
    if (settled.checkpoint.mcpApprovals) {
      // A remote action's free text is never deliverable. Retain only the server's verified, fixed status.
      if (checked?.fallback === 'policy') return checked;
      const facts = reportText(settled, !incompleteCoverage(settled.ledger) && checked?.text);
      const display = [decision.display, facts].filter(Boolean).join('\n\n');
      const status = Object.freeze({ display, verify: decision.verify });
      progress.set(status, progress.get(decision));
      evidence.taskDecision = status;
      record('task.plan', 'verified_receipt');
      return { text: display, rewritten: false, verifiedReceipt: status };
    }
    if (!checked?.text || incompleteCoverage(settled.ledger)) return { fallback: 'facts' };
    const { verify } = decision;
    const display = checked.text;
    evidence.taskDecision = Object.freeze({ display, verify });
    return { text: display, rewritten: false };
  }
  // Only a completed verdict classification can distinguish an invalid verdict from an audit outage.
  let receiptFallback, approvedDraft, omitted, report;
  const incompleteSettlement = () => incompleteCoverage(settled.ledger);
  const checked = await audit(review, { ...options, incompleteSettlement, onAuditVerdict(stage, verdict, auditReport) {
    report = auditReport;
    approvedDraft = verdict === 'ALLOW' || verdict === 'COMPLETE_TASK';
    omitted = verdict === 'INCOMPLETE_TASK';
    if (verdict === 'invalid_verdict') receiptFallback = stage === 'audit' ? 'service' : 'facts';
    else receiptFallback = ['UNSUPPORTED_TOOL_CLAIM', 'INCOMPLETE_TASK'].includes(verdict) ? 'facts' : undefined;
  } }, signal, access);
  if (approvedDraft && incompleteSettlement()) receiptFallback = 'facts';
  let keepDraft = false;
  if (checked?.text) {
    if (!approvedDraft) return { fallback: 'facts' };
    keepDraft = !settled.checkpoint.mcpApprovals && !incompleteSettlement() && supportedSummary(checked.text, settled.effects);
  } else if (!receiptFallback || checked?.fallback !== receiptFallback) return checked;
  const decision = await receiptDecision(settled, settled.effects, signal);
  const facts = reportText(settled, !incompleteSettlement() && checked?.text, report);
  const limit = progress.get(decision).approved.some(item => item.observation || item.completionReceiptVerified)
    ? '核实范围仅限以上操作。如有超出此范围的要求，仍需单独核实。'
    : '核实范围仅限以上记录。原请求中可能涉及的其他事项尚未核实。';
  const scope = facts || (omitted || incompleteSettlement() ? limit : '');
  const display = keepDraft ? checked.text : [decision.display, scope].filter(Boolean).join('\n\n');
  evidence.taskDecision = Object.freeze({ display, verify: decision.verify });
  record('task.plan', 'verified_receipt');
  return keepDraft ? checked : { text: display, rewritten: false };
}

function lockedApprovals(db, owner) {
  return rows(db, `SELECT a.step_id AS step,a.identity,a.receipt,
      (SELECT jsonb_build_object('identity',v.identity,'receipt',v.receipt,'step',v.step_id)
       FROM web_task_attempts v WHERE v.task_id=a.task_id AND v.version=a.version
         AND v.step_id IN (a.step_id||':verify:1',a.step_id||':verify:2') AND v.receipt ? 'state'
       ORDER BY v.step_id DESC LIMIT 1 FOR SHARE) AS probe,
      p.payload->'proposal' AS proposal,d.request_id AS "eventId",d.payload->>'unavailableRead' AS "unavailableRead"
    FROM web_task_attempts a
    JOIN web_task_events p ON p.task_id=a.task_id AND p.payload->'proposal'->>'id'=a.identity->>'actionId'
    JOIN web_task_events d ON d.task_id=p.task_id AND d.request_id=p.payload->'decision'->>'eventId' AND d.version=a.version
    JOIN web_requests r ON r.account_id=p.account_id AND r.id=p.request_id AND r.thread_id=p.thread_id
    WHERE a.task_id=$1 AND p.account_id=$2 AND p.thread_id=$3 AND r.status='completed'
      AND p.request_id=p.payload->'proposal'->>'requestId' AND r.attempt::text=p.payload->'proposal'->>'requestAttempt'
      AND p.payload->'decision'->>'value'='approve' AND d.payload->>'action'='approve'
      AND d.payload->>'id'=a.task_id::text AND d.payload->>'version'=p.payload->'proposal'->>'version'
    ORDER BY a.version FOR SHARE OF a,p,d`, [owner.id, owner.account, owner.thread]);
}

export async function verifySettlement(db, owner, actor, effects, signal, consent) {
  signal.throwIfAborted();
  const approvals = await lockedApprovals(db, owner);
  if (!isDeepStrictEqual(approvals.at(-1)?.proposal, consent)) throw staleAction();
  const items = await verifyApprovalChain(db, owner, actor, effects, signal, approvals, owner.request);
  for (const [i, item] of items.entries()) {
    if (!item.confirmed && effects[i].offer.external && approvals[i].probe) {
      item.observation = await observationFor(db, actor, approvals[i]);
    } else if (!item.confirmed && effects[i].offer.external && approvals[i].unavailableRead === approvals[i].proposal.id) {
      item.unavailable = true;
    }
  }
  return items;
}

// Only rotation revalidation may supply the current locked, unsettled reservation.
export async function verifyPreviousEffects(db, owner, actor, effects, signal, consent, reserved) {
  signal.throwIfAborted();
  const current = await readWebAction(db, owner.account, consent.requestId);
  if (consent.taskId !== owner.id || consent.threadId !== owner.thread || consent.accountId !== owner.account ||
      !isDeepStrictEqual(current?.proposal, consent) || current.decision?.value !== 'approve' ||
      current.decision.eventId !== owner.request || current.owner !== owner.request || !current.live ||
      (reserved ? current.reservedAction !== consent.id : current.reservedAction)) throw staleAction();
  await currentAction(db, actor, consent);
  const approvals = await lockedApprovals(db, owner);
  if (reserved) {
    const row = approvals.pop();
    if (row?.step !== consent.stepId || row.eventId !== owner.request || row.receipt !== null ||
        !isDeepStrictEqual(row.proposal, consent) || !isDeepStrictEqual(row.identity, reserved.identity)) throw staleAction();
  }
  await verifyApprovalChain(db, owner, actor, effects, signal, approvals, consent.requestId);
  return approvals;
}

async function verifyApprovalChain(db, owner, actor, effects, signal, approvals, lastEventId) {
  if (actor.id !== owner.account || approvals.length !== effects.length || !effects.length || approvals.at(-1).eventId !== lastEventId ||
      new Set(approvals.map(row => row.proposal?.id)).size !== effects.length) throw staleAction();
  const items = [];
  for (const [index, { step, offer, identity, args, result }] of effects.entries()) {
    signal.throwIfAborted();
    const row = approvals[index];
    const card = row.proposal;
    if (row.step !== step || card?.stepId !== step || !card.id || card.taskId !== owner.id || card.accountId !== owner.account ||
        card.threadId !== owner.thread || card.credentialVersion !== actor.version || card.tool !== offer.definition.name ||
        (index && card.requestId !== approvals[index - 1].eventId) || offer.available?.() === false ||
        !isDeepStrictEqual(card.adapterRevision, offer.taskRevision) || !isDeepStrictEqual(card.arguments, args) ||
        !isDeepStrictEqual(card.identity, identity) || !isDeepStrictEqual(row.identity, { ...identity, actionId: card.id }) ||
        !isDeepStrictEqual(row.receipt?.result, result) || !hasToolEvidence(result) || result.error || result.tool !== card.tool) throw staleAction();
    const adapter = offer.external ? await currentAction(db, actor, card) : offer;
    const resolved = await resolveWebAction(adapter.resolveAction, db, { accountId: owner.account, threadId: owner.thread,
      requestId: card.requestId, attempt: card.requestAttempt, credentialVersion: actor.version }, args, signal);
    if (!resolved || !isDeepStrictEqual(resolved, card.resolved)) throw staleAction();
    const operation = offer.external && adapter.operation;
    const confirmed = row.receipt.completedId !== undefined;
    if (confirmed && (!operation?.receipt || row.receipt.completedId !== card.id)) throw staleAction();
    items.push({ reference: approvalReference(card, index), workspace: offer.external ? resolved.workspace : undefined, operation: operation?.name,
      parameters: Object.keys(card.arguments).length, confirmed });
  }
  return items;
}
