import { api, button, element as el } from './ui.js';

const ROLE_LABELS = { admin: '管理员', user: '普通用户' };

const LOADING_HTML = `
  <h2></h2>
  <p class="model-loading-status" role="status"></p>
  <div class="model-loading-skeleton" aria-hidden="true">
    <div class="model-skeleton-bar model-skeleton-short"></div>
    <div class="model-skeleton-bar model-skeleton-input"></div>
    <div class="model-skeleton-card"></div>
  </div>`;

export function renderAdminLoading(heading, message) {
  const panel = el('section', null, 'panel model-loading admin-state-panel');
  panel.setAttribute('aria-busy', 'true');
  panel.innerHTML = LOADING_HTML;
  panel.querySelector('h2').textContent = heading;
  panel.querySelector('[role=status]').textContent = message;
  return panel;
}

export async function handleAdminLoadError(ui, error, { heading, forbiddenHeading }) {
  if (!ui.fresh()) return;
  if (error.status === 401) return ui.fail(error);
  if (error.status === 403) {
    await ui.fail(error);
    if (!ui.fresh()) return;
    const notice = document.querySelector('#notice');
    if (notice) notice.textContent = '';
  }
  const panel = el('section', null, 'panel empty-state admin-state-panel');
  const detail = el('p', error.message, 'admin-state-error');
  detail.setAttribute('role', 'alert');
  panel.append(
    el('h2', error.status === 403 ? forbiddenHeading : heading),
    detail,
    button('重试', () => ui.reload(), 'primary'),
  );
  ui.view.replaceChildren(panel);
}

function buildUsersTable(rows) {
  const table = el('table', null, 'users-table');
  table.innerHTML = '<thead><tr><th scope="col">电子邮箱</th><th scope="col">角色</th><th scope="col">账号编号</th></tr></thead>';
  const tbody = table.createTBody();
  for (const item of rows) {
    const tr = tbody.insertRow();
    const roleLabel = Object.hasOwn(ROLE_LABELS, item.role) ? ROLE_LABELS[item.role] : (item.role || '未知');
    const roleCell = el('td');
    roleCell.append(el('span', roleLabel, item.role === 'admin' ? 'tag active' : 'tag'));
    tr.append(
      el('td', item.email || '—', 'user-email'),
      roleCell,
      el('td', String(item.id ?? ''), 'mono user-id'),
    );
  }
  return table;
}

export async function users(ui) {
  ui.view.replaceChildren(renderAdminLoading('账号列表', '正在加载用户列表…'));
  let data;
  try {
    data = await api('admin/users');
  } catch (error) {
    return handleAdminLoadError(ui, error, { heading: '无法加载用户列表', forbiddenHeading: '无权查看用户列表' });
  }
  if (!ui.fresh()) return;

  const list = Array.isArray(data?.users) ? data.users : [];
  const admins = list.filter(item => item.role === 'admin').length;
  const panel = el('section', null, 'panel users-panel');
  const head = el('header', null, 'users-head');
  const copy = el('div', null, 'users-head-copy');
  copy.append(
    el('h2', `全部账号 · ${list.length}`),
    el('small', `管理员 ${admins} · 普通用户 ${list.length - admins}`),
  );
  head.append(copy);

  if (!list.length) {
    const empty = el('div', null, 'empty-state');
    empty.append(
      el('h3', '暂无账号记录'),
      el('p', '完成管理员初始化或启用注册发信后，新注册的账号会显示在这里。'),
      button('前往发信设置', () => { location.hash = 'smtp'; }, 'secondary'),
    );
    panel.append(head, empty);
  } else {
    panel.append(head, buildUsersTable(list));
  }
  ui.view.replaceChildren(panel);
}
