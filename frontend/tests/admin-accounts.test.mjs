import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';

const adminBundle = buildSync({
  entryPoints: [fileURLToPath(new URL('../src/app.js', import.meta.url))],
  bundle: true, format: 'esm', write: false,
}).outputFiles[0].text;
const adminHtml = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { 'Content-Type': 'application/json' },
});
const tick = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function stubDialogs(document) {
  for (const dialog of document.querySelectorAll('dialog')) {
    if (dialog.showModal) continue;
    dialog.showModal = () => dialog.setAttribute('open', '');
    dialog.close = () => {
      if (!dialog.hasAttribute('open')) return;
      dialog.removeAttribute('open');
      dialog.dispatchEvent(new document.defaultView.Event('close'));
    };
  }
}

function mountAdmin(t, { url = 'http://127.0.0.1:8080/admin#users', fetchImpl }) {
  const dom = new JSDOM(adminHtml, { url, runScripts: 'outside-only' });
  const { window } = dom;
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.fetch = fetchImpl;
  window.__echoNavigate = () => {};
  window.eval('"use strict";\n' + adminBundle);
  t.after(() => dom.window.close());
  return { window, document: window.document };
}

test('用户管理不依赖机器人或知识库接口，覆盖加载、列表、详情、空态与错误重试', async t => {
  const seen = [];
  let attempt = 0;
  const pending = deferred();
  const { document } = mountAdmin(t, {
    url: 'http://127.0.0.1:8080/admin#users',
    fetchImpl: async url => {
      seen.push(url);
      if (url === '/api/me') return json({ id: 'a1', email: 'admin@example.test', role: 'admin' });
      if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
      if (url === '/api/admin/users') {
        attempt++;
        if (attempt === 1) return pending.promise;
        if (attempt === 2) return json({ message: '数据库暂不可用' }, 503);
        if (attempt === 3) return json({ users: [] });
        return json({ users: [
          { id: 'u-admin', email: 'admin@example.test', role: 'admin', status: 'active', lastLoginAt: '2026-12-11T08:00:00Z' },
          { id: 'u-member', email: 'member@example.test', role: 'user', status: 'disabled', lastLoginAt: null },
        ] });
      }
      if (url.startsWith('/api/admin/users/u-admin/events')) {
        return json({ events: [], nextCursor: null });
      }
      return json({ message: 'unexpected ' + url }, 404);
    },
  });
  await tick();
  assert.equal(seen.some(u => u.includes('/api/bots') || u.includes('/api/knowledge')), false);
  assert.match(document.querySelector('#view').textContent, /正在加载用户列表/);
  assert.equal(document.querySelector('#title').textContent, '用户管理');

  pending.resolve(json({ users: [
    { id: 'u-admin', email: 'admin@example.test', role: 'admin', status: 'active', lastLoginAt: '2026-12-11T08:00:00Z' },
    { id: 'u-member', email: 'member@example.test', role: 'user', status: 'disabled', lastLoginAt: null },
  ] }));
  await tick();
  const rows = [...document.querySelectorAll('.users-table tbody tr')];
  assert.equal(rows.length, 2);
  assert.match(rows[0].textContent, /admin@example\.test.*管理员.*已启用/);
  assert.match(rows[1].textContent, /member@example\.test.*普通用户.*已停用.*暂无登录记录/);
  assert.equal(document.querySelector('#user-detail-title').textContent, 'admin@example.test');
  assert.match(document.querySelector('.user-detail-id').textContent, /u-admin/);
  assert.match(document.querySelector('.user-events-state.is-empty').textContent, /暂无登录或管理记录/);

  document.querySelector('#refresh').click();
  await tick();
  assert.match(document.querySelector('#view [role=alert]').textContent, /数据库暂不可用/);
  document.querySelector('#view button').click();
  await tick();
  assert.match(document.querySelector('#view').textContent, /暂无账号记录/);
  assert.equal(seen.some(u => u.includes('/api/bots') || u.includes('/api/knowledge')), false);
});

