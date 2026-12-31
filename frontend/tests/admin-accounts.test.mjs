import assert from 'node:assert/strict';
import test from 'node:test';
import { formatBeijingTimestamp } from '../src/users-format.js';
import { deferred, json, mountAdmin, setSelect, stubDialogs, tick } from './admin-accounts-helpers.mjs';

test('用户管理默认加载全宽表格且不预拉事件，覆盖自标识、邮箱复制、单刷新按钮、空态、错误重试与 403', async t => {
  const seen = [];
  const copied = [];
  let attempt = 0;
  const pending = deferred();
  const { document } = mountAdmin(t, {
    clipboard: { writeText: async text => { copied.push(text); } },
    fetchImpl: async url => {
      seen.push(url);
      if (url === '/api/me') return json({ id: 'u-admin', email: 'admin@example.test', role: 'admin' });
      if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
      if (url.startsWith('/api/admin/users?')) {
        attempt++;
        if (attempt === 1) return pending.promise;
        if (attempt === 2) return json({ message: '数据库暂不可用' }, 503);
        if (attempt === 3) return json({ users: [], total: 0, page: 1, pageSize: 20 });
        if (attempt === 4) return json({ message: '禁止查看账号列表' }, 403);
      }
      return json({ message: 'unexpected ' + url }, 404);
    },
  });
  await tick();
  assert.equal(seen.some(u => u.includes('/api/knowledge') || u.includes('/events')), false);
  assert.match(document.querySelector('#view').textContent, /正在加载用户列表/);
  assert.equal(document.querySelector('#title').textContent, '用户管理');
  assert.match(seen.find(u => u.startsWith('/api/admin/users?')), /page=1&pageSize=20&sort=lastLoginAt&order=desc/);

  pending.resolve(json({
    users: [
      { id: 'u-admin', email: 'admin@example.test', role: 'admin', status: 'active', lastLoginAt: '2026-12-11T08:00:00Z' },
      { id: 'u-member', email: 'member@example.test', role: 'user', status: 'disabled', lastLoginAt: null },
    ],
    total: 2, page: 1, pageSize: 20,
  }));
  await tick();
  assert.equal(seen.some(u => u.includes('/events')), false);
  const rows = [...document.querySelectorAll('.accounts-table tbody tr')];
  assert.equal(rows.length, 2);
  assert.match(rows[0].textContent, /admin@example\.test.*当前账号.*管理员.*已启用/);
  assert.match(rows[1].textContent, /member@example\.test.*普通用户.*已停用.*从未登录/);

  rows[1].querySelector('[data-action="copy-email"]').click();
  await tick();
  assert.deepEqual(copied, ['member@example.test']);
  assert.match(document.querySelector('.accounts-feedback').textContent, /已复制邮箱 member@example\.test/);
  assert.equal(document.querySelector('[data-action="refresh-accounts"]'), null);

  document.querySelector('#refresh').click();
  await tick();
  assert.match(document.querySelector('.accounts-body [role=alert]').textContent, /数据库暂不可用/);
  document.querySelector('.accounts-body button').click();
  await tick();
  assert.match(document.querySelector('.accounts-body').textContent, /暂无正式账号/);
  document.querySelector('#refresh').click();
  await tick();
  assert.match(document.querySelector('.accounts-body').textContent, /无权查看用户列表/);
  assert.equal(document.querySelector('[data-action="create-account"]').hidden, true);
});

test('北京时间相对时间与完整悬浮提示准确处理今日、昨日、跨午夜、当年与往年', () => {
  const now = Date.parse('2026-12-30T01:00:00Z');
  const today = formatBeijingTimestamp('2026-12-29T16:30:00Z', { now });
  assert.equal(today.text, '今天 00:30');
  assert.equal(today.tooltip, '2026-12-30 00:30:00（北京时间）');
  const yesterday = formatBeijingTimestamp('2026-12-29T15:45:12Z', { now });
  assert.equal(yesterday.text, '昨天 23:45');
  assert.equal(yesterday.tooltip, '2026-12-29 23:45:12（北京时间）');
  const sameYear = formatBeijingTimestamp('2026-11-18T11:05:00Z', { now });
  assert.equal(sameYear.text, '11-18 19:05');
  const olderYear = formatBeijingTimestamp('2025-09-12T00:30:45Z', { now });
  assert.equal(olderYear.text, '2025-09-12 08:30');
  assert.equal(formatBeijingTimestamp(null, { now }).text, '从未登录');
});

