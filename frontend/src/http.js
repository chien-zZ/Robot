export const NETWORK_ERROR_MESSAGE = '网络连接失败，请检查本地服务或网络后重试';

export function defaultHttpMessage(status) {
  if (status === 401) return '登录已失效，请重新登录管理员账号';
  if (status === 403) return '当前会话无权执行此操作';
  if (status === 422) return '输入参数校验未通过，请检查填写内容';
  if (status === 502 || status === 503 || status === 504) return '后台或上游服务暂不可用，请稍后重试';
  return `请求失败（HTTP ${status}）`;
}

export function httpErrorFromData(status, data, { acceptDetail = false } = {}) {
  const raw = typeof data?.message === 'string' && data.message.trim()
    ? data.message
    : (acceptDetail && typeof data?.detail === 'string' && data.detail.trim() ? data.detail : '');
  const message = raw || defaultHttpMessage(status);
  const extras = { status };
  if (typeof data?.code === 'string' && data.code.trim()) extras.code = data.code.trim();
  if (status === 422 && data && typeof data === 'object') {
    if (typeof data.field === 'string') extras.field = data.field;
    if (Number.isInteger(data.candidateIndex) && data.candidateIndex >= 0) extras.candidateIndex = data.candidateIndex;
    if (typeof data.candidateId === 'string') extras.candidateId = data.candidateId;
  }
  if (status === 502 && data && typeof data === 'object') {
    if (data.execution && typeof data.execution === 'object') extras.execution = data.execution;
    if (Array.isArray(data.warnings)) {
      extras.warnings = data.warnings.filter(item => typeof item === 'string' && item.trim());
    }
  }
  return Object.assign(Error(message), extras);
}

export async function requestJson(url, options = {}, { allowNoContent = false, acceptDetail = false } = {}) {
  let res;
  try {
    res = await fetch(url, options);
  } catch (cause) {
    if (typeof cause?.status === 'number') throw cause;
    throw Object.assign(Error(NETWORK_ERROR_MESSAGE), { kind: 'network', cause });
  }
  if (allowNoContent && res.status === 204) return null;
  let data;
  try {
    data = await res.json();
  } catch {
    const fallback = res.ok
      ? '服务器返回了无法解析的响应，请检查服务或代理配置'
      : `服务返回异常响应（HTTP ${res.status}），请检查后台或代理状态后重试`;
    throw Object.assign(Error(fallback), { status: res.ok ? undefined : res.status, kind: 'invalid_response' });
  }
  if (!res.ok) throw httpErrorFromData(res.status, data, { acceptDetail });
  return data;
}
