import { httpErrorFromData, NETWORK_ERROR_MESSAGE, requestJson } from './http.js';
import { notifySessionChange } from './session-changes.js';

export const LEGACY_THREAD_ID = 'legacy';
export const LEGACY_THREAD_LABEL = '历史对话';
export const NEW_THREAD_LABEL = '新话题';
export const DURABLE_STATUSES = new Set(['running', 'completed', 'failed', 'cancelled', 'interrupted']);
export const RETRYABLE_STATUSES = new Set(['failed', 'cancelled', 'interrupted']);
export const ACTION_STATUSES = new Set(['pending', 'running', 'completed', 'declined', 'cancelled', 'stale', 'reconciliation']);
export const PROGRESS_ACCEPT = 'application/x-ndjson; progress=1';
export const AVATAR_MAX_BYTES = 2 * 1024 * 1024;
export const AVATAR_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
export const DISPLAY_NAME_RULE = '显示名称应为 1–60 个字符，且不能包含控制字符。';

export function createRequestUuid() {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function normalizeDisplayName(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export function validateDisplayNameError(value, { emptyMessage = '请输入显示名称（1–60 个字符）' } = {}) {
  const name = normalizeDisplayName(value);
  if (!name) return emptyMessage;
  const wellFormed = typeof name.isWellFormed === 'function' ? name.isWellFormed() : true;
  if (!wellFormed || [...name].length > 60 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(name)) {
    return DISPLAY_NAME_RULE;
  }
  return '';
}

export function threadLabel(thread) {
  if (!thread) return '和回声对话';
  if (thread.id === LEGACY_THREAD_ID) return LEGACY_THREAD_LABEL;
  const title = typeof thread.title === 'string' ? thread.title.trim() : '';
  return title || NEW_THREAD_LABEL;
}

export function accountDisplayName(account, profile) {
  const name = typeof profile?.displayName === 'string' ? profile.displayName.trim() : '';
  if (name) return name;
  const tempName = typeof account?.temporaryAccess?.name === 'string' ? account.temporaryAccess.name.trim() : '';
  if (tempName) return tempName;
  const email = typeof account?.email === 'string' ? account.email.trim() : '';
  return email || '当前账号';
}

export function accountInitial(account, profile) {
  const label = accountDisplayName(account, profile);
  const first = [...label].find(ch => ch.trim());
  return (first || '回').toLocaleUpperCase();
}

function validThread(item) {
  return Boolean(
    item
    && typeof item.id === 'string'
    && item.id.trim()
    && (item.title === null || typeof item.title === 'string')
    && (item.updatedAt === null || typeof item.updatedAt === 'string'),
  );
}

export function validDurableThread(item) {
  return Boolean(
    validThread(item)
    && typeof item.pinned === 'boolean'
    && (item.status === null || DURABLE_STATUSES.has(item.status))
    && (item.requestId === null || typeof item.requestId === 'string'),
  );
}

function validProgressSnapshot(progress) {
  if (progress === undefined || progress === null) return true;
  if (typeof progress !== 'object' || Array.isArray(progress)) return false;
  const validAttempt = progress.attempt === null
    || (Number.isSafeInteger(progress.attempt) && progress.attempt >= 1);
  return validAttempt && Array.isArray(progress.steps);
}

export function validDurableRequest(item) {
  return Boolean(
    item
    && typeof item.id === 'string' && item.id.trim()
    && typeof item.threadId === 'string' && item.threadId.trim()
    && typeof item.question === 'string'
    && (item.mode === null || item.mode === undefined || typeof item.mode === 'string')
    && DURABLE_STATUSES.has(item.status)
    && typeof item.createdAt === 'string'
    && typeof item.updatedAt === 'string'
    && (item.answer === null || typeof item.answer === 'string')
    && (item.error === null || typeof item.error === 'string')
    && validProgressSnapshot(item.progress)
    && (
      item.travelRequestId === undefined
      || item.travelRequestId === null
      || (typeof item.travelRequestId === 'string' && Boolean(item.travelRequestId.trim()))
    )
    && (item.retryable === undefined || typeof item.retryable === 'boolean')
    && (item.actionAvailable === undefined || typeof item.actionAvailable === 'boolean'),
  );
}

function validPendingWebAction(item) {
  return Number.isSafeInteger(item.version)
    && item.version >= 1
    && typeof item.tool === 'string' && Boolean(item.tool.trim())
    && typeof item.workspace === 'string' && Boolean(item.workspace.trim())
    && typeof item.target === 'string' && Boolean(item.target.trim())
    && typeof item.impact === 'string' && Boolean(item.impact.trim())
    && typeof item.expiresAt === 'string'
    && item.arguments !== undefined;
}

export function parseWebAction(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  if (typeof item.id !== 'string' || !item.id.trim()) return null;
  if (typeof item.requestId !== 'string' || !item.requestId.trim()) return null;
  if (!ACTION_STATUSES.has(item.status)) return null;
  if (item.decisionRequestId !== undefined
    && (typeof item.decisionRequestId !== 'string' || !item.decisionRequestId.trim())) {
    return null;
  }
  const base = {
    id: item.id,
    requestId: item.requestId,
    status: item.status,
    ...(item.decisionRequestId ? { decisionRequestId: item.decisionRequestId } : {}),
  };
  if (item.status !== 'pending') return base;
  if (!validPendingWebAction(item)) return null;
  return {
    ...base,
    version: item.version,
    ...(typeof item.taskId === 'string' ? { taskId: item.taskId } : {}),
    ...(typeof item.stepId === 'string' ? { stepId: item.stepId } : {}),
    ...(typeof item.threadId === 'string' ? { threadId: item.threadId } : {}),
    tool: item.tool,
    arguments: item.arguments,
    expiresAt: item.expiresAt,
    workspace: item.workspace,
    target: item.target,
    impact: item.impact,
  };
}

export function parseDurableSnapshot(data) {
  if (!validDurableRequest(data?.request)) {
    throw Error('任务状态返回格式异常，请稍后重试。');
  }
  const thread = data.thread === undefined || data.thread === null ? null : data.thread;
  if (thread && !validDurableThread(thread)) {
    throw Error('会话状态返回格式异常，请稍后重试。');
  }
  const retryable = typeof data.retryable === 'boolean'
    ? (data.retryable && data.request.retryable !== false)
    : (typeof data.request.retryable === 'boolean'
      ? data.request.retryable
      : RETRYABLE_STATUSES.has(data.request.status));
  return { request: data.request, thread, retryable };
}

function parseProfile(data) {
  const displayName = typeof data?.displayName === 'string' ? data.displayName : null;
  const avatarUrl = typeof data?.avatarUrl === 'string' ? data.avatarUrl : null;
  return { displayName, avatarUrl };
}

export async function fetchThreads(signal) {
  const data = await requestJson('/api/chat/threads', { signal });
  const list = data?.threads;
  if (!Array.isArray(list) || !list.every(validThread)) {
    throw Error('对话列表返回格式异常，请稍后重试。');
  }
  return list;
}

export async function fetchDurableThreads(signal) {
  const data = await requestJson('/api/chat/threads?lifecycle=durable', { signal });
  const list = data?.threads;
  if (!Array.isArray(list) || !list.every(validDurableThread)) {
    throw Error('对话列表返回格式异常，请稍后重试。');
  }
  return list;
}

export async function createThread(signal) {
  const data = await requestJson('/api/chat/threads', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
    signal,
  });
  if (!validThread(data?.thread)) {
    throw Error('新建对话返回格式异常，请稍后重试。');
  }
  return data.thread;
}

export async function fetchThreadHistory(threadId, signal) {
  const query = threadId ? `?threadId=${encodeURIComponent(threadId)}` : '';
  const data = await requestJson(`/api/chat/history${query}`, { signal });
  const list = data?.history;
  const valid = Array.isArray(list) && list.every(
    item => item && typeof item.question === 'string' && typeof item.reply === 'string',
  );
  if (!valid) throw Error('历史对话返回格式异常，请稍后重试。');
  return list;
}

function validHistoryOrder(order, historyLen) {
  if (order === undefined || order === null) return true;
  if (!Array.isArray(order)) return false;
  return order.every(entry => {
    if (!entry || typeof entry !== 'object') return false;
    if (entry.kind === 'history') {
      return Number.isInteger(entry.index) && entry.index >= 0 && entry.index < historyLen;
    }
    if (entry.kind === 'request') {
      return typeof entry.id === 'string' && Boolean(entry.id.trim());
    }
    return false;
  });
}

export async function fetchDurableHistory(threadId, signal) {
  const params = new URLSearchParams({ lifecycle: 'durable' });
  if (threadId) params.set('threadId', threadId);
  const data = await requestJson(`/api/chat/history?${params.toString()}`, { signal });
  const history = data?.history;
  const requests = data?.requests;
  const validHistory = Array.isArray(history) && history.every(
    item => item && typeof item.question === 'string' && typeof item.reply === 'string',
  );
  const validRequests = Array.isArray(requests) && requests.every(validDurableRequest);
  const validOrder = validHistory && validHistoryOrder(data?.order, history.length);
  if (!validHistory || !validRequests || !validOrder) throw Error('历史对话返回格式异常，请稍后重试。');
  return { history, requests, order: Array.isArray(data?.order) ? data.order : null };
}

export async function fetchChatRequestStatus(requestId, signal) {
  const data = await requestJson(`/api/chat/requests/${encodeURIComponent(requestId)}`, { signal });
  return parseDurableSnapshot(data);
}

export async function stopChatRequest(requestId, signal) {
  const data = await requestJson(`/api/chat/requests/${encodeURIComponent(requestId)}/stop`, {
    method: 'POST',
    signal,
  });
  return parseDurableSnapshot(data);
}

export async function pinThread(threadId, pinned, signal) {
  const data = await requestJson(`/api/chat/threads/${encodeURIComponent(threadId)}/pin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pinned: Boolean(pinned) }),
    signal,
  });
  if (!validDurableThread(data?.thread)) {
    throw Error('更新置顶状态返回格式异常，请稍后重试。');
  }
  return data.thread;
}

export async function deleteThread(threadId, signal) {
  const data = await requestJson(`/api/chat/threads/${encodeURIComponent(threadId)}/delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirmed: true }),
    signal,
  });
  if (typeof data?.threadId !== 'string' || !data.threadId) {
    throw Error('删除对话返回格式异常，请稍后重试。');
  }
  return data.threadId;
}