test('用户管理支持角色切换、停用启用、末位管理员 409 拦截与重置密码且不残留凭据', async t => {
  const usersData = [
    { id: '11111111-1111-4111-8111-111111111111', email: 'admin@example.test', role: 'admin', status: 'active', lastLoginAt: '2026-12-11T08:00:00Z' },
    { id: '22222222-2222-4222-8222-222222222222', email: 'member@example.test', role: 'user', status: 'active', lastLoginAt: null },
  ];
  const eventsByUser = {
    '11111111-1111-4111-8111-111111111111': [
      { id: 'ev-1', kind: 'login_success', occurredAt: '2026-12-11T08:00:00Z', actorEmail: null },
    ],
    '22222222-2222-4222-8222-222222222222': [],
  };
  const mutations = [];
  let failResetOnce = true;
  const { window, document } = mountAdmin(t, {
    url: 'http://127.0.0.1:8080/admin#users',
    fetchImpl: async (url, init) => {
      if (url === '/api/me') return json({ id: usersData[0].id, email: 'admin@example.test', role: 'admin' });
      if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
      if (url === '/api/admin/users') return json({ users: usersData.map(u => ({ ...u })) });
      const evMatch = /^\/api\/admin\/users\/([^/]+)\/events/.exec(url);
      if (evMatch) return json({ events: eventsByUser[evMatch[1]] || [], nextCursor: null });
      const patchMatch = /^\/api\/admin\/users\/([^/]+)$/.exec(url);
      if (patchMatch && init?.method === 'PATCH') {
        const body = JSON.parse(init.body);
        mutations.push({ type: 'patch', id: patchMatch[1], body });
        const target = usersData.find(u => u.id === patchMatch[1]);
        if (target.id === usersData[0].id && (body.role === 'user' || body.status === 'disabled')) {
          return json({ message: '至少需要保留一位启用的管理员。' }, 409);
        }
        if (body.role) {
          target.role = body.role;
          eventsByUser[target.id].unshift({ id: 'ev-r', kind: 'role_changed', occurredAt: '2026-12-11T08:10:00Z', actorEmail: 'admin@example.test' });
        }
        if (body.status) {
          target.status = body.status;
          const kind = body.status === 'disabled' ? 'account_disabled' : 'account_enabled';
          eventsByUser[target.id].unshift({ id: 'ev-s-' + body.status, kind, occurredAt: '2026-12-11T08:12:00Z', actorEmail: 'admin@example.test' });
        }
        return json({ user: { ...target } });
      }
      const resetMatch = /^\/api\/admin\/users\/([^/]+)\/reset-password$/.exec(url);
      if (resetMatch && init?.method === 'POST') {
        const body = JSON.parse(init.body);
        mutations.push({ type: 'reset', id: resetMatch[1], body });
        if (failResetOnce) {
          failResetOnce = false;
          return json({ message: '密码不符合安全要求', field: 'temporaryPassword' }, 422);
        }
        eventsByUser[resetMatch[1]].unshift({ id: 'ev-p', kind: 'password_reset', occurredAt: '2026-12-11T08:15:00Z', actorEmail: 'admin@example.test' });
        return json({ ok: true });
      }
      return json({ message: 'unexpected ' + url }, 404);
    },
  });
  await tick();
  stubDialogs(document);

  // Attempt disabling last active admin -> 409 shown inside dialog, no state corruption
  document.querySelector('[data-action="status"]').click();
  const actionDlg = document.querySelector('dialog.user-action-dialog');
  assert.equal(actionDlg.hasAttribute('open'), true);
  actionDlg.querySelector('button.danger').click();
  await tick();
  assert.equal(actionDlg.hasAttribute('open'), true);
  assert.match(actionDlg.querySelector('[role=alert]').textContent, /至少需要保留一位启用的管理员/);
  actionDlg.querySelector('button.secondary').click();
  assert.equal(actionDlg.hasAttribute('open'), false);

  // Select member -> switch role to admin
  document.querySelector(`.user-select[data-user-id="${usersData[1].id}"]`).click();
  await tick();
  assert.equal(document.querySelector('#user-detail-title').textContent, 'member@example.test');
  assert.match(document.querySelector('.user-detail-meta').textContent, /最近登录：暂无登录记录/);
  document.querySelector('[data-action="role"]').click();
  actionDlg.querySelector('button.primary').click();
  await tick();
  assert.deepEqual(mutations[1], { type: 'patch', id: usersData[1].id, body: { role: 'admin' } });
  assert.match(document.querySelector('.user-detail-meta').textContent, /角色：管理员/);
  assert.match(document.querySelector('.user-events-list').textContent, /角色已变更.*操作人：admin@example\.test/);

  // Disable then re-enable member
  document.querySelector('[data-action="status"]').click();
  actionDlg.querySelector('button.danger').click();
  await tick();
  assert.deepEqual(mutations[2], { type: 'patch', id: usersData[1].id, body: { status: 'disabled' } });
  assert.match(document.querySelector('[data-action="status"]').textContent, /启用账号/);
  assert.match(document.querySelector('.user-events-list').textContent, /账号已停用/);

  document.querySelector('[data-action="status"]').click();
  actionDlg.querySelector('button.primary').click();
  await tick();
  assert.deepEqual(mutations[3], { type: 'patch', id: usersData[1].id, body: { status: 'active' } });
  assert.match(document.querySelector('[data-action="status"]').textContent, /停用账号/);
  assert.match(document.querySelector('.user-events-list').textContent, /账号已启用/);

  // Reset password: client validation, 422 field error, then success + cleared input + zero DOM leak
  document.querySelector('[data-action="reset-password"]').click();
  const resetDlg = document.querySelector('dialog.user-reset-dialog');
  const tempInput = resetDlg.querySelector('#reset-temp-password');
  const resetForm = resetDlg.querySelector('form');
  tempInput.value = 'weak';
  resetForm.dispatchEvent(new window.Event('submit', { cancelable: true }));
  assert.match(resetDlg.querySelector('#reset-temp-password-error').textContent, /8–20 位/);

  tempInput.value = 'TempPass-2026!';
  resetForm.dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.equal(resetDlg.hasAttribute('open'), true);
  assert.match(resetDlg.querySelector('#reset-temp-password-error').textContent, /密码不符合安全要求/);

  resetForm.dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.equal(resetDlg.hasAttribute('open'), false);
  assert.equal(tempInput.value, '');
  assert.equal(tempInput.type, 'password');
  assert.deepEqual(mutations.at(-1), { type: 'reset', id: usersData[1].id, body: { temporaryPassword: 'TempPass-2026!' } });
  assert.doesNotMatch(document.body.textContent, /TempPass-2026!/);
  assert.match(document.querySelector('.user-events-list').textContent, /已重置密码.*操作人：admin@example\.test/);
});

