import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { deferred, json, mountAdmin, setSelect, stubDialogs, tick } from './admin-accounts-helpers.mjs';

test('支持直接创建账号、行内角色变更、更多菜单重置密码与停用启用、防重提交、末位管理员 409 与变更后保留筛选', async t => {
  const usersData = [
    { id: '11111111-1111-4111-8111-111111111111', email: 'admin@example.test', role: 'admin', status: 'active', lastLoginAt: '2026-12-20T08:00:00Z' },
    { id: '22222222-2222-4222-8222-222222222222', email: 'member@example.test', role: 'user', status: 'active', lastLoginAt: null },
  ];
  const createPending = deferred();
  let holdCreateOnce = false;
  let duplicateOnce = true;
  let failResetOnce = true;
  const requests = [];

  const { window, document } = mountAdmin(t, {
    fetchImpl: async (url, init) => {
      if (url === '/api/me') return json({ id: usersData[0].id, email: usersData[0].email, role: 'admin' });
      if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
      if (url === '/api/admin/users' && init?.method === 'POST') {
        const body = JSON.parse(init.body);
        requests.push({ type: 'create', body });
        if (duplicateOnce) { duplicateOnce = false; return json({ message: '此邮箱已注册。', code: 'ACCOUNT_EMAIL_EXISTS' }, 409); }
        const created = { id: '33333333-3333-4333-8333-333333333333', email: body.email.toLowerCase(), role: body.role, status: 'active', lastLoginAt: null };
        usersData.push(created);
        if (holdCreateOnce) { holdCreateOnce = false; return createPending.promise.then(() => json({ user: created })); }
        return json({ user: created });
      }
      if (url.startsWith('/api/admin/users?')) {
        const parsed = new URL(url, 'http://127.0.0.1:8080');
        const status = parsed.searchParams.get('status');
        const filtered = usersData.filter(u => !status || u.status === status);
        return json({ users: filtered.map(u => ({ ...u })), total: filtered.length, page: 1, pageSize: 20 });
      }
      const patchMatch = /^\/api\/admin\/users\/([^/]+)$/.exec(url);
      if (patchMatch && init?.method === 'PATCH') {
        const body = JSON.parse(init.body);
        const target = usersData.find(u => u.id === patchMatch[1]);
        if (target.id === usersData[0].id && (body.role === 'user' || body.status === 'disabled')) {
          return json({ message: '至少需要保留一位启用的管理员。' }, 409);
        }
        Object.assign(target, body);
        return json({ user: { ...target } });
      }
      const resetMatch = /^\/api\/admin\/users\/([^/]+)\/reset-password$/.exec(url);
      if (resetMatch && init?.method === 'POST') {
        if (failResetOnce) { failResetOnce = false; return json({ message: '密码不符合安全要求', field: 'temporaryPassword' }, 422); }
        return json({ ok: true });
      }
      return json({ message: 'unexpected ' + url }, 404);
    },
  });
  await tick();
  stubDialogs(document);

  document.querySelector('[data-action="create-account"]').click();
  const createDlg = document.querySelector('dialog.user-create-dialog');
  const createForm = createDlg.querySelector('form');
  assert.equal(createDlg.querySelector('input[name="role"][value="user"]').checked, true);
  createForm.dispatchEvent(new window.Event('submit', { cancelable: true }));
  assert.match(createDlg.querySelector('#create-user-email-error').textContent, /请输入电子邮箱/);

  createDlg.querySelector('#create-user-email').value = 'new.user@example.test';
  createDlg.querySelector('#create-temp-password').value = 'InitPass-2026!';
  createForm.dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.match(createDlg.querySelector('#create-user-email-error').textContent, /此邮箱已注册/);

  holdCreateOnce = true;
  createForm.dispatchEvent(new window.Event('submit', { cancelable: true }));
  createForm.dispatchEvent(new window.Event('submit', { cancelable: true }));
  assert.equal(requests.filter(r => r.type === 'create').length, 2);
  createPending.resolve();
  await tick();
  assert.equal(createDlg.hasAttribute('open'), false);
  assert.equal(createDlg.querySelector('#create-temp-password').value, '');
  assert.doesNotMatch(document.body.textContent, /InitPass-2026!/);

  const actionDlg = document.querySelector('dialog.user-action-dialog');
  document.querySelector(`[data-action="role"][data-user-id="${usersData[0].id}"]`).click();
  assert.match(actionDlg.textContent, /当前登录的账号/);
  actionDlg.querySelector('button.danger').click();
  await tick();
  assert.match(actionDlg.querySelector('[role=alert]').textContent, /至少需要保留一位启用的管理员/);
  actionDlg.querySelector('button.secondary').click();

  setSelect(window, document.querySelector('select[name="status"]'), 'active');
  await tick();
  document.querySelector(`[data-action="more"][data-user-id="${usersData[1].id}"]`).click();
  document.querySelector('.accounts-row-menu [data-action="status"]').click();
  actionDlg.querySelector('button.danger').click();
  await tick();
  assert.equal(document.querySelector('select[name="status"]').value, 'active');
  assert.doesNotMatch(document.querySelector('.accounts-table tbody').textContent, /member@example\.test/);

  document.querySelector(`[data-action="more"][data-user-id="${usersData[2].id}"]`).click();
  document.querySelector('.accounts-row-menu [data-action="reset-password"]').click();
  const resetDlg = document.querySelector('dialog.user-reset-dialog');
  const tempInput = resetDlg.querySelector('#reset-temp-password');
  const resetForm = resetDlg.querySelector('form');
  tempInput.value = 'TempPass-2026!';
  resetForm.dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.match(resetDlg.querySelector('#reset-temp-password-error').textContent, /密码不符合安全要求/);
  resetForm.dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.equal(resetDlg.hasAttribute('open'), false);
  assert.equal(tempInput.value, '');
  assert.doesNotMatch(document.body.textContent, /TempPass-2026!/);
});

