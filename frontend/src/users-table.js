import { button, element as el } from './ui.js';
import { enhanceSelect, icon } from './select.js';
import { USER_LIST_PAGE_SIZES } from './admin-users-api.js';
import {
  LOGIN_LABELS, LOGIN_PRESETS, SORT_OPTIONS, formatBeijingTimestamp,
  roleText, statusText, validIsoDate,
} from './users-format.js';

export { formatBeijingTimestamp, roleText, statusText, validIsoDate };
export { createRowMenuController } from './users-menu.js';

export function buildStatusTag(status) {
  return el('span', statusText(status), status === 'disabled' ? 'tag tag-disabled' : 'tag active');
}

export function buildPresenceSummary(item) {
  const count = Number.isInteger(item?.sessionCount) && item.sessionCount > 0 ? item.sessionCount : 0;
  const online = item?.online === true;
  const badge = el('span', online ? '在线' : '离线', online ? 'presence-tag is-online' : 'presence-tag is-offline');
  const sessions = el('span', count > 0 ? `${count} 个会话` : '无有效会话', count > 0 ? 'presence-sessions has-sessions' : 'presence-sessions');
  return { badge, sessions, count, online };
}

export function hasActiveFilters(filters) {
  return Boolean(
    filters.q
    || filters.role
    || filters.status
    || (filters.login && (filters.login !== 'custom' || (filters.from && filters.to))),
  );
}

function countPanelFilters(filters) {
  let count = 0;
  if (filters.role) count += 1;
  if (filters.status) count += 1;
  if (filters.login && (filters.login !== 'custom' || (filters.from && filters.to))) count += 1;
  return count;
}

function makeSelect(name, label, options, value) {
  const select = el('select');
  select.name = name;
  select.setAttribute('aria-label', label);
  for (const [val, text] of options) {
    const opt = el('option', text);
    opt.value = val;
    select.append(opt);
  }
  select.value = value;
  return select;
}

function loginChipText(filters) {
  if (filters.login === 'custom') return `${filters.from} 至 ${filters.to}`;
  return LOGIN_LABELS[filters.login] || filters.login;
}

function buildActiveChips(filters, { onRemove, onReset }) {
  const bar = el('div', null, 'accounts-chips');
  bar.setAttribute('role', 'region');
  bar.setAttribute('aria-label', '已生效的筛选条件');
  const chips = [];
  if (filters.q) chips.push(['q', `邮箱：${filters.q}`]);
  if (filters.role) chips.push(['role', `角色：${roleText(filters.role)}`]);
  if (filters.status) chips.push(['status', `状态：${statusText(filters.status)}`]);
  if (filters.login && (filters.login !== 'custom' || (filters.from && filters.to))) {
    chips.push(['login', `登录：${loginChipText(filters)}`]);
  }
  if (!chips.length) {
    bar.hidden = true;
    return bar;
  }
  for (const [key, text] of chips) {
    const chip = el('span', null, 'accounts-chip');
    chip.dataset.filterKey = key;
    const removeBtn = button('×', () => onRemove(key), 'accounts-chip-remove');
    removeBtn.setAttribute('aria-label', `移除筛选：${text}`);
    chip.append(el('span', text, 'accounts-chip-label'), removeBtn);
    bar.append(chip);
  }
  const resetBtn = button('重置筛选', onReset, 'quiet accounts-reset-btn');
  resetBtn.dataset.action = 'reset-filters';
  bar.append(resetBtn);
  return bar;
}

