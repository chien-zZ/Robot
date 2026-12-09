import { httpErrorFromData, NETWORK_ERROR_MESSAGE, requestJson } from './http.js';

export const LEGACY_THREAD_ID = 'legacy';
export const LEGACY_THREAD_LABEL = '历史对话';
export const NEW_THREAD_LABEL = '新对话';
export const AVATAR_MAX_BYTES = 2 * 1024 * 1024;
export const AVATAR_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
export const DISPLAY_NAME_RULE = '显示名称应为 1–60 个字符，且不能包含控制字符。';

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
  return requestJson('/api/me/password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ currentPassword, newPassword }),
    signal,
  });
}
