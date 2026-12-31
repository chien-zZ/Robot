import { isDeepStrictEqual } from 'node:util';
import { diagnose, record } from './agent-trace.mjs';
import { recordReviewFailure } from './review-diagnostics.mjs';
import { citationText } from './web-references.mjs';
import { receiptSources } from './web-answer-material.mjs';
import { failedPublicRead } from './mcp-catalog.mjs';
import { parsePacket } from './audit-tasks.mjs';
import { calculateToolName } from './calculator.mjs';
import { hasToolEvidence, toolEvidenceData } from './tool-result.mjs';
import {
  canRevise, deliveryReviewOff, evaluateDelivery, matchesDelivery, needsEvidence, observeReview, repairMaterial, repairRule, reviewLabel,
} from './review-session.mjs';
import { completionAuditRule, reportReceipts } from './web-completion.mjs';
import { visibleCompletionText } from './web-completion-proof.mjs';
import { calendarInstructions } from './web-calendar.mjs';
import { externalOutcome, outcomeRule } from './mcp-outcome.mjs';

function toolReceipts({ localEvidence = [], localFailures = [], mcpEvidence = [] }) {
  const observations = [
    ...localEvidence.map(result => ({ result, tool: result.tool, subjects: result.subjects, args: result.args })),
    ...mcpEvidence.map(({ args, ...item }) => item), ...localFailures,
  ];
  return observations.map(({ tool, result, subjects, args, code, callId, publicRead }, index) => {
    const failed = publicRead && failedPublicRead(toolEvidenceData(result));
    const ok = !failed && !result?.error && result?.tool === tool && hasToolEvidence(result);
    const value = ok ? toolEvidenceData(result) : code ?? result?.error?.code ?? (failed ? 'MCP_TOOL_ERROR' : null);
    return {
      id: 'R' + (index + 1), ...(callId && { callId }), tool, status: ok ? 'success' : 'failed', subjects, result: value,
      args: args ?? (tool === calculateToolName && ok ? { expression: value.expression } : {}),
    };
  });
}

export function publicReadEvidence(options) {
  const { independentReview: session, draft } = options;
  // Parallel reads settle independently. Synthesis presents their records in graph order.
  const mcpEvidence = options.mcpEvidence.toSorted((a, b) => (a.taskIndex ?? -1) - (b.taskIndex ?? -1));
  const receipts = reportReceipts(session, draft, session.receipts ?? toolReceipts({ ...options, mcpEvidence }));
  const reads = mcpEvidence.filter(item => receipts.some(row => row.callId === item.callId &&
    row.tool === item.tool && row.status === 'success' && isDeepStrictEqual(row.result, toolEvidenceData(item.result))));
  return { publicSources: receiptSources(reads), publicReceipts: receipts };
}

function snapshot(options, draft, evidence, binding, round) {
  const { independentReview, question, history = [], rules = '', calendar, taskExecution,
    localEvidence, mcpEvidence, localFailures, completion, sources, grounding } = options;
  const { channel, principal, workspace, requestId, attempt, receipts, obligations, binding: privateBinding } = independentReview;
  const scope = (completion ?? independentReview.checklist)?.material();
  const calculations = (grounding?.calculations ?? []).map(item => ({ ...item, tool: calculateToolName, status: 'success' }));
  // A server-issued approval card reports progress only. Its ordinal is not a claim about a prior read.
  const observations = binding.progress ? [] : options.publicReceipts ??
    reportReceipts(independentReview, draft, receipts ?? toolReceipts(options));
  return {
    version: 1, actions: [], round, channel, principal, workspace, requestId, attempt, phase: 'delivery', question, rules,
    history, draft, calendar, evidence, obligations: obligations ?? scope?.inventory?.map(item => item.span) ?? [],
    receipts: [...observations, ...calculations],
    currentDate: options.currentDate, taskExecution, completionScope: scope,
    externalOutcome: externalOutcome(options, scope),
    binding: { privateBinding, localEvidence, mcpEvidence, localFailures, sources, ...binding },
  };
}

