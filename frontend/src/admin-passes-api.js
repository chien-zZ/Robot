import { requestJson } from './http.js';

export const PASSES_PAGE_SIZE = 30;
export const PASS_EVENTS_PAGE_SIZE = 30;

function normalizePass(item) {
  if (!item || typeof item !== 'object') return null;
  const id = typeof item.id === 'string' ? item.id : String(item.id ?? '');
  if (!id) return null;
  return {
    id,
    name: typeof item.name === 'string' ? item.name : '',
    note: typeof item.note === 'string' ? item.note : '',
    role: typeof item.role === 'string' ? item.role : 'user',
    activation: typeof item.activation === 'string' ? item.activation : 'first_login',
    revision: Number.isSafeInteger(item.revision) ? item.revision : 1,
    maskedCode: typeof item.maskedCode === 'string' ? item.maskedCode : '',
    status: typeof item.status === 'string' ? item.status : 'pending',
    hours: Number.isFinite(Number(item.hours)) ? Number(item.hours) : 0,
    createdAt: typeof item.createdAt === 'string' ? item.createdAt : null,
    activationDeadline: typeof item.activationDeadline === 'string' ? item.activationDeadline : null,
    activatedAt: typeof item.activatedAt === 'string' ? item.activatedAt : null,
    expiresAt: typeof item.expiresAt === 'string' ? item.expiresAt : null,
    revokedAt: typeof item.revokedAt === 'string' ? item.revokedAt : null,
    deletedAt: typeof item.deletedAt === 'string' ? item.deletedAt : null,
    issuerEmail: typeof item.issuerEmail === 'string' ? item.issuerEmail : '',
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
    sessionId: typeof item.sessionId === 'string' ? item.sessionId : null,
    detail: item.detail && typeof item.detail === 'object' ? item.detail : {},
    device: typeof item.device === 'string' && item.device.trim() ? item.device.trim() : null,
    ip: typeof item.ip === 'string' && item.ip.trim() ? item.ip.trim() : null,
  };
}

function normalizeNextOffset(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export async function fetchAdminPasses({
  q = '', role = '', status = '', offset = 0, limit = PASSES_PAGE_SIZE, signal,
} = {}) {
  const params = new URLSearchParams({ offset: String(offset), limit: String(limit) });
  if (q.trim()) params.set('q', q.trim());
  if (role) params.set('role', role);
  if (status) params.set('status', status);
  const data = await requestJson(`/api/admin/passes?${params.toString()}`, { signal });
  if (!Array.isArray(data?.passes)) {
    throw Error('通行证列表返回格式异常，请稍后重试。');
  }
  return {
    passes: data.passes.map(normalizePass).filter(Boolean),
    nextOffset: normalizeNextOffset(data.nextOffset),
  };
}

export async function issueAdminPass(payload, signal) {
  const data = await requestJson('/api/admin/passes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  });
  const pass = normalizePass(data?.pass);
  if (!pass) throw Error('签发通行证返回格式异常，请稍后重试。');
  return pass;
}

export async function fetchAdminPassDetail(passId, {
  offset = 0, limit = PASS_EVENTS_PAGE_SIZE, signal,
} = {}) {
  const params = new URLSearchParams({ offset: String(offset), limit: String(limit) });
  const data = await requestJson(`/api/admin/passes/${encodeURIComponent(passId)}?${params.toString()}`, { signal });
  const pass = normalizePass(data?.pass);
  if (!pass || !Array.isArray(data?.events)) {
    throw Error('通行证详情返回格式异常，请稍后重试。');
  }
  return {
    pass,
    events: data.events.map(normalizeEvent).filter(Boolean),
    nextOffset: normalizeNextOffset(data.nextOffset),
    sessions: data.sessions && typeof data.sessions === 'object' ? data.sessions : null,
    usage: data.usage && typeof data.usage === 'object' ? data.usage : null,
  };
}

async function postPassAction(passId, action, body, signal) {
  const data = await requestJson(`/api/admin/passes/${encodeURIComponent(passId)}/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  const pass = normalizePass(data?.pass);
  if (!pass) throw Error('更新通行证返回格式异常，请稍后重试。');
  return pass;
}

export const extendAdminPass = (passId, { revision, hours }, signal) =>
  postPassAction(passId, 'extend', { revision, hours }, signal);

export const reactivateAdminPass = (passId, { revision, hours }, signal) =>
  postPassAction(passId, 'reactivate', { revision, hours }, signal);

export const revokeAdminPass = (passId, { revision }, signal) =>
  postPassAction(passId, 'revoke', { revision }, signal);

export const reissueAdminPass = (passId, { revision }, signal) =>
  postPassAction(passId, 'reissue', { revision }, signal);

export const deleteAdminPass = (passId, { revision }, signal) =>
  postPassAction(passId, 'delete', { revision }, signal);

export async function revealAdminPass(passId, { revision, purpose = 'reveal' }, signal) {
  const data = await requestJson(`/api/admin/passes/${encodeURIComponent(passId)}/reveal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ revision, purpose }),
    signal,
  });
  if (typeof data?.code !== 'string' || !data.code) {
    throw Error('获取通行证凭证返回格式异常，请稍后重试。');
  }
  return {
    code: data.code,
    shareText: typeof data.shareText === 'string' ? data.shareText : `请在登录页手动输入临时通行证 ${data.code}。`,
  };
}