test('搜索支持 300ms 防抖、真实回车键与 IME 组合态拦截、快速组合筛选不丢待搜邮箱及未应用自定义日期', async t => {
  const seenUrls = [];
  const { window, document } = mountAdmin(t, {
    fetchImpl: async url => {
      if (url === '/api/me') return json({ id: 'u-1', email: 'admin@example.test', role: 'admin' });
      if (url === '/api/auth/config') return json({});
      if (url.startsWith('/api/admin/users?')) {
        seenUrls.push(url);
        return json({
          users: [{ id: 'u-1', email: 'alice@example.test', role: 'admin', status: 'active', lastLoginAt: '2026-12-20T08:00:00Z' }],
          total: 1, page: 1, pageSize: 20,
        });
      }
      return json({ message: 'unexpected ' + url }, 404);
    },
  });
  await tick();

  const search = document.querySelector('#accounts-search');
  // IME Enter must NOT submit prematurely
  const beforeIme = seenUrls.length;
  search.value = 'ali';
  search.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
  assert.equal(seenUrls.length, beforeIme);

  // Real Enter keydown submits immediately despite multiple date inputs & no submit button
  search.value = 'alice';
  search.dispatchEvent(new window.Event('input', { bubbles: true }));
  search.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await tick(30);
  assert.match(seenUrls.at(-1), /q=alice/);
  const afterEnterCount = seenUrls.length;
  await tick(320);
  assert.equal(seenUrls.length, afterEnterCount, 'Enter must cancel debounce to avoid duplicate request');

  // Typing within 300ms + selecting role combines both without discarding pending email
  search.value = 'bob';
  search.dispatchEvent(new window.Event('input', { bubbles: true }));
  await tick(40);
  setSelect(window, document.querySelector('select[name="role"]'), 'admin');
  await tick(30);
  assert.equal(search.value, 'bob');
  assert.match(seenUrls.at(-1), /q=bob&role=admin/);
  const combinedCount = seenUrls.length;
  await tick(320);
  assert.equal(seenUrls.length, combinedCount, 'Pending debounce must not fire duplicate fetch after combined change');

  // Unapplied custom date draft is preserved when another filter changes
  setSelect(window, document.querySelector('select[name="login"]'), 'custom');
  document.querySelector('#accounts-login-from').value = '2026-12-01';
  setSelect(window, document.querySelector('select[name="status"]'), 'active');
  await tick();
  assert.equal(document.querySelector('select[name="login"]').value, 'custom');
  assert.equal(document.querySelector('.accounts-custom-dates').hidden, false);
  assert.equal(document.querySelector('#accounts-login-from').value, '2026-12-01');
  assert.equal(seenUrls.at(-1).includes('login=custom'), false);

  // Completing custom dates applies full combined filter
  document.querySelector('#accounts-login-to').value = '2026-12-30';
  document.querySelector('[data-action="apply-login-dates"]').click();
  await tick();
  assert.match(seenUrls.at(-1), /q=bob&role=admin&status=active&login=custom&from=2026-12-01&to=2026-12-30/);

  // Explicit reset clears both applied filters and custom draft
  document.querySelector('[data-action="reset-filters"]').click();
  await tick();
  assert.equal(search.value, '');
  assert.equal(document.querySelector('select[name="login"]').value, '');
  assert.equal(document.querySelector('.accounts-custom-dates').hidden, true);
});