test('变更导致尾页变空时自动回退至有效页码并回填数据', async t => {
  let page2Empty = false;
  const { document } = mountAdmin(t, {
    fetchImpl: async (url, init) => {
      if (url === '/api/me') return json({ id: 'a1', email: 'admin@example.test', role: 'admin' });
      if (url === '/api/auth/config') return json({});
      if (url.startsWith('/api/admin/users?')) {
        const page = Number(new URL(url, 'http://127.0.0.1:8080').searchParams.get('page') || '1');
        if (page === 2 && page2Empty) return json({ users: [], total: 20, page: 2, pageSize: 20 });
        if (page === 2) {
          return json({
            users: [{ id: 'u-last', email: 'last@example.test', role: 'user', status: 'active', lastLoginAt: null }],
            total: 21, page: 2, pageSize: 20,
          });
        }
        return json({
          users: [{ id: 'u-p1', email: 'p1@example.test', role: 'user', status: 'active', lastLoginAt: null }],
          total: page2Empty ? 20 : 21, page: 1, pageSize: 20,
        });
      }
      if (url === '/api/admin/users/u-last' && init?.method === 'PATCH') {
        page2Empty = true;
        return json({ user: { id: 'u-last', email: 'last@example.test', role: 'user', status: 'disabled', lastLoginAt: null } });
      }
      return json({}, 404);
    },
  });
  await tick();
  stubDialogs(document);
  document.querySelector('[data-action="next-page"]').click();
  await tick();
  assert.match(document.querySelector('.accounts-page-indicator').textContent, /第 2 \/ 2 页/);
  document.querySelector('[data-action="more"][data-user-id="u-last"]').click();
  document.querySelector('.accounts-row-menu [data-action="status"]').click();
  document.querySelector('dialog.user-action-dialog button.danger').click();
  await tick();
  assert.match(document.querySelector('.accounts-page-indicator').textContent, /第 1 \/ 1 页/);
  assert.match(document.querySelector('.accounts-table tbody').textContent, /p1@example\.test/);
});

