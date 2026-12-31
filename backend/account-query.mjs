import { problem } from './http-errors.mjs';

const changes = ['account_created', 'role_changed', 'account_disabled', 'account_enabled', 'password_reset', 'sessions_revoked'];
const logins = ['login_success', 'login_failed'];
const groups = { changes, login: logins, all: [...changes, ...logins] };
const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' });

function invalid(field) {
  throw problem(422, '账号查询条件无效。', { field });
}

function parameters(query, allowed) {
  const values = Object.fromEntries(query);
  if (Object.keys(values).length !== query.size || Object.keys(values).some(key => !allowed.includes(key))) {
    invalid('query');
  }
  return values;
}

function dateRange({ from, to }) {
  for (const [field, value] of Object.entries({ from, to })) {
    if (value === undefined) continue;
    if (!/^[1-9]\d{3}-\d{2}-\d{2}$/u.test(value) || !Number.isFinite(Date.parse(value)) ||
        new Date(value).toISOString().slice(0, 10) !== value) invalid(field);
  }
  if (from && to && from > to) invalid('to');
  return { from, to };
}

function loginRange(params) {
  const { login, from, to } = params;
  if (login === 'custom') {
    if (!from || !to) invalid('login');
    return dateRange(params);
  }
  if (from !== undefined || to !== undefined) invalid('login');
  if (login === undefined || login === 'never') return { never: login === 'never' };
  const days = { today: 1, '7d': 7, '30d': 30, '90d': 90, older30d: 30, older90d: 90 };
  if (!Object.hasOwn(days, login)) invalid('login');
  const end = today.format(Date.now());
  const ago = n => new Date(Date.parse(end) - n * 86400000).toISOString().slice(0, 10);
  return login.startsWith('older') ? { to: ago(days[login]) } : { from: ago(days[login] - 1), to: end };
}

export function accountQuery(query) {
  const params = parameters(query, ['q', 'role', 'status', 'login', 'from', 'to', 'page', 'pageSize', 'sort', 'order']);
  const { q = '', role, status, page = '1', pageSize = '20', sort = 'lastLoginAt', order = 'desc' } = params;
  if (q.length > 254 || /[\x00-\x1f\x7f]/u.test(q)) invalid('q');
  if (role !== undefined && !['admin', 'user'].includes(role)) invalid('role');
  if (status !== undefined && !['active', 'disabled'].includes(status)) invalid('status');
  if (!/^[1-9]\d{0,8}$/u.test(page)) invalid('page');
  if (!['20', '50', '100'].includes(pageSize)) invalid('pageSize');
  if (!['email', 'role', 'status', 'lastLoginAt'].includes(sort)) invalid('sort');
  if (!['asc', 'desc'].includes(order)) invalid('order');
  return { q: q.trim().toLowerCase(), role, status, page: Number(page), pageSize: Number(pageSize), sort, order, ...loginRange(params) };
}

export function eventQuery(query) {
  const params = parameters(query, ['group', 'kind', 'from', 'to', 'limit', 'before']);
  const { group = 'all', kind } = params;
  if (!Object.hasOwn(groups, group)) invalid('group');
  if (kind !== undefined && !groups[group].includes(kind)) invalid('kind');
  return { kinds: kind ? [kind] : groups[group], ...dateRange(params) };
}
