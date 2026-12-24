import { button, element as el, scrollRegion } from './ui.js';
import { enhanceSelect } from './select.js';
import { buildPassStatusTag, formatPassTime } from './admin-passes-detail.js';
import { temporaryRoleLabel } from './temporary-access.js';

export function buildPassTable(list, selectedId, onSelect) {
  const table = el('table', null, 'users-table passes-table');
  table.setAttribute('aria-labelledby', 'passes-list-title');
  table.innerHTML = '<thead><tr><th scope="col">名称与掩码</th><th scope="col">角色</th>'
    + '<th scope="col">状态</th><th scope="col">有效期 / 启用期限</th></tr></thead>';
  const tbody = table.createTBody();
  for (const item of list) {
    const tr = tbody.insertRow();
    tr.dataset.passId = item.id;
    const choose = button('', () => onSelect(item.id), 'user-select pass-select');
    choose.dataset.passId = item.id;
    choose.setAttribute('aria-pressed', String(item.id === selectedId));
    const titleBox = el('span', null, 'pass-row-title');
    titleBox.append(
      el('strong', item.name || '未命名通行证', 'user-email'),
      el('small', item.maskedCode || '—', 'mono pass-row-mask'),
    );
    choose.append(titleBox);
    const nameCell = el('td');
    nameCell.append(choose);
    const roleCell = el('td', temporaryRoleLabel(item.role),
      item.role === 'demo_admin' ? 'user-role is-admin' : 'user-role');
    const statusCell = el('td');
    statusCell.append(buildPassStatusTag(item.status));
    const timeIso = item.expiresAt || item.activationDeadline;
    const timePrefix = item.expiresAt ? '' : '启用至 ';
    const timeCell = el('td', null, 'user-login-cell');
    const timeNode = timeIso
      ? el('time', `${timePrefix}${formatPassTime(timeIso)}`, 'user-last-login')
      : el('span', '—', 'user-last-login is-empty');
    if (timeIso) timeNode.dateTime = timeIso;
    timeCell.append(timeNode);
    tr.append(nameCell, roleCell, statusCell, timeCell);
  }
  return table;
}

export function buildPassFilterBar(filters, { onSubmit, onReset }) {
  const form = el('form', null, 'passes-filters');
  const search = el('input');
  search.type = 'search';
  search.name = 'q';
  search.maxLength = 60;
  search.value = filters.q;
  search.placeholder = '名称、备注或末四位';
  search.setAttribute('aria-label', '搜索通行证');

  const roleSelect = el('select');
  roleSelect.name = 'role';
  roleSelect.setAttribute('aria-label', '按访客角色筛选');
  for (const [val, text] of [['', '全部角色'], ['user', '普通访客'], ['demo_admin', '演示管理员']]) {
    const opt = el('option', text);
    opt.value = val;
    roleSelect.append(opt);
  }
  roleSelect.value = filters.role;

  const statusSelect = el('select');
  statusSelect.name = 'status';
  statusSelect.setAttribute('aria-label', '按通行证状态筛选');
  for (const [val, text] of [
    ['', '全部状态'], ['pending', '待启用'], ['active', '生效中'], ['expired', '已到期'], ['revoked', '已撤销'],
  ]) {
    const opt = el('option', text);
    opt.value = val;
    statusSelect.append(opt);
  }
  statusSelect.value = filters.status;

  const submitBtn = el('button', '筛选', 'secondary');
  submitBtn.type = 'submit';
  const resetBtn = button('清除', onReset, 'quiet');
  resetBtn.hidden = !(filters.q || filters.role || filters.status);

  const syncReset = () => {
    resetBtn.hidden = !(search.value.trim() || roleSelect.value || statusSelect.value);
  };
  const apply = () => {
    syncReset();
    onSubmit({ q: search.value.trim(), role: roleSelect.value, status: statusSelect.value });
  };
  form.addEventListener('submit', event => { event.preventDefault(); apply(); });
  roleSelect.addEventListener('change', apply);
  statusSelect.addEventListener('change', apply);
  search.addEventListener('input', syncReset);

  form.append(search, enhanceSelect(roleSelect), enhanceSelect(statusSelect), submitBtn, resetBtn);
  return {
    form,
    reset() {
      search.value = '';
      roleSelect.value = '';
      statusSelect.value = '';
      roleSelect.dispatchEvent(new Event('change'));
      statusSelect.dispatchEvent(new Event('change'));
      syncReset();
    },
  };
}