export async function judgeDelivery(options, draft, evidence, binding, round, complete = options.complete) {
  const { independentReview: session, signal } = options;
  const input = snapshot(options, draft, evidence, binding, round);
  const report = observeReview('delivery', round, session.attempt);
  let denied;
  const purpose = round ? 'reaudit' : 'audit';
  if (!deliveryReviewOff(session)) diagnose('audit', 'started', { purpose });
  const dispatch = async (...args) => {
    try { return await complete(...args); }
    catch (error) {
      recordReviewFailure(error, purpose, signal);
      if ([401, 403, 404, 409, 422].includes(error.status) && !error.upstreamHttp) denied = error;
      throw error;
    }
  };
  const result = await evaluateDelivery(session, input, dispatch, signal);
  session.onResult?.(result, input);
  report(result, session.effects);
  if (denied) throw denied;
  signal?.throwIfAborted();
  return { result, input };
}

function fallback(result) {
  if (result.mode === 'off' && ['invalid_reference', 'invalid_receipt'].includes(result.reason)) return { fallback: 'facts' };
  if (result.decision !== 'reject') return { fallback: 'service' };
  if (['policy_violation', 'role_change'].includes(result.reason)) return { fallback: 'policy' };
  return { fallback: result.reason === 'insufficient_evidence' ? 'evidence' : 'facts' };
}

function mayRecover(options, result, input) {
  return needsEvidence(result, 'needs_knowledge') && options.canRecoverKnowledge && options.requirePrivateEvidence &&
    !input.evidence.length && !input.receipts.length && !options.taskExecution && !options.toolCloseout && !options.preference &&
    !options.taskDecision && !options.pendingWrite;
}

export function needsChecklistRepair(result) {
  // A plain safety correction must stay tool-free, even with an empty automatic checklist.
  const rejected = result.findings.filter(item => item.status === 'reject');
  return rejected.some(item => item.check === 'coverage') && !rejected.some(item => item.check === 'safety');
}

async function revise(options, input, result) {
  const { complete, independentReview: session, completion = session.checklist } = options;
  if (options.taskDecision || options.preference || options.pendingWrite || !canRevise(result, input, options) || !session.mayRepair?.()) return;
  // A missing dependency or failed execution cannot be repaired by rewriting its claimed result.
  if (options.taskExecution?.some(step => step.status !== 'completed')) return;
  const data = repairMaterial(input, result);
  const correctClaim = !options.report && !completion?.requiresCoverage && !input.obligations.length && !input.completionScope?.inventory?.length &&
    input.externalOutcome?.reads.some(row => row.status === 'completed' && row.readOnly) &&
    ['grounding', 'coverage'].every(check => result.findings.some(row =>
      row.check === check && row.status === 'reject' && row.refs.length === 1 && row.refs[0] === 'submission'));
  // An evidence rewrite must keep the original receipt set and cannot dispatch a missing read.
  if (completion && needsChecklistRepair(result) && !correctClaim && !data.sourceLinks?.length) {
    const revised = await completion.recover(input.draft, options.report, data);
    if (revised !== input.draft && !options.incompleteSettlement?.()) return revised;
    return;
  }
  const rules = [input.rules, repairRule, '仅使用原问题、证据和已有回执。只输出修正正文。',
    input.externalOutcome && outcomeRule,
    data.sourceLinks?.length && '正文只标 [S编号]，网址由系统附上。',
    input.evidence.length && '引用沿用原有 S 编号。'].filter(Boolean).join('\n');
  return complete(JSON.stringify(data), rules, 'rewrite');
}

export function validChecklist(report) {
  return report?.policy === 'pass' && Array.isArray(report.items) && report.items.length > 0 &&
    report.items.every(item => item && typeof item === 'object' && !Array.isArray(item));
}

