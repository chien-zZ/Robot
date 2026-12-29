import { problem } from './http-errors.mjs';
import { accountSession, credentialVersion } from './console-auth.mjs';
import { selectedTravelReceipt, travelTools } from './travel-plan.mjs';
import { travelDraftMode, travelInterrupted } from './travel-demo.mjs';
import { requestsTravelDraft, runTravelTask } from './travel-planner.mjs';
import { openResumedTravelCheckpoint, openTravelCheckpoint } from './travel-checkpoint.mjs';
import { isUuid } from './web-threads.mjs';

export { travelInterrupted } from './travel-demo.mjs';

export async function requireTravelBinding(store, accountId) {
  const allowed = await store.knowledge?.canDraftTravel?.(accountId);
  if (!allowed) throw problem(403, '账号未获差旅草稿权限。');
}

export function requireTravelRequest(question) {
  if (!requestsTravelDraft(question)) throw problem(422, '请明确需要协助办理的差旅报销事项。查询规定可使用知识库问答。');
}

const reviewConflicts = new Map([
  ['TRAVEL_REVIEW_STALE', '差旅草稿已有变化，请刷新后重试。'],
  ['TRAVEL_REVIEW_EVENT_CONFLICT', '此操作编号已用于其他差旅操作。'],
  ['TRAVEL_REVIEW_READ_ONLY', '此差旅草稿当前只能查阅。'],
  ['TRAVEL_REVIEW_STATE_CONFLICT', '此差旅草稿的状态不支持此操作。'],
  ['TRAVEL_REVISION_BUDGET', '差旅草稿的更正机会或执行时间已用完。'],
  ['TRAVEL_REVISION_PENDING', '差旅草稿的更正结果尚待确认，请刷新草稿。'],
  ['TRAVEL_REVISION_EVIDENCE', '当前可读制度未提供此凭证的补办依据。'],
]);

function reviewEventInput(data, action) {
  const { eventId, expectedCheckpointVersion, draftVersion, digest, receiptType } = data;
  const revise = action === 'revise';
  if (Object.keys(data).length !== (revise ? 5 : 4) || (revise && !selectedTravelReceipt(receiptType)) || !isUuid(eventId) ||
      !Number.isInteger(expectedCheckpointVersion) || expectedCheckpointVersion < 0 || expectedCheckpointVersion > 2147483647 ||
      !Number.isInteger(draftVersion) || draftVersion < 1 || draftVersion > 2147483647 ||
      typeof digest !== 'string' || !/^[a-f0-9]{64}$/u.test(digest)) {
    throw problem(422, '差旅草稿确认信息无效。');
  }
  return { eventId: eventId.toLowerCase(), expectedCheckpointVersion, draftVersion, digest, ...(revise && { receiptType }) };
}

async function travelReviewStep(knowledge, accountId, requestId, call) {
  let result;
  try {
    result = await knowledge?.travelStep?.(accountId, requestId, call);
  } catch {
    call.signal?.throwIfAborted();
    throw problem(503, '暂时无法处理差旅草稿，请稍后重试。');
  }
  if (result?.ok === true && result.tool === call.tool && result.data) return result.data;
  const code = result?.error?.code;
  if (code === 'TRAVEL_DRAFT_NOT_FOUND') throw problem(404, '未找到差旅草稿。');
  if (code === 'TRAVEL_SESSION_EXPIRED') throw problem(401, '请登录账号');
  if (reviewConflicts.has(code)) throw problem(409, reviewConflicts.get(code), { code });
  throw problem(503, '暂时无法处理差旅草稿，请稍后重试。');
}

export function reviewTravelDraft(knowledge, accountId, requestId) {
  return travelReviewStep(knowledge, accountId, requestId, { tool: 'review_draft' });
}

async function travelReviewMutation(knowledge, account, requestId, call) {
  const controller = new AbortController();
  const unobserve = account[accountSession]?.observe(() => controller.abort(problem(401, '请登录账号')));
  try {
    controller.signal.throwIfAborted();
    return await travelReviewStep(knowledge, account.id, requestId, {
      ...call, credentialVersion: account[credentialVersion], signal: controller.signal,
    });
  } finally {
    unobserve?.();
  }
}

export function actOnTravelDraft(knowledge, account, requestId, action, data) {
  return travelReviewMutation(knowledge, account, requestId, { ...reviewEventInput(data, action), tool: `${action}_draft` });
}

const validDraftNumber = value => /^TRD-[0-9a-f]{32}$/u.test(value);

export function travelApprovalInbox(knowledge, account, query) {
  const limit = query.get('limit') ?? '20';
  const cursor = query.get('cursor');
  if (!/^(?:[1-9]|[1-4][0-9]|50)$/u.test(limit) || (cursor !== null && !validDraftNumber(cursor))) {
    throw problem(422, '差旅审批列表参数无效。');
  }
  return travelReviewStep(knowledge, account.id, null, { tool: 'approval_inbox', limit: Number(limit), cursor });
}

export function travelApprovalDetail(knowledge, account, draftNumber) {
  if (!validDraftNumber(draftNumber)) throw problem(422, '差旅草稿编号无效。');
  return travelReviewStep(knowledge, account.id, null, { tool: 'approval_detail', draftNumber });
}

export function approveTravelDraft(knowledge, account, draftNumber, data) {
  if (!validDraftNumber(draftNumber)) throw problem(422, '差旅草稿编号无效。');
  return travelReviewMutation(knowledge, account, null, { ...reviewEventInput(data, 'approve'), tool: 'approve_draft', draftNumber });
}

export async function webTravelAnswer(store, settings, { accountId, request, signal, travelOwner, semanticCheckpoint }) {
  await requireTravelBinding(store, accountId);
  const { id, question, attempt } = request;
  const checkpoint = semanticCheckpoint ?? (travelOwner ? await openResumedTravelCheckpoint(store.pool, accountId, request, travelOwner) :
    await openTravelCheckpoint(store.pool, accountId, request));
  const { taskId, runModelAttempt, proposalAttempt, dispatch, finish, resume } = checkpoint;
  const tools = Object.fromEntries(travelTools.map(tool => [tool, step =>
    dispatch(step, call => store.knowledge.travelStep(accountId, id, call))]));
  const result = await runTravelTask({
    intent: travelDraftMode, task_id: taskId, currentVersion: () => attempt,
    question: checkpoint.caseQuestion ?? question, semantic: checkpoint.caseQuestion != null,
    signal, tools, runModelAttempt, proposalAttempt, resume, answer: (...args) => store.answer(settings, ...args),
  }).catch(async error => {
    await finish('cancelled', 'aborted');
    throw error;
  });
  await finish(result.status, result.stop_reason);
  if (result.status === 'clarification_required') return { answer: result.clarification };
  if (result.status === 'insufficient_evidence') return { answer: '未找到可核对的补办规定，本次没有生成草稿。' };
  if (result.status === 'waiting_reconciliation') return { answer: travelInterrupted, uncertain: true };
  if (result.status !== 'waiting_confirmation') throw problem(503, '本次未能准备差旅草稿。');
  const { checklist, citations, draft_number } = result.draft;
  const sources = citations.map(({ filename, ordinal }, index) => `[${index + 1}] ${filename}（片段 ${ordinal}）`);
  return { answer: [`差旅补办草稿 ${draft_number} 已准备，等待员工确认。工单尚未提交。`, ...checklist, ...sources].join('\n\n') };
}