function buildCustomDateRow(initial, onApply) {
  const row = el('div', null, 'accounts-custom-dates');
  row.hidden = initial.login !== 'custom';
  const fromInput = el('input');
  Object.assign(fromInput, { type: 'date', name: 'from', id: 'accounts-login-from', value: initial.from || '' });
  const toInput = el('input');
  Object.assign(toInput, { type: 'date', name: 'to', id: 'accounts-login-to', value: initial.to || '' });
  const fromLabel = el('label', '开始日期', 'accounts-date-field');
  fromLabel.append(fromInput);
  const toLabel = el('label', '结束日期', 'accounts-date-field');
  toLabel.append(toInput);
  const dateErr = el('p', '', 'field-error accounts-date-error');
  dateErr.setAttribute('role', 'alert');
  const clearErr = () => {
    dateErr.textContent = '';
    fromInput.removeAttribute('aria-invalid');
    toInput.removeAttribute('aria-invalid');
  };
  const apply = () => {
    clearErr();
    const from = fromInput.value.trim();
    const to = toInput.value.trim();
    if (!validIsoDate(from)) {
      dateErr.textContent = '请选择有效的开始日期。';
      fromInput.setAttribute('aria-invalid', 'true');
      return fromInput.focus();
    }
    if (!validIsoDate(to)) {
      dateErr.textContent = '请选择有效的结束日期。';
      toInput.setAttribute('aria-invalid', 'true');
      return toInput.focus();
    }
    if (from > to) {
      dateErr.textContent = '开始日期不能晚于结束日期。';
      toInput.setAttribute('aria-invalid', 'true');
      return toInput.focus();
    }
    onApply(from, to);
  };
  const applyBtn = button('应用日期', apply, 'secondary accounts-date-apply');
  applyBtn.dataset.action = 'apply-login-dates';
  const onEnter = event => { if (event.key === 'Enter') { event.preventDefault(); apply(); } };
  fromInput.addEventListener('input', clearErr);
  toInput.addEventListener('input', clearErr);
  fromInput.addEventListener('keydown', onEnter);
  toInput.addEventListener('keydown', onEnter);
  row.append(fromLabel, toLabel, applyBtn, el('small', '按北京时间自然日（含首尾）', 'accounts-date-hint'), dateErr);
  return { row, fromInput, toInput, clearErr, apply };
}

function buildSearchField(initialQuery, { onDebounced, onEnter, onImmediateClear }) {
  const wrap = el('div', null, 'accounts-search-wrap');
  const search = el('input');
  Object.assign(search, {
    id: 'accounts-search', type: 'search', name: 'q', maxLength: 254,
    placeholder: '按邮箱搜索…', value: initialQuery || '',
  });
  search.setAttribute('aria-label', '按邮箱搜索');
  const clearBtn = button('×', () => {
    search.value = '';
    syncClear();
    onImmediateClear();
    search.focus();
  }, 'accounts-search-clear');
  clearBtn.setAttribute('aria-label', '清空搜索词');
  clearBtn.hidden = !search.value;
  const syncClear = () => { clearBtn.hidden = !search.value; };
  search.addEventListener('input', () => { syncClear(); onDebounced(search.value.trim()); });
  search.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      if (event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      onEnter(search.value.trim());
    } else if (event.key === 'Escape' && search.value) {
      event.preventDefault();
      search.value = '';
      syncClear();
      onImmediateClear();
    }
  });
  wrap.append(search, clearBtn);
  return { wrap, search, syncClear };
}

function syncSelectDisplay(select, value) {
  select.value = value;
  const valEl = select.parentElement?.querySelector('.select-value');
  const selected = select.selectedOptions[0] ?? select.options[0];
  if (valEl && selected) valEl.textContent = selected.textContent;
}

