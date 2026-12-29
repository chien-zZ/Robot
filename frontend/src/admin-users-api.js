import { requestJson } from './http.js';

export const USER_EVENTS_PAGE_SIZE = 20;

function normalizeUser(item) {
  if (!item || typeof item !== 'object') return null;
  const id = typeof item.id === 'string' ? item.id : String(item.id ?? '');
  if (!id) return null;
  return {
    id,
    email: typeof item.email === 'string' ? item.email : '',
    role: typeof item.role === 'string' ? item.role : '',
    status: typeof item.status === 'string' ? item.status : 'active',
    lastLoginAt: typeof item.lastLoginAt === 'string' ? item.lastLoginAt : null,
  };
}

function normalizeEvent(item) {
  if (!item || typeof item !== 'object') return null;
  const id = typeof item.id === 'string' ? item.id : String(item.id ?? '');
  if (!id) return null;
  return {
    id,
    kind: typeof item.kind === 'string' ? item.kind : '',
    occurredAt: typeof item.occurredAt === 'string' ? item.occurredAt : '',
    actorEmail: typeof item.actorEmail === 'string' ? item.actorEmail : null,
  };
}

export async function fetchAdminUsers(signal) {
  const data = await requestJson('/api/admin/users', { signal });
  if (!Array.isArray(data?.users)) {
    throw Error('用户列表返回格式异常，请稍后重试。');
  }
  return data.users.map(normalizeUser).filter(Boolean);
}

export async function fetchAdminUserEvents(userId, { before = null, limit = USER_EVENTS_PAGE_SIZE, signal } = {}) {
  const params = new URLSearchParams({ limit: String(limit) });
  if (before) params.set('before', before);
  const path = `/api/admin/users/${encodeURIComponent(userId)}/events?${params.toString()}`;
  const data = await requestJson(path, { signal });
  if (!Array.isArray(data?.events)) {
    throw Error('账号记录返回格式异常，请稍后重试。');
  }
  return {
    events: data.events.map(normalizeEvent).filter(Boolean),
    nextCursor: typeof data.nextCursor === 'string' && data.nextCursor ? data.nextCursor : null,
  };
}

export async function patchAdminUser(userId, change, signal) {
  const data = await requestJson(`/api/admin/users/${encodeURIComponent(userId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(change),
    signal,
  });
  const user = normalizeUser(data?.user);
  if (!user) throw Error('更新账号信息返回格式异常，请稍后重试。');
  return user;
}

export async function resetAdminUserPassword(userId, temporaryPassword, signal) {
  return requestJson(`/api/admin/users/${encodeURIComponent(userId)}/reset-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ temporaryPassword }),
    signal,
  });
}
