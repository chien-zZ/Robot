import { requestJson } from './http.js';

export const USER_EVENTS_PAGE_SIZE = 20;
export const USER_LIST_PAGE_SIZES = [20, 50, 100];

const normalizeRoleValue = value => (value === 'admin' || value === 'user' ? value : null);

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
    sessionCount: Number.isInteger(item.sessionCount) && item.sessionCount >= 0 ? item.sessionCount : 0,
    lastActiveAt: typeof item.lastActiveAt === 'string' ? item.lastActiveAt : null,
    online: item.online === true,
  };
}

function normalizeHourOptions(raw) {
  if (!Array.isArray(raw) || !raw.length) return null;
  const seen = new Set();
  const options = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null;
    const hours = item.hours;
    const label = typeof item.label === 'string' ? item.label.trim() : '';
    if (!Number.isInteger(hours) || hours < 1 || !label || seen.has(hours)) return null;
    seen.add(hours);
    options.push({ hours, label });
  }
  return options;
}

function normalizeSessionPolicy(data) {
  const options = normalizeHourOptions(data?.options);
  if (!options || !Number.isInteger(data?.hours) || !options.some(opt => opt.hours === data.hours)) {
    throw Object.assign(Error('登录有效期策略返回格式异常，请稍后重试。'), { kind: 'invalid_response' });
  }
  return { hours: data.hours, options };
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
    fromRole: normalizeRoleValue(item.fromRole),
    toRole: normalizeRoleValue(item.toRole),
  };
}

function buildUsersSearchParams(query = {}) {
  const params = new URLSearchParams();
  if (typeof query.q === 'string' && query.q.trim()) params.set('q', query.q.trim());
  if (query.role === 'admin' || query.role === 'user') params.set('role', query.role);
  if (query.status === 'active' || query.status === 'disabled') params.set('status', query.status);
  if (typeof query.login === 'string' && query.login) {
    params.set('login', query.login);
    if (query.login === 'custom') {
      if (query.from) params.set('from', query.from);
      if (query.to) params.set('to', query.to);
    }
  }
  if (query.page != null) params.set('page', String(query.page));
  if (query.pageSize != null) params.set('pageSize', String(query.pageSize));
  if (query.sort) params.set('sort', query.sort);
  if (query.order) params.set('order', query.order);
  return params;
}

export async function fetchAdminUsers(queryOrSignal = {}, maybeOptions = {}) {
  const isLegacySignal = queryOrSignal && (typeof queryOrSignal.aborted === 'boolean' || queryOrSignal instanceof AbortSignal);
  const query = isLegacySignal ? {} : (queryOrSignal || {});
  const signal = isLegacySignal ? queryOrSignal : (query.signal ?? maybeOptions.signal);
  const params = buildUsersSearchParams(query);
  const qs = params.toString();
  const path = qs ? `/api/admin/users?${qs}` : '/api/admin/users';
  const data = await requestJson(path, { signal });
  if (!Array.isArray(data?.users)) {
    throw Error('用户列表返回格式异常，请稍后重试。');
  }
  const users = data.users.map(normalizeUser).filter(Boolean);
  if (isLegacySignal) return users;
  const pageSize = Number.isInteger(data.pageSize) ? data.pageSize : Number(query.pageSize || 20);
  const page = Number.isInteger(data.page) ? data.page : Number(query.page || 1);
  const total = Number.isInteger(data.total) ? data.total : users.length;
  return { users, total, page, pageSize };
}

export async function createAdminUser({ email, role = 'user', temporaryPassword }, signal) {
  const data = await requestJson('/api/admin/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, role, temporaryPassword }),
    signal,
  });
  const user = normalizeUser(data?.user);
  if (!user) throw Error('创建账号返回格式异常，请稍后重试。');
  return user;
}

export async function fetchAdminUserEvents(
  userId,
  { group = 'changes', kind = '', from = '', to = '', before = null, limit = USER_EVENTS_PAGE_SIZE, signal } = {},
) {
  const params = new URLSearchParams({ limit: String(limit) });
  if (group) params.set('group', group);
  if (kind) params.set('kind', kind);
  if (from) params.set('from', from);
  if (to) params.set('to', to);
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

export async function fetchSessionPolicy(signal) {
  const data = await requestJson('/api/admin/session-policy', { signal, cache: 'no-store' });
  return normalizeSessionPolicy(data);
}

export async function saveSessionPolicy(hours, signal) {
  const data = await requestJson('/api/admin/session-policy', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hours }),
    signal,
  });
  return normalizeSessionPolicy(data);
}

export async function signOutAdminUser(userId, signal) {
  const data = await requestJson(`/api/admin/users/${encodeURIComponent(userId)}/sign-out`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirmed: true }),
    signal,
  });
  if (data?.ok !== true) throw Error('强制退出会话返回格式异常，请稍后重试。');
  return data;
}