test('账号事件支持游标分页与失败重试，切换账号时迟到响应不会覆盖当前账号', async t => {
  const slowUserA = deferred();
  const seenEventUrls = [];
  let failPage2Once = true;
  const { document } = mountAdmin(t, {
    url: 'http://127.0.0.1:8080/admin#users',
    fetchImpl: async url => {
      if (url === '/api/me') return json({ id: 'u-a', email: 'a@example.test', role: 'admin' });
      if (url === '/api/auth/config') return json({});
      if (url === '/api/admin/users') {
        return json({ users: [
          { id: 'u-a', email: 'a@example.test', role: 'admin', status: 'active', lastLoginAt: '2026-12-11T08:00:00Z' },
          { id: 'u-b', email: 'b@example.test', role: 'user', status: 'active', lastLoginAt: '2026-12-11T07:00:00Z' },
        ] });
      }
      if (url.startsWith('/api/admin/users/u-a/events')) {
        seenEventUrls.push(url);
        return slowUserA.promise;
      }
      if (url.startsWith('/api/admin/users/u-b/events')) {
        seenEventUrls.push(url);
        if (url.includes('before=cursor-page-2')) {
          if (failPage2Once) {
            failPage2Once = false;
            return json({ message: '翻页查询超时' }, 503);
          }
          return json({
            events: [{ id: 'b-2', kind: 'login_failed', occurredAt: '2026-12-10T06:00:00Z', actorEmail: null }],
            nextCursor: null,
          });
        }
        return json({
          events: [{ id: 'b-1', kind: 'login_success', occurredAt: '2026-12-11T07:00:00Z', actorEmail: null }],
          nextCursor: 'cursor-page-2',
        });
      }
      return json({ message: 'unexpected ' + url }, 404);
    },
  });
  await tick();
  assert.match(document.querySelector('.user-events-status').textContent, /正在加载登录与变更记录/);

  // Switch to u-b before u-a finishes
  document.querySelector('.user-select[data-user-id="u-b"]').click();
  await tick();
  assert.equal(document.querySelector('#user-detail-title').textContent, 'b@example.test');
  assert.match(document.querySelector('.user-events-list').textContent, /登录成功/);

  // Resolve slow u-a response -> must NOT overwrite u-b events
  slowUserA.resolve(json({
    events: [{ id: 'a-stale', kind: 'password_reset', occurredAt: '2026-12-11T08:00:00Z', actorEmail: 'stale@example.test' }],
    nextCursor: null,
  }));
  await tick();
  assert.equal(document.querySelector('#user-detail-title').textContent, 'b@example.test');
  assert.doesNotMatch(document.querySelector('.user-events-list').textContent, /stale@example\.test/);

  // Load page 2 -> 503 preserves page 1 and offers retry -> retry succeeds and reaches end
  document.querySelector('[data-action="load-more-events"]').click();
  await tick();
  assert.match(document.querySelector('.user-events-list').textContent, /登录成功/);
  assert.match(document.querySelector('.user-events-footer [role=alert]').textContent, /翻页查询超时/);

  document.querySelector('.user-events-footer button').click();
  await tick();
  assert.equal(document.querySelectorAll('.user-event-item').length, 2);
  assert.match(document.querySelector('.user-events-list').textContent, /登录失败/);
  assert.match(document.querySelector('.user-events-end').textContent, /已显示全部记录/);
  assert.ok(seenEventUrls.some(u => u.includes('before=cursor-page-2')));
});

