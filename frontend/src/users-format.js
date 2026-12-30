export const ROLE_LABELS = { admin: '管理员', user: '普通用户' };
export const STATUS_LABELS = { active: '已启用', disabled: '已停用' };
export const LOGIN_PRESETS = [
  ['', '全部登录时间'],
  ['today', '今天'],
  ['7d', '近 7 天'],
  ['30d', '近 30 天'],
  ['90d', '近 90 天'],
  ['older30d', '超过 30 天未登录'],
  ['older90d', '超过 90 天未登录'],
  ['never', '从未登录'],
  ['custom', '自定义日期'],
];

export const LOGIN_LABELS = Object.fromEntries(LOGIN_PRESETS.filter(([key]) => key));

export const SORT_OPTIONS = [
  ['lastLoginAt:desc', '最近登录（从新到旧）'],
  ['lastLoginAt:asc', '最近登录（从旧到新）'],
  ['email:asc', '电子邮箱（A → Z）'],
  ['email:desc', '电子邮箱（Z → A）'],
  ['role:asc', '角色（管理员优先）'],
  ['role:desc', '角色（普通用户优先）'],
  ['status:asc', '状态（已启用优先）'],
  ['status:desc', '状态（已停用优先）'],
];

const BEIJING_TZ = 'Asia/Shanghai';
const DATE_RE = /^[1-9]\d{3}-\d{2}-\d{2}$/u;
const PARTS_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: BEIJING_TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

export const roleText = role => (Object.hasOwn(ROLE_LABELS, role) ? ROLE_LABELS[role] : (role || '未知'));
export const statusText = status => (Object.hasOwn(STATUS_LABELS, status) ? STATUS_LABELS[status] : (status || '未知'));

export function validIsoDate(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const ts = Date.parse(value);
  return Number.isFinite(ts) && new Date(ts).toISOString().slice(0, 10) === value;
}

function beijingParts(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.valueOf())) return null;
  const parts = {};
  for (const part of PARTS_FMT.formatToParts(date)) {
    if (part.type !== 'literal') parts[part.type] = part.value;
  }
  return parts;
}

function yesterdayBeijingKey(todayKey) {
  return new Date(Date.parse(`${todayKey}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
}

export function formatBeijingTimestamp(iso, { now = Date.now(), emptyText = '从未登录' } = {}) {
  if (!iso) return { text: emptyText, tooltip: '' };
  const target = beijingParts(iso);
  if (!target) return { text: String(iso), tooltip: String(iso) };
  const current = beijingParts(now);
  const targetDay = `${target.year}-${target.month}-${target.day}`;
  const todayDay = current ? `${current.year}-${current.month}-${current.day}` : '';
  const yesterdayDay = todayDay ? yesterdayBeijingKey(todayDay) : '';
  const hm = `${target.hour}:${target.minute}`;
  let text;
  if (targetDay === todayDay) text = `今天 ${hm}`;
  else if (targetDay === yesterdayDay) text = `昨天 ${hm}`;
  else if (current && target.year === current.year) text = `${target.month}-${target.day} ${hm}`;
  else text = `${targetDay} ${hm}`;
  const tooltip = `${targetDay} ${target.hour}:${target.minute}:${target.second}（北京时间）`;
  return { text, tooltip };
}