function buildFilterControls(initial, { emitChange, customDates, setCustomDraft }) {
  const roleSelect = makeSelect('role', '按角色筛选', [
    ['', '全部角色'], ['admin', '管理员'], ['user', '普通用户'],
  ], initial.role || '');
  const statusSelect = makeSelect('status', '按状态筛选', [
    ['', '全部状态'], ['active', '已启用'], ['disabled', '已停用'],
  ], initial.status || '');
  const loginSelect = makeSelect('login', '按最近登录时间筛选', LOGIN_PRESETS, initial.login || '');

  roleSelect.addEventListener('change', () => emitChange({ role: roleSelect.value }));
  statusSelect.addEventListener('change', () => emitChange({ status: statusSelect.value }));
  loginSelect.addEventListener('change', () => {
    customDates.clearErr();
    const next = loginSelect.value;
    setCustomDraft(next === 'custom');
    customDates.row.hidden = next !== 'custom';
    if (next === 'custom') {
      const from = customDates.fromInput.value;
      const to = customDates.toInput.value;
      if (validIsoDate(from) && validIsoDate(to) && from <= to) emitChange({ login: 'custom', from, to });
      else customDates.fromInput.focus();
      return;
    }
    customDates.fromInput.value = '';
    customDates.toInput.value = '';
    emitChange({ login: next, from: '', to: '' });
  });

  const panel = el('div', null, 'accounts-filter-panel');
  panel.id = 'accounts-filter-panel';
  panel.dataset.open = 'false';
  const selectsRow = el('div', null, 'accounts-filter-selects');
  selectsRow.append(enhanceSelect(roleSelect), enhanceSelect(statusSelect), enhanceSelect(loginSelect));
  panel.append(selectsRow, customDates.row);
  return { panel, roleSelect, statusSelect, loginSelect };
}

function buildNarrowBar(initial, panel, onSortSelect) {
  let panelOpen = false;
  const filterToggle = button('', () => {
    panelOpen = !panelOpen;
    panel.dataset.open = String(panelOpen);
    filterToggle.setAttribute('aria-expanded', String(panelOpen));
  }, 'secondary accounts-filter-toggle');
  filterToggle.dataset.action = 'toggle-filter-panel';
  filterToggle.setAttribute('aria-expanded', 'false');
  filterToggle.setAttribute('aria-controls', panel.id);
  const toggleLabel = el('span', '筛选');
  filterToggle.append(toggleLabel, icon('M4 6l4 4 4-4', 'accounts-more-chevron', 13));

  const narrowSort = el('div', null, 'accounts-narrow-sort');
  const sortSelect = makeSelect('narrowSort', '排序方式', SORT_OPTIONS, `${initial.sort}:${initial.order}`);
  sortSelect.addEventListener('change', () => {
    const [sort, order] = sortSelect.value.split(':');
    if (sort && order) onSortSelect(sort, order);
  });
  narrowSort.append(el('span', '排序', 'accounts-narrow-sort-label'), enhanceSelect(sortSelect));
  return { filterToggle, toggleLabel, narrowSort, sortSelect };
}

export function createAccountsFilterBar(initial, { onChange, onSortSelect, onReset, debounceMs = 300 }) {
  const wrap = el('div', null, 'accounts-filter-area');
  const form = el('form', null, 'accounts-filters');
  form.noValidate = true;
  let timer = null;
  let customDraft = initial.login === 'custom';
  const cancelDebounce = () => clearTimeout(timer);
  const emitChange = patch => {
    cancelDebounce();
    const merged = Object.hasOwn(patch, 'q') ? patch : { q: searchField.search.value.trim(), ...patch };
    onChange(merged);
  };

  const searchField = buildSearchField(initial.q, {
    onDebounced: q => { cancelDebounce(); timer = setTimeout(() => onChange({ q }), debounceMs); },
    onEnter: q => emitChange({ q }),
    onImmediateClear: () => emitChange({ q: '' }),
  });
  const customDates = buildCustomDateRow(initial, (from, to) => {
    customDraft = true;
    emitChange({ login: 'custom', from, to });
  });
  const controls = buildFilterControls(initial, { emitChange, customDates, setCustomDraft: v => { customDraft = v; } });
  const narrow = buildNarrowBar(initial, controls.panel, onSortSelect);

  const searchRow = el('div', null, 'accounts-search-row');
  searchRow.append(searchField.wrap, narrow.filterToggle);
  form.addEventListener('submit', event => { event.preventDefault(); emitChange({ q: searchField.search.value.trim() }); });
  form.append(searchRow, narrow.narrowSort, controls.panel);
  const chipsHost = el('div', null, 'accounts-chips-host');
  wrap.append(form, chipsHost);

  const removeChip = key => {
    if (key === 'q') return emitChange({ q: '' });
    if (key === 'role') return emitChange({ role: '' });
    if (key === 'status') return emitChange({ status: '' });
    if (key === 'login') {
      customDraft = false;
      return emitChange({ login: '', from: '', to: '' });
    }
  };
  const resetAll = () => {
    cancelDebounce();
    customDraft = false;
    onReset();
  };

  return {
    node: wrap,
    cancelDebounce,
    clearCustomDraft() { customDraft = false; },
    syncValuesSilently(filters, { forceReset = false } = {}) {
      if (forceReset) {
        cancelDebounce();
        customDraft = false;
      }
      if (forceReset || document.activeElement !== searchField.search) {
        searchField.search.value = filters.q || '';
        searchField.syncClear();
      }
      syncSelectDisplay(controls.roleSelect, filters.role || '');
      syncSelectDisplay(controls.statusSelect, filters.status || '');
      const keepDraft = !forceReset && customDraft && !filters.login;
      syncSelectDisplay(controls.loginSelect, keepDraft ? 'custom' : (filters.login || ''));
      syncSelectDisplay(narrow.sortSelect, `${filters.sort || 'lastLoginAt'}:${filters.order || 'desc'}`);
      const count = countPanelFilters(filters);
      narrow.toggleLabel.textContent = count ? `筛选 (${count})` : '筛选';
      customDates.row.hidden = !(keepDraft || filters.login === 'custom');
      if (!keepDraft) {
        customDates.fromInput.value = filters.from || '';
        customDates.toInput.value = filters.to || '';
        customDates.clearErr();
      }
      chipsHost.replaceChildren(buildActiveChips(filters, { onRemove: removeChip, onReset: resetAll }));
    },
  };
}