export async function openStreamFetch(url, options) {
  try {
    return await fetch(url, options);
  } catch (cause) {
    if (cause?.name === 'AbortError') throw cause;
    throw Object.assign(Error(NETWORK_ERROR_MESSAGE), { kind: 'network', cause });
  }
}

export function openDurableChatStream({ requestId, question, threadId, signal }) {
  const payload = {
    lifecycle: 'durable',
    requestId,
    question,
    ...(threadId ? { threadId } : {}),
  };
  return openStreamFetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: PROGRESS_ACCEPT },
    body: JSON.stringify(payload),
    signal,
  });
}

export function openResumeStream(requestId, signal) {
  return openStreamFetch(`/api/chat/requests/${encodeURIComponent(requestId)}/resume`, {
    method: 'GET',
    headers: { Accept: PROGRESS_ACCEPT },
    signal,
  });
}

export function openRetryStream(requestId, signal) {
  return openStreamFetch(`/api/chat/requests/${encodeURIComponent(requestId)}/retry`, {
    method: 'POST',
    headers: { Accept: PROGRESS_ACCEPT },
    signal,
  });
}

export async function fetchWebAction(requestId, signal) {
  const data = await requestJson(`/api/chat/requests/${encodeURIComponent(requestId)}/action`, { signal });
  if (data?.action === null) return null;
  const action = parseWebAction(data?.action);
  if (!action || action.requestId !== requestId) throw Error('操作授权状态返回格式异常，请稍后重试。');
  return action;
}

