import { requestJson } from './http.js';
import { openStreamFetch } from './chat-api.js';
import { DRAFT_NUMBER_RE } from './chat-query.js';

export { DRAFT_NUMBER_RE };

export const TRAVEL_MODE = 'travel_draft';

export const TRAVEL_RECEIPTS = [
  { value: 'hotel_invoice', label: '住宿发票' },
  { value: 'boarding_pass', label: '登机牌' },
  { value: 'fare_ticket', label: '车船票' },
];

export const TRAVEL_RECEIPT_LABELS = Object.fromEntries(
  TRAVEL_RECEIPTS.map(item => [item.value, item.label]),
);

const STATUS_RE = /^(running|waiting|blocked|failed|cancelled|completed)$/;
const WAITING_RE = /^(input|confirmation|approval|reconciliation)$/;
const DRAFT_STATUS_RE = /^(draft|confirmed|pending|delivered|cancelled)$/;
const DIGEST_RE = /^[a-f0-9]{64}$/;

export function isTravelRequest(item) {
  return item?.mode === TRAVEL_MODE;
}

export function parseTravelStatus(data) {
  const ok = Boolean(
    data
    && typeof data.task_id === 'string' && data.task_id.trim()
    && Number.isInteger(data.checkpoint_version) && data.checkpoint_version >= 0
    && Array.isArray(data.steps)
    && STATUS_RE.test(data.status)
    && (data.waiting_reason === null || WAITING_RE.test(data.waiting_reason)),
  );
  if (!ok) throw Error('差旅任务状态返回格式异常，请稍后重试。');
  return data;
}

export function fetchTravelStatus(requestId, signal) {
  const url = `/api/chat/requests/${encodeURIComponent(requestId)}/travel`;
  return requestJson(url, { signal }).then(parseTravelStatus);
}

export function openTravelResumeStream(requestId, { eventId, expectedCheckpointVersion, receiptType }, signal) {
  const url = `/api/chat/requests/${encodeURIComponent(requestId)}/travel/resume`;
  return openStreamFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
    body: JSON.stringify({ eventId, expectedCheckpointVersion, receiptType }),
    signal,
  });
}

export function parseTravelDraft(data) {
  const ok = Boolean(
    data && typeof data.draft_number === 'string' && data.draft_number.trim()
    && Number.isInteger(data.draft_version) && data.draft_version >= 1
    && Number.isInteger(data.checkpoint_version) && data.checkpoint_version >= 0
    && DRAFT_STATUS_RE.test(data.status) && typeof data.digest === 'string' && DIGEST_RE.test(data.digest)
    && Array.isArray(data.checklist) && Array.isArray(data.citations) && typeof data.read_only === 'boolean'
    && (data.ticket_number === null || typeof data.ticket_number === 'string'),
  );
  if (!ok) throw Error('差旅草稿返回格式异常，请稍后重试。');
  return data;
}

export function fetchTravelDraft(requestId, signal) {
  return requestJson(`/api/chat/requests/${encodeURIComponent(requestId)}/travel/draft`, { signal }).then(parseTravelDraft);
}

export function submitTravelDraftAction(requestId, action, body, signal) {
  const url = `/api/chat/requests/${encodeURIComponent(requestId)}/travel/draft/${encodeURIComponent(action)}`;
  return requestJson(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
  }).then(parseTravelDraft);
}

function validApprovalRow(row) {
  return Boolean(
    row && typeof row.draft_number === 'string' && DRAFT_NUMBER_RE.test(row.draft_number)
    && typeof row.receipt_type === 'string' && row.receipt_type.trim()
    && Number.isInteger(row.draft_version) && row.draft_version >= 1
    && Number.isInteger(row.checkpoint_version) && row.checkpoint_version >= 0,
  );
}

export async function fetchTravelApprovals({ limit = 20, cursor = null } = {}, signal) {
  const params = new URLSearchParams({ limit: String(limit) });
  if (cursor) params.set('cursor', cursor);
  const data = await requestJson(`/api/travel/approvals?${params.toString()}`, { signal });
  const ok = Array.isArray(data?.items) && data.items.every(validApprovalRow)
    && (data.next_cursor === null || (typeof data.next_cursor === 'string' && DRAFT_NUMBER_RE.test(data.next_cursor)));
  if (!ok) throw Error('差旅审批列表返回格式异常，请稍后重试。');
  return data;
}

export function fetchTravelApprovalDetail(draftNumber, signal) {
  if (typeof draftNumber !== 'string' || !DRAFT_NUMBER_RE.test(draftNumber)) {
    return Promise.reject(Error('差旅草稿编号格式无效。'));
  }
  return requestJson(`/api/travel/approvals/${encodeURIComponent(draftNumber)}`, { signal }).then(parseTravelDraft);
}

export function approveTravelDraft(draftNumber, body, signal) {
  if (typeof draftNumber !== 'string' || !DRAFT_NUMBER_RE.test(draftNumber)) {
    return Promise.reject(Error('差旅草稿编号格式无效。'));
  }
  return requestJson(`/api/travel/approvals/${encodeURIComponent(draftNumber)}/approve`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
  }).then(parseTravelDraft);
}