test('发信设置支持启用、校验、编辑、停用、端口联动与安全清理密码', async t => {
  const savedBodies = [];
  let state = { enabled: false };
  let failSaveOnce = false;
  const { window, document } = mountAdmin(t, {
    url: 'http://127.0.0.1:8080/admin#smtp',
    fetchImpl: async (url, init) => {
      if (url === '/api/me') return json({ id: 'a1', email: 'admin@example.test', role: 'admin' });
      if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
      if (url === '/api/smtp') return json(state);
      if (url === '/api/smtp/save') {
        const body = JSON.parse(init.body);
        savedBodies.push(body);
        if (failSaveOnce) {
          failSaveOnce = false;
          return json({ message: '请输入完整有效的 SMTP 设置' }, 422);
        }
        state = body.enabled
          ? { enabled: true, host: body.host, port: body.port, secure: body.secure, user: body.user, from: body.from }
          : { enabled: false };
        return json(state);
      }
      return json({ message: 'unexpected ' + url }, 404);
    },
  });
  await tick();
  assert.match(document.querySelector('.smtp-status-tag').textContent, /未启用/);
  document.querySelector('.smtp-body button.primary').click();

  assert.match(document.querySelector('.smtp-guide').textContent, /授权码/);
  assert.equal(document.querySelector('#smtp-port').value, '465');
  assert.equal(document.querySelector('#smtp-password').value, '');

  const starttls = document.querySelector('input[name="secure"][value="starttls"]');
  starttls.checked = true;
  starttls.dispatchEvent(new window.Event('change'));
  assert.equal(document.querySelector('#smtp-port').value, '587');

  // Validation blocks incomplete submit without request
  document.querySelector('.smtp-form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  assert.equal(savedBodies.length, 0);
  assert.match(document.querySelector('#smtp-host-error').textContent, /域名/);
  assert.match(document.querySelector('#smtp-password-error').textContent, /授权码/);

  document.querySelector('#smtp-host').value = 'smtp.example.test';
  document.querySelector('#smtp-port').value = '587';
  document.querySelector('#smtp-user').value = 'mailer@example.test';
  document.querySelector('#smtp-from').value = 'noreply@example.test';
  document.querySelector('#smtp-password').value = 'secret-app-token-01';
  document.querySelector('.smtp-form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();

  assert.deepEqual(savedBodies[0], {
    enabled: true, host: 'smtp.example.test', port: 587, secure: false,
    user: 'mailer@example.test', password: 'secret-app-token-01', from: 'noreply@example.test',
  });
  assert.equal(document.querySelector('.smtp-status-tag').textContent, '已启用');
  assert.equal(document.querySelector('#smtp-password').value, '');
  assert.doesNotMatch(document.querySelector('#view').textContent, /secret-app-token-01/);

  // Edit with 422 preserves fields, then retry succeeds and clears password
  failSaveOnce = true;
  document.querySelector('#smtp-host').value = 'mail.example.test';
  document.querySelector('#smtp-password').value = 'secret-app-token-02';
  document.querySelector('.smtp-form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.match(document.querySelector('.smtp-feedback').textContent, /请输入完整有效的 SMTP 设置/);
  assert.equal(document.querySelector('#smtp-host').value, 'mail.example.test');

  document.querySelector('.smtp-form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.equal(savedBodies[2].host, 'mail.example.test');
  assert.equal(document.querySelector('#smtp-password').value, '');

  // Disable via confirmation dialog: cancel does nothing, confirm disables
  stubDialogs(document);
  document.querySelector('.smtp-actions button.destructive').click();
  const dialog = document.querySelector('dialog.confirmation');
  assert.equal(dialog.hasAttribute('open'), true);
  dialog.querySelector('button.secondary').click();
  assert.equal(savedBodies.length, 3);

  document.querySelector('.smtp-actions button.destructive').click();
  dialog.querySelector('button.danger').click();
  await tick();
  assert.deepEqual(savedBodies[3], { enabled: false });
  assert.equal(document.querySelector('.smtp-status-tag').textContent, '未启用');
});

test('迟到的导航、权限检查与 401/403 响应不会覆盖新页面或回显密码', async t => {
  const slowUsers = deferred();
  const slowMeAfter403 = deferred();
  let meCount = 0;
  let smtpMode = 'ok';
  const { window, document } = mountAdmin(t, {
    url: 'http://127.0.0.1:8080/admin#users',
    fetchImpl: async url => {
      if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
      if (url === '/api/me') {
        meCount++;
        if (meCount === 1) return json({ id: 'a1', email: 'admin@example.test', role: 'admin' });
        return slowMeAfter403.promise;
      }
      if (url === '/api/admin/users') return slowUsers.promise;
      if (url === '/api/smtp') {
        if (smtpMode === '403') return json({ message: '需要管理员权限' }, 403);
        if (smtpMode === '401') return json({ message: '请登录账号' }, 401);
        return json({ enabled: false });
      }
      if (url === '/api/logout') return json({ ok: true });
      return json({}, 404);
    },
  });
  await tick();
  assert.match(document.querySelector('#view').textContent, /正在加载用户列表/);

  // Navigate to #smtp before slow /api/admin/users resolves
  window.location.hash = '#smtp';
  window.dispatchEvent(new window.HashChangeEvent('hashchange'));
  await tick();
  assert.equal(document.querySelector('#title').textContent, '发信设置');
  assert.match(document.querySelector('.smtp-status-tag').textContent, /未启用/);

  // Late /api/admin/users response must be ignored
  slowUsers.resolve(json({ users: [{ id: 'late', email: 'late@example.test', role: 'user' }] }));
  await tick();
  assert.equal(document.querySelector('.users-table'), null);
  assert.match(document.querySelector('#view').textContent, /当前未启用注册发信/);

  // Trigger 403 on #smtp, then logout before /api/me recheck resolves -> stale 403 recheck ignored
  smtpMode = '403';
  document.querySelector('#refresh').click();
  await tick();
  document.querySelector('.chat-account-trigger').click();
  await tick();
  [...document.querySelectorAll('.account-dropdown-item')].find(el => el.textContent.includes('退出登录')).click();
  await tick();
  assert.equal(document.querySelector('#login').hidden, false);
  slowMeAfter403.resolve(json({ id: 'a1', email: 'admin@example.test', role: 'user' }));
  await tick();
  assert.match(document.querySelector('#login-title').textContent, /登录回声/);
});

test('管理员降权收到 403 时切换至无权访问管理台，401 清理密码并返回登录页', async t => {
  let role = 'admin';
  let save401 = false;
  const { window, document } = mountAdmin(t, {
    url: 'http://127.0.0.1:8080/admin#smtp',
    fetchImpl: async url => {
      if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
      if (url === '/api/me') return json({ id: 'a1', email: 'admin@example.test', role });
      if (url === '/api/smtp') {
        return json({ enabled: true, host: 'smtp.example.test', port: 465, secure: true, user: 'u', from: 'u@example.test' });
      }
      if (url === '/api/smtp/save' && save401) return json({ message: '请登录账号' }, 401);
      if (url === '/api/admin/users') return json({ message: '需要管理员权限' }, 403);
      return json({}, 404);
    },
  });
  await tick();
  save401 = true;
  document.querySelector('#smtp-password').value = 'temp-secret-401';
  document.querySelector('.smtp-form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.equal(document.querySelector('#login').hidden, false);
  assert.equal(document.querySelector('#shell').hidden, true);
  assert.match(document.querySelector('#login-error').textContent, /登录会话已过期/);

  // Re-mount as demoted admin hitting /admin#users -> 403 -> /api/me returns role='user' -> forbidden card
  let firstMe = true;
  const demoted = mountAdmin(t, {
    url: 'http://127.0.0.1:8080/admin#users',
    fetchImpl: async url => {
      if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
      if (url === '/api/me') {
        const r = firstMe ? 'admin' : 'user';
        firstMe = false;
        return json({ id: 'a1', email: 'admin@example.test', role: r });
      }
      if (url === '/api/admin/users') return json({ message: '需要管理员权限' }, 403);
      return json({}, 404);
    },
  });
  await tick();
  assert.equal(demoted.document.querySelector('#shell').hidden, true);
  assert.match(demoted.document.querySelector('#login-title').textContent, /无权访问管理台/);
});

test('全部账号列表使用可聚焦有界滚动区，角色与状态变更重绘表格不重置滚动位置', async t => {
  const usersData = Array.from({ length: 105 }, (_, index) => ({
    id: `user-${String(index + 1).padStart(3, '0')}`,
    email: `member${String(index + 1).padStart(3, '0')}@example.test`,
    role: index === 0 ? 'admin' : 'user',
    status: 'active',
    lastLoginAt: index % 2 === 0 ? '2026-12-11T08:00:00Z' : null,
  }));
  const { document } = mountAdmin(t, {
    url: 'http://127.0.0.1:8080/admin#users',
    fetchImpl: async (url, init) => {
      if (url === '/api/me') return json({ id: usersData[0].id, email: usersData[0].email, role: 'admin' });
      if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
      if (url === '/api/admin/users') return json({ users: usersData.map(u => ({ ...u })) });
      if (/^\/api\/admin\/users\/[^/]+\/events/.test(url)) return json({ events: [], nextCursor: null });
      const patchMatch = /^\/api\/admin\/users\/([^/]+)$/.exec(url);
      if (patchMatch && init?.method === 'PATCH') {
        const body = JSON.parse(init.body);
        const target = usersData.find(u => u.id === patchMatch[1]);
        Object.assign(target, body);
        return json({ user: { ...target } });
      }
      return json({ message: 'unexpected ' + url }, 404);
    },
  });
  await tick();
  stubDialogs(document);

  const tableWrap = document.querySelector('.users-table-wrap');
  assert.ok(tableWrap.classList.contains('bounded-scroll'));
  assert.equal(tableWrap.getAttribute('role'), 'region');
  assert.equal(tableWrap.getAttribute('aria-label'), '全部账号列表');
  assert.equal(tableWrap.tabIndex, 0);
  assert.equal(document.querySelector('.users-table').getAttribute('aria-labelledby'), 'users-list-title');

  // Simulate scrolled list near account 100, then select and run role + status mutations
  tableWrap.scrollTop = 1840;
  tableWrap.scrollLeft = 24;
  document.querySelector('.user-select[data-user-id="user-100"]').click();
  await tick();
  assert.equal(document.querySelector('#user-detail-title').textContent, 'member100@example.test');
  assert.equal(tableWrap.scrollTop, 1840);

  const actionDlg = document.querySelector('dialog.user-action-dialog');
  document.querySelector('[data-action="role"]').click();
  actionDlg.querySelector('button.primary').click();
  await tick();
  assert.equal(tableWrap.scrollTop, 1840);
  assert.equal(tableWrap.scrollLeft, 24);
  assert.match(document.querySelector('tr[data-user-id="user-100"]').textContent, /管理员/);

  document.querySelector('[data-action="status"]').click();
  actionDlg.querySelector('button.danger').click();
  await tick();
  assert.equal(tableWrap.scrollTop, 1840);
  assert.equal(tableWrap.scrollLeft, 24);
  assert.match(document.querySelector('tr[data-user-id="user-100"]').textContent, /已停用/);

  const css = readFileSync(new URL('../src/admin-accounts.css', import.meta.url), 'utf8');
  assert.match(css, /\.users-table th\s*\{[^}]*position:\s*sticky;[^}]*inset-block-start:\s*0;/s);
  assert.match(css, /@media\s*\(max-width:\s*68rem\)\s*\{[\s\S]*?\.bounded-scroll\.users-table-wrap\s*\{[^}]*max-block-size:/);
  assert.match(css, /\.bounded-scroll\.user-events-body\s*\{[^}]*max-block-size:\s*clamp\([^;]*var\(--data-scroll-limit\)/s);
});

test('登录与变更记录使用可聚焦有界滚动区，翻页与重试保留滚动位置，刷新与切账号回顶', async t => {
  const makeEvents = (prefix, count, offset = 0) => Array.from({ length: count }, (_, i) => ({
    id: `${prefix}-${offset + i + 1}`,
    kind: i % 2 === 0 ? 'login_success' : 'role_changed',
    occurredAt: new Date(Date.UTC(2026, 11, 11, 8, 0) - (offset + i) * 600_000).toISOString(),
    actorEmail: i % 2 === 0 ? null : 'admin@example.test',
  }));
  let failPage2Once = true;
  const page2Deferred = deferred();
  const { document } = mountAdmin(t, {
    url: 'http://127.0.0.1:8080/admin#users',
    fetchImpl: async url => {
      if (url === '/api/me') return json({ id: 'u-a', email: 'a@example.test', role: 'admin' });
      if (url === '/api/auth/config') return json({});
      if (url === '/api/admin/users') {
        return json({ users: [
          { id: 'u-a', email: 'a@example.test', role: 'admin', status: 'active', lastLoginAt: '2026-12-11T08:00:00Z' },
          { id: 'u-b', email: 'b@example.test', role: 'user', status: 'active', lastLoginAt: '2026-12-11T07:00:00Z' },
        ] });
      }
      if (url.startsWith('/api/admin/users/u-a/events')) {
        if (url.includes('before=cursor-2')) {
          if (failPage2Once) {
            failPage2Once = false;
            return json({ message: '加载更早记录超时' }, 503);
          }
          return page2Deferred.promise;
        }
        return json({ events: makeEvents('a', 15), nextCursor: 'cursor-2' });
      }
      if (url.startsWith('/api/admin/users/u-b/events')) {
        return json({ events: makeEvents('b', 12), nextCursor: null });
      }
      return json({ message: 'unexpected ' + url }, 404);
    },
  });
  await tick();

  const eventsBody = document.querySelector('.user-events-body');
  assert.ok(eventsBody.classList.contains('bounded-scroll'));
  assert.equal(eventsBody.getAttribute('role'), 'region');
  assert.equal(eventsBody.getAttribute('aria-label'), '登录与变更记录');
  assert.equal(eventsBody.tabIndex, 0);
  assert.equal(eventsBody.contains(document.querySelector('.user-events-head')), false);
  assert.equal(eventsBody.contains(document.querySelector('.user-action-list')), false);

  // Scroll down, trigger load more -> 503 error must keep scrollTop
  eventsBody.scrollTop = 640;
  document.querySelector('[data-action="load-more-events"]').click();
  await tick();
  assert.equal(eventsBody.scrollTop, 640);
  assert.match(document.querySelector('.user-events-footer [role=alert]').textContent, /加载更早记录超时/);

  // Retry load more -> loadingMore and success both keep scrollTop
  const retryBtn = document.querySelector('.user-events-footer button');
  retryBtn.focus();
  retryBtn.click();
  assert.equal(eventsBody.scrollTop, 640);
  assert.equal(document.activeElement, eventsBody);
  page2Deferred.resolve(json({ events: makeEvents('a', 10, 15), nextCursor: null }));
  await tick();
  assert.equal(eventsBody.scrollTop, 640);
  assert.equal(document.querySelectorAll('.user-event-item').length, 25);

  // Explicit refresh resets scrollTop to 0 (newest at top)
  document.querySelector('[data-action="refresh-events"]').click();
  await tick();
  assert.equal(eventsBody.scrollTop, 0);
  assert.equal(document.querySelectorAll('.user-event-item').length, 15);

  // Scroll again then switch account -> new account starts at top (scrollTop 0)
  eventsBody.scrollTop = 520;
  document.querySelector('.user-select[data-user-id="u-b"]').click();
  await tick();
  assert.equal(document.querySelector('.user-events-body').scrollTop, 0);
  assert.equal(document.querySelectorAll('.user-event-item').length, 12);
});
