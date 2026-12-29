import { safeChatQuery } from './chat-query.js';

const storageKey = 'echo.mcp.return';
const lifetime = 5 * 60 * 1000;
const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);

export function rememberMcpReturn(accountId, threadId, returnId, authorization) {
  try {
    sessionStorage.removeItem(storageKey);
    if (!validId(accountId) || !validId(returnId) || authorization.searchParams.getAll('state').includes(returnId)) return;
    const record = {
      accountId, returnId, expiresAt: Date.now() + lifetime,
      threadId: validId(threadId) ? threadId : null,
      query: safeChatQuery(new URLSearchParams(location.search)),
    };
    sessionStorage.setItem(storageKey, JSON.stringify(record));
  } catch {
    // OAuth can still complete without a saved chat position.
  }
}

function takeRecord(accountId, returnId) {
  try {
    const raw = sessionStorage.getItem(storageKey);
    sessionStorage.removeItem(storageKey);
    if (!validId(accountId) || !validId(returnId) || !raw || raw.length > 1024) return null;
    const record = JSON.parse(raw);
    const now = Date.now();
    if (record?.accountId !== accountId || record.returnId !== returnId ||
        !Number.isSafeInteger(record.expiresAt) || record.expiresAt <= now || record.expiresAt > now + lifetime ||
        (record.threadId !== null && !validId(record.threadId)) ||
        typeof record.query !== 'string' || safeChatQuery(new URLSearchParams(record.query)) !== record.query) return null;
    return record;
  } catch {
    return null;
  }
}

export function consumeMcpReturn(accountId) {
  const url = new URL(location.href);
  const params = url.searchParams;
  if (!params.has('mcp') && !params.has('mcpReturn')) return {};
  const results = params.getAll('mcp');
  const attempts = params.getAll('mcpReturn');
  const result = results.length === 1 && ['connected', 'failed'].includes(results[0]) ? results[0] : null;
  const record = takeRecord(accountId, result && attempts.length === 1 ? attempts[0] : null);
  params.delete('mcp');
  params.delete('mcpReturn');
  if (record) {
    const hasCitation = ['citation', 'start', 'end'].some(key => params.has(key));
    for (const [key, value] of new URLSearchParams(record.query)) {
      if (key === 'approval' ? !params.has(key) : !hasCitation) params.set(key, value);
    }
  }
  try {
    history.replaceState(history.state, '', url);
  } catch {
    return {};
  }
  if (!accountId || !result) return {};
  return { activeModal: 'connections', mcpResult: { failed: result === 'failed', correlated: Boolean(record) }, threadId: record?.threadId };
}