function sortArrowIcon(active, order) {
  if (!active) return icon('M5 6.5 8 3.5 11 6.5M5 9.5 8 12.5 11 9.5', 'accounts-sort-icon is-idle', 14);
  const path = order === 'asc' ? 'M4.5 10 8 6.5 11.5 10' : 'M4.5 6 8 9.5 11.5 6';
  return icon(path, 'accounts-sort-icon is-active', 14);
}

function buildSortHeader(key, label, sort, order, disabled, onSort) {
  const th = el('th');
  th.scope = 'col';
  const active = sort === key;
  th.setAttribute('aria-sort', active ? (order === 'asc' ? 'ascending' : 'descending') : 'none');
  const btn = button('', () => onSort(key), active ? 'accounts-sort-btn is-active' : 'accounts-sort-btn');
  btn.dataset.sortKey = key;
  btn.disabled = Boolean(disabled);
  btn.append(el('span', label), sortArrowIcon(active, order));
  th.append(btn);
  return th;
}

function buildEmailCell(item, { isSelf, copiedId, disabled, handlers }) {
  const emailCell = el('td', null, 'accounts-email-cell');
  const emailWrap = el('div', null, 'accounts-email-wrap');
  const emailMain = el('div', null, 'accounts-email-main');

  const emailBtn = button('', event => handlers.onHistory(item, event.currentTarget), 'accounts-email-btn');
  emailBtn.dataset.action = 'history';
  emailBtn.dataset.historyTrigger = 'email';
  emailBtn.dataset.userId = item.id;
  emailBtn.disabled = Boolean(disabled);
  emailBtn.setAttribute('aria-label', `查看 ${item.email} 的历史记录`);
  emailBtn.append(el('strong', item.email || '—', 'accounts-email-text'));
  emailMain.append(emailBtn);
  if (isSelf) emailMain.append(el('span', '当前账号', 'accounts-self-badge'));

  const isCopied = copiedId === item.id;
  const copyBtn = button('', () => handlers.onCopyEmail(item), isCopied ? 'quiet accounts-copy-btn is-copied' : 'quiet accounts-copy-btn');
  copyBtn.dataset.action = 'copy-email';
  copyBtn.dataset.userId = item.id;
  copyBtn.disabled = Boolean(disabled);
  copyBtn.setAttribute('aria-label', isCopied ? `已复制邮箱 ${item.email}` : `复制邮箱 ${item.email}`);
  copyBtn.title = isCopied ? '已复制' : '复制邮箱';
  copyBtn.append(
    icon(isCopied ? 'M3.5 8.5 6.5 11.5 12.5 5' : 'M5.5 5.5h7v8h-7zM3.5 10.5V3.5h7', 'accounts-copy-icon', 14),
    el('span', isCopied ? '已复制' : '复制', 'accounts-copy-label'),
  );
  emailWrap.append(emailMain, copyBtn);
  emailCell.append(emailWrap);
  return emailCell;
}

