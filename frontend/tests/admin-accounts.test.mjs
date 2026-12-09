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

test('用户管理不依赖机器人或知识库接口，覆盖加载、列表、空态、错误重试与无修改按钮', async t => {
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
          { id: 'u-admin', email: 'admin@example.test', role: 'admin' },
          { id: 'u-member', email: 'member@example.test', role: 'user' },
        ] });
      }
      return json({ message: 'unexpected ' + url }, 404);
    },
  });
  await tick();
  assert.equal(seen.some(u => u.includes('/api/bots') || u.includes('/api/knowledge')), false);
  assert.match(document.querySelector('#view').textContent, /正在加载用户列表/);
  assert.equal(document.querySelector('#title').textContent, '用户管理');

  pending.resolve(json({ users: [
    { id: 'u-admin', email: 'admin@example.test', role: 'admin' },
    { id: 'u-member', email: 'member@example.test', role: 'user' },
  ] }));
  await tick();
  const rows = [...document.querySelectorAll('.users-table tbody tr')];
  assert.equal(rows.length, 2);
  assert.match(rows[0].textContent, /admin@example\.test.*管理员.*u-admin/);
  assert.match(rows[1].textContent, /member@example\.test.*普通用户.*u-member/);
  assert.equal(document.querySelectorAll('.users-panel button').length, 0);

  document.querySelector('#refresh').click();
  await tick();
  assert.match(document.querySelector('#view [role=alert]').textContent, /数据库暂不可用/);
  document.querySelector('#view button').click();
  await tick();
  assert.match(document.querySelector('#view').textContent, /暂无账号记录/);
  assert.equal(seen.some(u => u.includes('/api/bots') || u.includes('/api/knowledge')), false);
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