test('加载中禁用过期行操作，且切换加载、空态、错误、无权与导航离开时彻底关闭机身菜单', async t => {
  let mode = 'ready';
  let slowRefresh = null;
  let patchCount = 0;
  const { window, document } = mountAdmin(t, {
    fetchImpl: async (url, init) => {
      if (url === '/api/me') return json({ id: 'u-1', email: 'admin@example.test', role: 'admin' });
      if (url === '/api/auth/config') return json({});
      if (url === '/api/smtp') return json({ enabled: false });
      if (url.startsWith('/api/admin/users?')) {
        if (mode === 'hold') { slowRefresh = deferred(); return slowRefresh.promise; }
        if (mode === 'empty') return json({ users: [], total: 0, page: 1, pageSize: 20 });
        if (mode === 'error') return json({ message: '暂时不可用' }, 503);
        if (mode === 'forbidden') return json({ message: '无权查看' }, 403);
        return json({
          users: [{ id: 'u-1', email: 'admin@example.test', role: 'admin', status: 'active', lastLoginAt: '2026-12-20T08:00:00Z' }],
          total: 1, page: 1, pageSize: 20,
        });
      }
      if (init?.method === 'PATCH') { patchCount++; return json({}); }
      return json({}, 404);
    },
  });
  await tick();
  stubDialogs(document);

  // Open row menu, trigger slow reload -> menu closes and stale row buttons are disabled
  document.querySelector('[data-action="more"][data-user-id="u-1"]').click();
  assert.ok(document.querySelector('.accounts-row-menu'));
  mode = 'hold';
  document.querySelector('#refresh').click();
  assert.equal(document.querySelector('.accounts-row-menu'), null);
  assert.equal(document.querySelector('[data-action="role"][data-user-id="u-1"]').disabled, true);
  assert.equal(document.querySelector('[data-history-trigger="email"][data-user-id="u-1"]').disabled, true);
  assert.equal(document.querySelector('[data-action="more"][data-user-id="u-1"]').disabled, true);
  document.querySelector('[data-action="role"][data-user-id="u-1"]').click();
  assert.equal(document.querySelector('dialog.user-action-dialog').hasAttribute('open'), false);
  assert.equal(patchCount, 0);

  // Resolve to empty -> menu stays closed; reopen on ready then transition to error, forbidden, navigation
  slowRefresh.resolve(json({ users: [], total: 0, page: 1, pageSize: 20 }));
  await tick();
  assert.equal(document.querySelector('.accounts-row-menu'), null);

  for (const nextMode of ['empty', 'error', 'forbidden']) {
    mode = 'ready';
    document.querySelector('#refresh').click();
    await tick();
    document.querySelector('[data-action="more"][data-user-id="u-1"]').click();
    assert.ok(document.querySelector('.accounts-row-menu'));
    mode = nextMode;
    document.querySelector('#refresh').click();
    await tick();
    assert.equal(document.querySelector('.accounts-row-menu'), null, `menu must close on ${nextMode}`);
  }

  mode = 'ready';
  document.querySelector('#refresh').click();
  await tick();
  document.querySelector('[data-action="more"][data-user-id="u-1"]').click();
  assert.ok(document.querySelector('.accounts-row-menu'));
  window.location.hash = '#smtp';
  window.dispatchEvent(new window.HashChangeEvent('hashchange'));
  await tick();
  assert.equal(document.querySelector('.accounts-row-menu'), null, 'menu must close on route navigation');
});