function buildPresenceCell(item) {
  const cell = el('td', null, 'accounts-presence-cell');
  const { badge, sessions } = buildPresenceSummary(item);
  const top = el('div', null, 'accounts-presence-top');
  top.append(badge, sessions);
  cell.append(top);
  if (item.lastActiveAt) {
    const activeFmt = formatBeijingTimestamp(item.lastActiveAt, { emptyText: '' });
    const timeEl = el('time', `活跃 ${activeFmt.text}`, 'user-last-active');
    timeEl.dateTime = item.lastActiveAt;
    timeEl.title = `最近活跃：${activeFmt.tooltip}`;
    cell.append(timeEl);
  }
  return cell;
}

function buildActionsCell(item, { isSelf, disabled, handlers, menuCtrl }) {
  const actionsCell = el('td', null, 'accounts-actions-cell');
  const desktopGroup = el('div', null, 'accounts-row-actions is-desktop');
  const roleBtn = button(
    item.role === 'admin' ? '改为普通用户' : '设为管理员',
    event => handlers.onRole(item, event.currentTarget),
    'quiet accounts-row-btn',
  );
  roleBtn.dataset.action = 'role';
  roleBtn.dataset.userId = item.id;
  roleBtn.disabled = Boolean(disabled);

  const historyBtn = button('历史', event => handlers.onHistory(item, event.currentTarget), 'quiet accounts-row-btn');
  historyBtn.dataset.action = 'history';
  historyBtn.dataset.userId = item.id;
  historyBtn.disabled = Boolean(disabled);
  historyBtn.setAttribute('aria-label', `查看 ${item.email} 的历史记录`);

  const moreBtn = button('', event => menuCtrl.open(event.currentTarget, item, handlers, { isSelf }), 'quiet accounts-row-btn accounts-more-btn');
  moreBtn.dataset.action = 'more';
  moreBtn.dataset.userId = item.id;
  moreBtn.disabled = Boolean(disabled);
  moreBtn.setAttribute('aria-haspopup', 'menu');
  moreBtn.setAttribute('aria-expanded', 'false');
  moreBtn.setAttribute('aria-label', `更多操作：${item.email}`);
  moreBtn.append(el('span', '更多'), icon('M4 6l4 4 4-4', 'accounts-more-chevron', 13));
  desktopGroup.append(roleBtn, historyBtn, moreBtn);

  const narrowGroup = el('div', null, 'accounts-row-actions is-narrow');
  const narrowMenuBtn = button(
    '',
    event => menuCtrl.open(event.currentTarget, item, handlers, { full: true, isSelf }),
    'secondary accounts-row-btn accounts-narrow-menu-btn',
  );
  narrowMenuBtn.dataset.action = 'narrow-actions';
  narrowMenuBtn.dataset.userId = item.id;
  narrowMenuBtn.disabled = Boolean(disabled);
  narrowMenuBtn.setAttribute('aria-haspopup', 'menu');
  narrowMenuBtn.setAttribute('aria-expanded', 'false');
  narrowMenuBtn.setAttribute('aria-label', `操作：${item.email}`);
  narrowMenuBtn.append(el('span', '操作'), icon('M4 6l4 4 4-4', 'accounts-more-chevron', 13));
  narrowGroup.append(narrowMenuBtn);

  actionsCell.append(desktopGroup, narrowGroup);
  return actionsCell;
}