export async function declineWebAction(requestId, { actionId, expectedVersion, eventId }, signal) {
  const data = await requestJson(`/api/chat/requests/${encodeURIComponent(requestId)}/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ actionId, expectedVersion, eventId, decision: 'decline' }),
    signal,
  });
  const action = parseWebAction(data?.action);
  if (!action || action.requestId !== requestId || action.id !== actionId) throw Error('操作拒绝响应格式异常，请刷新状态核对。');
  return action;
}

export function openApproveWebActionStream(requestId, { actionId, expectedVersion, eventId }, signal) {
  return openStreamFetch(`/api/chat/requests/${encodeURIComponent(requestId)}/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: PROGRESS_ACCEPT },
    body: JSON.stringify({ actionId, expectedVersion, eventId, decision: 'approve' }),
    signal,
  });
}

export async function fetchProfile(signal) {
  const data = await requestJson('/api/me/profile', { signal });
  return parseProfile(data);
}

export async function updateProfile(displayName, signal) {
  const data = await requestJson('/api/me/profile', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ displayName }),
    signal,
  });
  return parseProfile(data);
}

function avatarErrorFallback(status) {
  if (status === 413) return '图片大小超过 2 MiB 限制，请压缩后重试。';
  if (status === 415) return '仅支持 PNG、JPEG 或 WebP 格式图片。';
  if (status === 422) return '图片内容无效或尺寸超过 4096 像素限制。';
  if (status === 403) return '当前账号无权更换头像。';
  return '';
}

export async function uploadAvatar(file, signal) {
  const body = await file.arrayBuffer();
  let res;
  try {
    res = await fetch('/api/me/avatar', {
      method: 'PUT',
      headers: { 'Content-Type': file.type || 'application/octet-stream' },
      body,
      signal,
    });
  } catch (cause) {
    throw Object.assign(Error(NETWORK_ERROR_MESSAGE), { kind: 'network', cause });
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    const err = httpErrorFromData(res.status, data);
    const fallback = avatarErrorFallback(res.status);
    if (fallback && (!data?.message || !String(data.message).trim())) {
      err.message = fallback;
    }
    throw err;
  }
  return parseProfile(data);
}

export async function changePassword(currentPassword, newPassword, signal) {
  const result = await requestJson('/api/me/password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ currentPassword, newPassword }),
    signal,
  });
  notifySessionChange();
  return result;
}
