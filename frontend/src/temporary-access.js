export const PASS_PRESET_HOURS = [1, 6, 12, 24, 72, 168];
export const TEMP_WARNING_WINDOW_MS = 30 * 60 * 1000;
export const TEMP_REFRESH_INTERVAL_MS = 60 * 1000;
export const TEMP_TICK_INTERVAL_MS = 15 * 1000;
export const PASS_CODE_RULE = '请输入有效的临时通行证（RP 开头及 32 位十六进制字符，可省略连字符）。';

const TEMPORARY_AUTH_CODES = new Set([
  'TEMPORARY_ACCESS_EXPIRED',
  'TEMPORARY_ACCESS_REVOKED',
  'TEMPORARY_ACCESS_REISSUED',
  'TEMPORARY_SESSION_EXPIRED',
  'TEMPORARY_SESSION_ENDED',
]);

const PASS_CODE_RE = /^RP-?([0-9A-F]{8})-?([0-9A-F]{8})-?([0-9A-F]{8})-?([0-9A-F]{8})$/u;
const EXPIRY_FMT = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});

export function isTemporaryAccount(account) {
  return Boolean(account?.temporaryAccess && typeof account.temporaryAccess === 'object');
}

export function isDemoAdmin(account) {
  return account?.temporaryAccess?.role === 'demo_admin';
}

export function isRegularAdmin(account) {
  return account?.role === 'admin' && !isTemporaryAccount(account);
}

export function adminConsoleCrossEntry(account, config) {
  if (!config?.adminUrl) return null;
  if (isRegularAdmin(account)) return { label: '管理后台', href: config.adminUrl, icon: 'console' };
  if (isDemoAdmin(account)) return { label: '打开演示管理台', href: config.adminUrl };
  return null;
}

export function isSameSessionIdentity(prev, next) {
  if (!prev || !next) return false;
  return prev.id === next.id
    && (prev.email ?? null) === (next.email ?? null)
    && (prev.role ?? null) === (next.role ?? null)
    && Boolean(prev.mustChangePassword) === Boolean(next.mustChangePassword)
    && Boolean(prev.temporaryAccess) === Boolean(next.temporaryAccess)
    && (prev.temporaryAccess?.id ?? null) === (next.temporaryAccess?.id ?? null)
    && (prev.temporaryAccess?.role ?? null) === (next.temporaryAccess?.role ?? null);
}

export function temporaryRoleLabel(role) {
  if (role === 'demo_admin') return '演示管理员';
  if (role === 'user') return '普通访客';
  return role || '临时访客';
}

export function temporaryBadgeLabel(account) {
  if (!isTemporaryAccount(account)) return '';
  return account.temporaryAccess.role === 'demo_admin' ? '演示管理员' : '临时访客';
}

export function normalizeTemporaryPassInput(value) {
  if (typeof value !== 'string' || value.length > 64) return null;
  const trimmed = value.trim().toUpperCase();
  const match = PASS_CODE_RE.exec(trimmed);
  return match ? `RP-${match[1]}-${match[2]}-${match[3]}-${match[4]}` : null;
}

export function validatePassCodeInput(value) {
  if (typeof value !== 'string' || !value.trim()) return '请输入临时通行证';
  return normalizeTemporaryPassInput(value) ? '' : PASS_CODE_RULE;
}

export function isTemporaryAuthCode(code) {
  return typeof code === 'string' && TEMPORARY_AUTH_CODES.has(code);
}

export function isTemporaryAuthError(err) {
  return Boolean(err && isTemporaryAuthCode(err.code));
}

export function authErrorReason(err, fallback = '登录会话已过期，请重新登录。') {
  const msg = typeof err?.message === 'string' ? err.message.trim() : '';
  if (msg && isTemporaryAuthError(err)) return msg;
  return fallback;
}

export function formatExpiryShort(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.valueOf())) return '';
  return EXPIRY_FMT.format(date);
}

export function temporaryExpiryState(account, nowMs = Date.now()) {
  const iso = account?.temporaryAccess?.expiresAt;
  if (!iso) {
    return {
      active: false, warning: false, expired: false, remainingMs: null, minutesLeft: null,
      shortExpiry: '', warningText: '',
    };
  }
  const expiresMs = Date.parse(iso);
  if (!Number.isFinite(expiresMs)) {
    return {
      active: true, warning: false, expired: false, remainingMs: null, minutesLeft: null,
      shortExpiry: '', warningText: '',
    };
  }
  const remainingMs = expiresMs - nowMs;
  const expired = remainingMs <= 0;
  const warning = !expired && remainingMs <= TEMP_WARNING_WINDOW_MS;
  const minutesLeft = expired ? 0 : Math.max(1, Math.ceil(remainingMs / 60000));
  const warningText = warning ? `临时访问将于 ${minutesLeft} 分钟后到期` : '';
  return {
    active: true,
    warning,
    expired,
    remainingMs,
    minutesLeft,
    shortExpiry: formatExpiryShort(iso),
    warningText,
  };
}

export function createTemporarySessionMonitor({
  getAccount,
  fetchSession,
  onRefresh,
  onIdentityChange,
  onExpired,
  onTick,
  refreshMs = TEMP_REFRESH_INTERVAL_MS,
  tickMs = TEMP_TICK_INTERVAL_MS,
}) {
  let refreshTimer = null;
  let tickTimer = null;
  let running = false;
  let inflight = false;
  let epoch = 0;

  async function probe() {
    const expected = getAccount();
    if (!running || inflight || !isTemporaryAccount(expected)) return;
    const myEpoch = epoch;
    inflight = true;
    try {
      const fresh = await fetchSession();
      if (!running || myEpoch !== epoch) return;
      if (!isSameSessionIdentity(expected, fresh) || !isSameSessionIdentity(getAccount(), fresh)) {
        stop();
        onIdentityChange?.(fresh);
        return;
      }
      onRefresh?.(fresh);
    } catch (err) {
      if (!running || myEpoch !== epoch) return;
      if (err?.status === 401) {
        stop();
        onExpired?.(err);
      }
    } finally {
      if (myEpoch === epoch) inflight = false;
    }
  }

  function handleVisibility() {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      probe();
    }
  }

  function stop() {
    running = false;
    inflight = false;
    epoch += 1;
    clearInterval(refreshTimer);
    clearInterval(tickTimer);
    refreshTimer = null;
    tickTimer = null;
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibility);
    }
  }

  function start() {
    stop();
    if (!isTemporaryAccount(getAccount())) return;
    running = true;
    epoch += 1;
    tickTimer = setInterval(() => {
      if (!running || !isTemporaryAccount(getAccount())) return stop();
      const nowMs = Date.now();
      onTick?.(nowMs);
      const state = temporaryExpiryState(getAccount(), nowMs);
      if (state.expired) probe();
    }, tickMs);
    refreshTimer = setInterval(probe, refreshMs);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibility);
    }
  }

  return { start, stop, probe };
}