function buildAccountRow(item, { currentAccountId, copiedId, disabled, handlers, menuCtrl }) {
  const tr = el('tr');
  tr.dataset.userId = item.id;
  const isSelf = Boolean(currentAccountId && item.id === currentAccountId);
  if (isSelf) tr.classList.add('is-self');

  const roleCell = el('td', null, 'accounts-role-cell');
  roleCell.append(el('span', roleText(item.role), item.role === 'admin' ? 'user-role is-admin' : 'user-role'));

  const statusCell = el('td', null, 'accounts-status-cell');
  statusCell.append(buildStatusTag(item.status));

  const loginCell = el('td', null, 'accounts-login-cell');
  const loginFmt = formatBeijingTimestamp(item.lastLoginAt);
  const loginNode = item.lastLoginAt
    ? el('time', loginFmt.text, 'user-last-login')
    : el('span', loginFmt.text, 'user-last-login is-empty');
  if (item.lastLoginAt) {
    loginNode.dateTime = item.lastLoginAt;
    loginNode.title = loginFmt.tooltip;
  }
  loginCell.append(loginNode);

  tr.append(
    buildEmailCell(item, { isSelf, copiedId, disabled, handlers }),
    roleCell,
    statusCell,
    buildPresenceCell(item),
    loginCell,
    buildActionsCell(item, { isSelf, disabled, handlers, menuCtrl }),
  );
  return tr;
}

export function buildAccountsTable({ list, currentAccountId, sort, order, copiedId, disabled = false, handlers, menuCtrl }) {
  menuCtrl.close();
  const table = el('table', null, 'accounts-table');
  table.setAttribute('aria-labelledby', 'users-list-title');
  const thead = table.createTHead();
  const headRow = thead.insertRow();
  const presenceTh = el('th', '在线与会话', 'accounts-presence-col');
  presenceTh.scope = 'col';
  headRow.append(
    buildSortHeader('email', '电子邮箱', sort, order, disabled, handlers.onSort),
    buildSortHeader('role', '角色', sort, order, disabled, handlers.onSort),
    buildSortHeader('status', '状态', sort, order, disabled, handlers.onSort),
    presenceTh,
    buildSortHeader('lastLoginAt', '最近登录', sort, order, disabled, handlers.onSort),
  );
  const actionsTh = el('th', '操作', 'accounts-actions-col');
  actionsTh.scope = 'col';
  headRow.append(actionsTh);
  const tbody = table.createTBody();
  for (const item of list) {
    tbody.append(buildAccountRow(item, { currentAccountId, copiedId, disabled, handlers, menuCtrl }));
  }
  return table;
}

export function buildAccountsPagination({ page, pageSize, total, loading, onPage, onPageSize }) {
  const nav = el('nav', null, 'accounts-pagination');
  nav.setAttribute('aria-label', '账号列表分页');
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const start = total ? (page - 1) * pageSize + 1 : 0;
  const end = total ? Math.min(total, page * pageSize) : 0;

  const summary = el('span', total ? `显示第 ${start}–${end} 条，共 ${total} 条` : '共 0 条', 'accounts-page-summary');
  const controls = el('div', null, 'accounts-page-controls');
  const sizeSelect = makeSelect(
    'pageSize',
    '每页显示条数',
    USER_LIST_PAGE_SIZES.map(size => [String(size), `每页 ${size} 条`]),
    String(pageSize),
  );
  sizeSelect.disabled = loading;
  sizeSelect.addEventListener('change', () => onPageSize(Number(sizeSelect.value)));

  const prevBtn = button('上一页', () => onPage(page - 1), 'secondary accounts-page-btn');
  prevBtn.dataset.action = 'prev-page';
  prevBtn.disabled = loading || page <= 1;

  const pageLabel = el('span', `第 ${page} / ${totalPages} 页`, 'accounts-page-indicator');
  pageLabel.setAttribute('aria-current', 'page');

  const nextBtn = button('下一页', () => onPage(page + 1), 'secondary accounts-page-btn');
  nextBtn.dataset.action = 'next-page';
  nextBtn.disabled = loading || page >= totalPages;

  controls.append(enhanceSelect(sizeSelect), prevBtn, pageLabel, nextBtn);
  nav.append(summary, controls);
  return nav;
}