test('支持组合筛选、超期未登录语义、顶部刷新保留状态、窄屏面板与排序、分页 20/50/100 与过期响应防护', async t => {
  const seenUrls = [];
  let slowFirstFilter = null;
  let holdNext = false;
  const { window, document } = mountAdmin(t, {
    fetchImpl: async url => {
      if (url === '/api/me') return json({ id: 'u-1', email: 'admin@example.test', role: 'admin' });
      if (url === '/api/auth/config') return json({});
      if (url.startsWith('/api/admin/users?')) {
        seenUrls.push(url);
        if (holdNext) { holdNext = false; slowFirstFilter = deferred(); return slowFirstFilter.promise; }
        const parsed = new URL(url, 'http://127.0.0.1:8080');
        const page = Number(parsed.searchParams.get('page') || '1');
        const pageSize = Number(parsed.searchParams.get('pageSize') || '20');
        const q = parsed.searchParams.get('q') || '';
        if (q === 'nobody') return json({ users: [], total: 0, page, pageSize });
        return json({
          users: [{
            id: `u-p${page}`, email: q ? `${q}@example.test` : `user-p${page}@example.test`,
            role: parsed.searchParams.get('role') || 'user',
            status: parsed.searchParams.get('status') || 'active',
            lastLoginAt: parsed.searchParams.get('login') === 'never' ? null : '2026-12-20T08:00:00Z',
          }],
          total: 120, page, pageSize,
        });
      }
      return json({}, 404);
    },
  });
  await tick();

  const loginOpts = [...document.querySelector('select[name="login"]').options].map(o => [o.value, o.textContent]);
  assert.ok(loginOpts.some(([v, text]) => v === 'older30d' && text === '超过 30 天未登录'));
  assert.ok(loginOpts.some(([v, text]) => v === 'older90d' && text === '超过 90 天未登录'));
  setSelect(window, document.querySelector('select[name="role"]'), 'admin');
  await tick();
  setSelect(window, document.querySelector('select[name="login"]'), 'older30d');
  await tick();
  assert.match(document.querySelector('.accounts-chip[data-filter-key="login"]').textContent, /超过 30 天未登录/);

  const scrollCalls = [];
  window.scrollTo = (x, y) => scrollCalls.push([x, y]);
  Object.defineProperty(window, 'scrollY', { value: 360, configurable: true });
  document.querySelector('#refresh').click();
  await tick();
  assert.match(seenUrls.at(-1), /role=admin&login=older30d/);
  assert.deepEqual(scrollCalls.at(-1), [0, 360]);

  const toggleBtn = document.querySelector('[data-action="toggle-filter-panel"]');
  toggleBtn.click();
  assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true');
  setSelect(window, document.querySelector('select[name="narrowSort"]'), 'role:asc');
  await tick();
  assert.match(seenUrls.at(-1), /sort=role&order=asc/);

  document.querySelector('[data-sort-key="email"]').click();
  await tick();
  assert.match(seenUrls.at(-1), /sort=email&order=asc/);
  document.querySelector('[data-action="next-page"]').click();
  await tick();
  assert.match(seenUrls.at(-1), /page=2&pageSize=20/);
  setSelect(window, document.querySelector('select[name="pageSize"]'), '50');
  await tick();
  assert.match(seenUrls.at(-1), /page=1&pageSize=50/);
  setSelect(window, document.querySelector('select[name="pageSize"]'), '100');
  await tick();
  assert.match(seenUrls.at(-1), /page=1&pageSize=100/);

  holdNext = true;
  setSelect(window, document.querySelector('select[name="role"]'), 'admin');
  await tick();
  setSelect(window, document.querySelector('select[name="role"]'), 'user');
  await tick();
  slowFirstFilter.resolve(json({
    users: [{ id: 'stale', email: 'stale-admin@example.test', role: 'admin', status: 'active', lastLoginAt: null }],
    total: 1, page: 1, pageSize: 100,
  }));
  await tick();
  assert.doesNotMatch(document.querySelector('.accounts-table tbody').textContent, /stale-admin@example\.test/);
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
        if (failSaveOnce) { failSaveOnce = false; return json({ message: '请输入完整有效的 SMTP 设置' }, 422); }
        state = body.enabled ? { ...body, password: undefined } : { enabled: false };
        return json(state);
      }
      return json({}, 404);
    },
  });
  await tick();
  document.querySelector('.smtp-body button.primary').click();
  assert.equal(document.querySelector('#smtp-port').value, '465');
  const starttls = document.querySelector('input[name="secure"][value="starttls"]');
  starttls.checked = true;
  starttls.dispatchEvent(new window.Event('change'));
  assert.equal(document.querySelector('#smtp-port').value, '587');

  document.querySelector('.smtp-form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  assert.equal(savedBodies.length, 0);
  document.querySelector('#smtp-host').value = 'smtp.example.test';
  document.querySelector('#smtp-port').value = '587';
  document.querySelector('#smtp-user').value = 'mailer@example.test';
  document.querySelector('#smtp-from').value = 'noreply@example.test';
  document.querySelector('#smtp-password').value = 'secret-app-token-01';
  document.querySelector('.smtp-form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.equal(document.querySelector('.smtp-status-tag').textContent, '已启用');
  assert.equal(document.querySelector('#smtp-password').value, '');

  failSaveOnce = true;
  document.querySelector('#smtp-host').value = 'mail.example.test';
  document.querySelector('#smtp-password').value = 'secret-app-token-02';
  document.querySelector('.smtp-form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.match(document.querySelector('.smtp-feedback').textContent, /请输入完整有效的 SMTP 设置/);
  document.querySelector('.smtp-form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  stubDialogs(document);
  document.querySelector('.smtp-actions button.destructive').click();
  document.querySelector('dialog.confirmation button.danger').click();
  await tick();
  assert.deepEqual(savedBodies.at(-1), { enabled: false });
  assert.equal(document.querySelector('.smtp-status-tag').textContent, '未启用');
});

test('迟到的导航、权限检查与 401/403 响应不会覆盖新页面或回显密码', async t => {
  const slowUsers = deferred();
  const slowMeAfter403 = deferred();
  let meCount = 0;
  let smtpMode = 'ok';
  const { window, document } = mountAdmin(t, {
    fetchImpl: async url => {
      if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
      if (url === '/api/me') {
        meCount++;
        return meCount === 1 ? json({ id: 'a1', email: 'admin@example.test', role: 'admin' }) : slowMeAfter403.promise;
      }
      if (url.startsWith('/api/admin/users?')) return slowUsers.promise;
      if (url === '/api/smtp') {
        if (smtpMode === '403') return json({ message: '需要管理员权限' }, 403);
        return json({ enabled: false });
      }
      if (url === '/api/logout') return json({ ok: true });
      return json({}, 404);
    },
  });
  await tick();
  window.location.hash = '#smtp';
  window.dispatchEvent(new window.HashChangeEvent('hashchange'));
  await tick();
  slowUsers.resolve(json({ users: [{ id: 'late', email: 'late@example.test', role: 'user' }], total: 1, page: 1, pageSize: 20 }));
  await tick();
  assert.equal(document.querySelector('.accounts-table'), null);

  smtpMode = '403';
  document.querySelector('#refresh').click();
  await tick();
  document.querySelector('.chat-account-trigger').click();
  await tick();
  [...document.querySelectorAll('.account-dropdown-item')].find(el => el.textContent.includes('退出登录')).click();
  await tick();
  slowMeAfter403.resolve(json({ id: 'a1', email: 'admin@example.test', role: 'user' }));
  await tick();
  assert.match(document.querySelector('#login-title').textContent, /登录回声/);
});

test('管理员降权收到 403 时切换至无权访问管理台，401 清理密码并返回登录页', async t => {
  let save401 = false;
  const { window, document } = mountAdmin(t, {
    url: 'http://127.0.0.1:8080/admin#smtp',
    fetchImpl: async url => {
      if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
      if (url === '/api/me') return json({ id: 'a1', email: 'admin@example.test', role: 'admin' });
      if (url === '/api/smtp') return json({ enabled: true, host: 'smtp.example.test', port: 465, secure: true, user: 'u', from: 'u@example.test' });
      if (url === '/api/smtp/save' && save401) return json({ message: '请登录账号' }, 401);
      return json({}, 404);
    },
  });
  await tick();
  save401 = true;
  document.querySelector('#smtp-password').value = 'temp-secret-401';
  document.querySelector('.smtp-form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.equal(document.querySelector('#login').hidden, false);
  assert.match(document.querySelector('#login-error').textContent, /登录会话已过期/);

  let firstMe = true;
  const demoted = mountAdmin(t, {
    fetchImpl: async url => {
      if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
      if (url === '/api/me') {
        const r = firstMe ? 'admin' : 'user';
        firstMe = false;
        return json({ id: 'a1', email: 'admin@example.test', role: r });
      }
      if (url.startsWith('/api/admin/users?')) return json({ message: '需要管理员权限' }, 403);
      return json({}, 404);
    },
  });
  await tick();
  assert.equal(demoted.document.querySelector('#shell').hidden, true);
  assert.match(demoted.document.querySelector('#login-title').textContent, /无权访问管理台/);
});