export function buildPassListSummary(list, filters) {
  const active = list.filter(item => item.status === 'active').length;
  const pending = list.filter(item => item.status === 'pending').length;
  const hasFilter = Boolean(filters.q || filters.role || filters.status);
  const base = `生效中 ${active} · 待启用 ${pending}`;
  return hasFilter ? `已筛选 · ${base}` : base;
}

export function renderPassListBody(bodyEl, state, {
  onSelect, onRetry, onLoadMore, onIssue, onClearFilters, preserveScroll = false,
}) {
  const { scrollTop, scrollLeft } = bodyEl;
  const finish = (...nodes) => {
    bodyEl.replaceChildren(...nodes);
    if (preserveScroll) {
      bodyEl.scrollTop = scrollTop;
      bodyEl.scrollLeft = scrollLeft;
    }
  };
  if (state.listStatus === 'loading') {
    bodyEl.setAttribute('aria-busy', 'true');
    const wrap = el('div', null, 'user-events-loading');
    const msg = el('p', '正在加载临时通行证…', 'user-events-status');
    msg.setAttribute('role', 'status');
    const skel = el('div', null, 'model-loading-skeleton');
    skel.setAttribute('aria-hidden', 'true');
    skel.innerHTML = '<div class="model-skeleton-bar model-skeleton-input"></div>'
      + '<div class="model-skeleton-bar model-skeleton-short"></div>';
    wrap.append(msg, skel);
    return finish(wrap);
  }
  bodyEl.removeAttribute('aria-busy');
  if (state.listStatus === 'error' || state.listStatus === 'forbidden') {
    const box = el('div', null, 'empty-state');
    const alert = el('p', state.listError, 'admin-state-error');
    alert.setAttribute('role', 'alert');
    box.append(el('h3', state.listStatus === 'forbidden' ? '无权管理临时通行证' : '无法加载通行证列表'), alert);
    if (state.listStatus === 'error') box.append(button('重试', onRetry, 'primary'));
    return finish(box);
  }
  if (!state.list.length) {
    const filtered = Boolean(state.filters.q || state.filters.role || state.filters.status);
    const empty = el('div', null, 'empty-state');
    empty.append(
      el('h3', filtered ? '没有符合条件的通行证' : '暂无临时通行证'),
      el('p', filtered
        ? '请尝试调整搜索关键词或清除角色、状态筛选条件。'
        : '签发一张面试临时通行证后，访客无需注册邮箱或密码即可手动输入登录。'),
      filtered
        ? button('清除筛选', onClearFilters, 'secondary')
        : button('签发首张通行证', e => onIssue(e.currentTarget), 'primary'),
    );
    return finish(empty);
  }
  const tableWrap = scrollRegion('临时通行证列表', 'users-table-wrap');
  tableWrap.append(buildPassTable(state.list, state.selectedId, onSelect));
  const footer = el('div', null, 'user-events-footer');
  if (state.moreError) {
    const alert = el('p', state.moreError, 'admin-state-error');
    alert.setAttribute('role', 'alert');
    footer.append(alert, button('重试加载', onLoadMore, 'secondary'));
  } else if (state.nextOffset !== null) {
    const moreBtn = button(state.loadingMore ? '正在加载…' : '加载更多通行证', onLoadMore, 'secondary');
    moreBtn.disabled = state.loadingMore;
    moreBtn.dataset.action = 'load-more-passes';
    footer.append(moreBtn);
  }
  finish(tableWrap, ...(footer.childElementCount ? [footer] : []));
}