test('按需历史抽屉支持点击邮箱、窄屏统一操作菜单、分类与日期筛选、游标分页、角色明细与焦点恢复', async t => {
  const seenEventUrls = [];
  const slowLoginTab = deferred();
  let holdLoginOnce = true;
  let failPage2Once = true;

  const { window, document } = mountAdmin(t, {
    fetchImpl: async url => {
      if (url === '/api/me') return json({ id: 'u-1', email: 'admin@example.test', role: 'admin' });
      if (url === '/api/auth/config') return json({});
      if (url.startsWith('/api/admin/users?')) {
        return json({
          users: [
            { id: 'u-1', email: 'admin@example.test', role: 'admin', status: 'active', lastLoginAt: '2026-12-20T08:00:00Z' },
            { id: 'u-2', email: 'bob@example.test', role: 'user', status: 'active', lastLoginAt: '2026-12-19T07:00:00Z' },
          ],
          total: 2, page: 1, pageSize: 20,
        });
      }
      if (url.startsWith('/api/admin/users/u-2/events?')) {
        seenEventUrls.push(url);
        const parsed = new URL(url, 'http://127.0.0.1:8080');
        const group = parsed.searchParams.get('group');
        const before = parsed.searchParams.get('before');
        if (group === 'login' && holdLoginOnce) { holdLoginOnce = false; return slowLoginTab.promise; }
        if (before === 'cursor-p2') {
          if (failPage2Once) { failPage2Once = false; return json({ message: '翻页查询超时' }, 503); }
          return json({
            events: [{
              id: 'ev-legacy', kind: 'role_changed', occurredAt: '2026-12-10T06:00:00Z',
              actorEmail: 'admin@example.test', fromRole: null, toRole: null,
            }],
            nextCursor: null,
          });
        }
        if (group === 'all') {
          return json({ events: [{ id: 'ev-login', kind: 'login_success', occurredAt: '2026-12-19T07:00:00Z', actorEmail: null }], nextCursor: null });
        }
        return json({
          events: [
            { id: 'ev-role', kind: 'role_changed', occurredAt: '2026-12-18T08:00:00Z', actorEmail: 'admin@example.test', fromRole: 'user', toRole: 'admin' },
            { id: 'ev-create', kind: 'account_created', occurredAt: '2026-12-17T08:00:00Z', actorEmail: 'admin@example.test', fromRole: null, toRole: 'user' },
          ],
          nextCursor: 'cursor-p2',
        });
      }
      return json({}, 404);
    },
  });
  await tick();
  stubDialogs(document);
  assert.equal(seenEventUrls.length, 0);

  const emailTrigger = document.querySelector('[data-history-trigger="email"][data-user-id="u-2"]');
  emailTrigger.click();
  await tick();
  const drawer = document.querySelector('dialog.account-history-drawer');
  assert.equal(drawer.hasAttribute('open'), true);
  assert.match(seenEventUrls[0], /group=changes/);
  drawer.querySelector('[data-action="close-history"]').click();
  assert.equal(document.activeElement, emailTrigger);

  document.querySelector('[data-action="narrow-actions"][data-user-id="u-2"]').click();
  const narrowMenu = document.querySelector('.accounts-row-menu[data-menu-mode="full"]');
  assert.deepEqual([...narrowMenu.querySelectorAll('[role="menuitem"]')].map(el => el.dataset.action), ['history', 'role', 'reset-password', 'status']);
  narrowMenu.querySelector('[data-action="history"]').click();
  await tick();
  assert.match(drawer.textContent, /角色变更：普通用户 → 管理员/);
  assert.match(drawer.textContent, /初始角色：普通用户/);

  drawer.querySelector('[data-action="load-more-events"]').click();
  await tick();
  assert.match(drawer.querySelector('.user-events-footer [role=alert]').textContent, /翻页查询超时/);
  drawer.querySelector('.user-events-footer button').click();
  await tick();
  assert.match(drawer.textContent, /角色明细未记录（历史事件）/);

  drawer.querySelector('input[name="from"]').value = '2026-12-20';
  drawer.querySelector('input[name="to"]').value = '2026-12-01';
  drawer.querySelector('input[name="to"]').dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.match(drawer.querySelector('.history-date-error').textContent, /不能晚于/);

  drawer.querySelector('input[name="from"]').value = '2026-12-01';
  drawer.querySelector('input[name="to"]').value = '2026-12-20';
  drawer.querySelector('input[name="to"]').dispatchEvent(new window.Event('change', { bubbles: true }));
  await tick();
  assert.match(seenEventUrls.at(-1), /from=2026-12-01&to=2026-12-20/);

  setSelect(window, drawer.querySelector('select[name="kind"]'), 'role_changed');
  await tick();
  assert.match(seenEventUrls.at(-1), /kind=role_changed/);

  drawer.querySelector('[data-event-group="login"]').click();
  await tick();
  drawer.querySelector('[data-event-group="all"]').click();
  await tick();
  slowLoginTab.resolve(json({ events: [{ id: 'ev-stale', kind: 'login_failed', occurredAt: '2026-12-01T00:00:00Z' }], nextCursor: null }));
  await tick();
  assert.doesNotMatch(drawer.querySelector('.user-events-list').textContent, /登录失败/);

  drawer.querySelector('[data-action="close-history"]').click();
  assert.equal(drawer.hasAttribute('open'), false);
  const mobileCss = readFileSync(new URL('../src/admin-users-mobile.css', import.meta.url), 'utf8');
  const tableCss = readFileSync(new URL('../src/admin-users.css', import.meta.url), 'utf8');
  assert.match(mobileCss, /@media\s*\(max-width:\s*52rem\)/);
  assert.match(mobileCss, /min-height:\s*max\(2\.75rem,\s*44px\)/);
  assert.doesNotMatch(tableCss, /\.accounts-table-wrap\s*\{[^}]*max-block-size:/);
});