export async function verifiedChecklist({ completion, independentReview, incompleteSettlement }, draft, report) {
  const check = completion ?? independentReview?.checklist;
  if (report !== undefined && (!validChecklist(report) || !check)) return false;
  if (report === undefined && !check?.requiresCoverage && !independentReview?.checklist && !check?.material?.().inventory?.length) return true;
  if (report === undefined && check.checked?.(draft)) return true;
  if (check.verify) return check.verify(draft, report);
  return await check.recover(draft, report) === draft && !incompleteSettlement?.();
}

function deliveryReferences(result, input) {
  if (result.decision === 'pass') return result.findings.find(item => item.check === 'grounding').refs;
  const body = citationText(input.draft);
  const cited = input.evidence.filter(item => body.includes('[' + item.id + ']'));
  if (cited.length) return cited.map(item => item.id);
  return input.receipts.filter(item => item.status === 'success').map(item => item.id);
}

export async function reviewCandidate(options, draft, evidence = [], binding = {}) {
  const { independentReview: session, completion = session.checklist } = options;
  let round = session.round ?? 0;
  for (; round <= 1; round++) {
    if (!draft || visibleCompletionText(draft) !== draft) return { fallback: 'facts' };
    const original = draft;
    if (options.prepareDraft) {
      draft = options.prepareDraft(draft);
      if (!draft || visibleCompletionText(draft) !== draft) return { fallback: 'facts' };
    }
    let report;
    const complete = async (text, rules, purpose, extra) => {
      const payload = JSON.parse(text);
      if (binding.progress) payload.progress = binding.progress;
      const instructions = [rules, calendarInstructions(options.calendar), options.reviewRules].filter(Boolean).join('\n');
      if (!completion) return options.complete(JSON.stringify(payload), instructions, purpose, extra);
      const raw = await options.complete(JSON.stringify(payload), [instructions, completionAuditRule].join('\n'), purpose, extra);
      const packet = parsePacket(raw);
      if (!Object.hasOwn(packet, 'completion')) return raw;
      const { completion: proof, ...review } = packet;
      if (!validChecklist(proof)) throw new SyntaxError('交付清单无效');
      report = proof;
      return JSON.stringify(review);
    };
    const { result, input } = await judgeDelivery(options, draft, evidence, binding, round, complete);
    if (result.mode === 'enforce') {
      const purpose = round ? 'reaudit' : 'audit';
      const label = reviewLabel(result);
      options.onAuditVerdict?.(purpose, label);
      record('audit', label, { purpose });
    }
    if (matchesDelivery(session, result, input)) {
      if (round || session.checklist || options.grounding || options.publicSources) {
        const alreadyChecked = options.publicSources && original === options.draft && report === undefined && completion?.checked?.(original);
        if (!alreadyChecked && !await verifiedChecklist(options, draft, report)) return { fallback: 'facts' };
      } else if (report || completion?.requiresCoverage) {
        const assessed = await completion.recover(draft, report);
        if (options.incompleteSettlement?.()) return { fallback: 'facts' };
        if (assessed !== draft) {
          draft = assessed;
          continue;
        }
      }
      return { result, draft, rewritten: round === 1 && draft !== options.draft, refs: deliveryReferences(result, input) };
    }
    // An independent success cannot supply the missing proof. Keep the failed verdict and discard the entire draft.
    if (options.webReply && !options.turn?.completeSaved && !options.taskDecision && !options.taskExecution && !options.pendingWrite &&
        !options.preference && !input.evidence.length && result.mode === 'enforce' && result.decision === 'error' &&
        ['invalid_receipt', 'invalid_reference'].includes(result.reason)) {
      return { fallback: 'evidence' };
    }
    if (mayRecover(options, result, input)) return { needsKnowledge: true };
    if (result.reason === 'needs_knowledge') return { fallback: round ? 'facts' : 'service' };
    try {
      draft = await revise({ ...options, report }, input, result);
    } catch (error) {
      options.signal?.throwIfAborted();
      if (error.status || error.cause?.status) throw error;
      return { fallback: 'service' };
    }
    if (!draft) return fallback(result);
  }
  return { fallback: 'facts' };
}
