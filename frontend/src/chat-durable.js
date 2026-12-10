import { httpErrorFromData } from './http.js';
import {
  fetchChatRequestStatus,
  parseDurableSnapshot,
  RETRYABLE_STATUSES,
} from './chat-api.js';

export function isRetryableStatus(status) {
  return RETRYABLE_STATUSES.has(status);
}

export function defaultRequestMessage(status, error) {
  if (typeof error === 'string' && error.trim()) return error.trim();
  if (status === 'interrupted') return '服务已重启，回答已中断，可点击重新生成。';
  if (status === 'cancelled') return '已停止本次回答。';
  if (status === 'failed') return '模型暂时无法回答，请重试。';
  if (status === 'completed') return '该回复已按记忆规则清理。';
  return '';
}

async function readHttpError(response) {
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  return httpErrorFromData(response.status, data);
}

function parseLine(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return JSON.parse(trimmed);
}

function dispatchStreamItem(item, { isStillCurrent, onStart, onEvent, markStart }) {
  if (item.type === 'start') {
    markStart();
    onStart?.(item);
    return isStillCurrent() ? null : { outcome: 'detached' };
  }
  if (!isStillCurrent()) return { outcome: 'detached' };
  onEvent?.(item);
  if (item.type === 'done') return { outcome: 'done', answer: item.answer };
  if (item.type === 'error') {
    return { outcome: 'error', message: item.message, status: item.status || 'failed' };
  }
  return null;
}

async function readNdjsonStream(body, callbacks) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let sawStart = false;
  const markStart = () => { sawStart = true; };
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (sawStart && !callbacks.isStillCurrent()) {
        reader.cancel().catch(() => {});
        return { outcome: 'detached' };
      }
      pending += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let newlineIndex;
      while ((newlineIndex = pending.indexOf('\n')) >= 0) {
        const item = parseLine(pending.slice(0, newlineIndex));
        pending = pending.slice(newlineIndex + 1);
        if (!item) continue;
        const result = dispatchStreamItem(item, { ...callbacks, markStart });
        if (result) {
          if (result.outcome === 'detached') reader.cancel().catch(() => {});
          return result;
        }
      }
      if (done) {
        const tail = parseLine(pending);
        if (tail) {
          const result = dispatchStreamItem(tail, { ...callbacks, markStart });
          if (result) return result;
        }
        return { outcome: callbacks.isStillCurrent() ? 'disconnected' : 'detached' };
      }
    }
  } catch (failure) {
    if (!callbacks.isStillCurrent() || failure?.name === 'AbortError') {
      return { outcome: 'detached' };
    }
    return { outcome: 'disconnected', cause: failure };
  }
}

export async function readDurableResponse(response, {
  isStillCurrent = () => true,
  onStart,
  onEvent,
  onSnapshot,
} = {}) {
  if (!response.ok) throw await readHttpError(response);
  const contentType = response.headers?.get('content-type') || '';
  if (!contentType.includes('application/x-ndjson') || !response.body) {
    let data;
    try {
      data = await response.json();
    } catch {
      throw Error('服务器返回了无法解析的响应，请稍后重试。');
    }
    const snapshot = parseDurableSnapshot(data);
    onSnapshot?.(snapshot);
    return isStillCurrent() ? { outcome: 'snapshot', snapshot } : { outcome: 'detached', snapshot };
  }
  return readNdjsonStream(response.body, { isStillCurrent, onStart, onEvent });
}

export async function reconcileRequest(requestId, {
  signal,
  fetchStatus = fetchChatRequestStatus,
} = {}) {
  try {
    const snapshot = await fetchStatus(requestId, signal);
    return { kind: 'found', snapshot };
  } catch (failure) {
    if (failure?.name === 'AbortError') return { kind: 'aborted' };
    if (failure?.status === 401) return { kind: 'unauthorized', error: failure };
    if (failure?.status === 404) return { kind: 'not_found', error: failure };
    return { kind: 'error', error: failure };
  }
}
