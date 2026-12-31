import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PASS_CODE, adminHtml, chatHtml, getAdminBundle, getChatBundle, json, mountEntry, tick,
} from './temporary-access-helpers.mjs';

const CONFIG = { chatUrl: 'http://127.0.0.1:9090/', adminUrl: 'http://127.0.0.1:5173/admin', travelDemo: false };
const ADMIN = { id: 'a1', email: 'admin@example.test', role: 'admin', mustChangePassword: false };
const USER = { id: 'u1', email: 'member@example.test', role: 'user', mustChangePassword: false };
const tempUser = (id, name, role) => ({
  id, email: null, role: 'user', mustChangePassword: false,
  temporaryAccess: { id: `p-${id}`, name, role, expiresAt: new Date(Date.now() + 7200e3).toISOString() },
});
const DEMO = tempUser('da1', '演示官', 'demo_admin');
const VISITOR = tempUser('tu1', '访客', 'user');

const mountApp = (t, kind, url, fetchImpl) => mountEntry(t, {
  html: kind === 'admin' ? adminHtml : chatHtml,
  bundle: kind === 'admin' ? getAdminBundle() : getChatBundle(),
  url,
  fetchImpl,
});

async function openMenu(document) {
  const trigger = document.querySelector('.chat-account-trigger');
  assert.ok(trigger, 'account trigger should be visible');
  trigger.click();
  await tick();
  return [...document.querySelectorAll('.account-dropdown-item')];
}

async function submitLogin(page, account) {
  if (account.temporaryAccess) {
    page.document.querySelector('.auth-tab[data-mode="pass"]').click();
    await tick();
    page.document.querySelector('#auth-pass-code').value = PASS_CODE;
  } else {
    page.document.querySelector('#auth-email').value = account.email;
    page.document.querySelector('#auth-password').value = 'Valid-Pass-2026!';
  }
  page.document.querySelector('#credentials').dispatchEvent(new page.window.Event('submit', { cancelable: true }));
  await tick();
}

function mockFetch(account, { signedIn = true, config = CONFIG, seen = null } = {}) {
  return async url => {
    seen?.push(url);
    if (url === '/api/me') return signedIn ? json(account) : json({ message: '请登录账号' }, 401);
    if (url === '/api/auth/config') return json(config);
    if (url === '/api/login') return json(account);
    if (url === '/api/me/profile') {
      return json({ displayName: account.temporaryAccess?.name || account.email, avatarUrl: null });
    }
    if (url.startsWith('/api/chat/threads')) return json({ threads: [] });
    if (url === '/api/admin/users') return json({ users: [] });
    return json({}, 404);
  };
}

test('5173 入口未登录 /admin、演示管理员通行证及根路径已登录管理员均进入网页对话，管理员强制改密仍阻断', async t => {
  for (const [url, account] of [['http://127.0.0.1:5173/admin', ADMIN], ['http://127.0.0.1:5173/', DEMO]]) {
    const seen = [];
    const page = mountApp(t, 'admin', url, mockFetch(account, { signedIn: false, seen }));
    await tick();
    await submitLogin(page, account);
    assert.deepEqual(page.navigated, [CONFIG.chatUrl]);
    assert.equal(page.document.querySelector('#shell').hidden, true);
    assert.equal(seen.some(u => /^\/api\/(?:knowledge|admin|demo|traces)/.test(u)), false);
  }

  const rooted = mountApp(t, 'admin', 'http://127.0.0.1:5173/', mockFetch(ADMIN));
  await tick();
  assert.deepEqual(rooted.navigated, [CONFIG.chatUrl]);

  const gated = mountApp(t, 'admin', 'http://127.0.0.1:5173/', mockFetch({ ...ADMIN, mustChangePassword: true }, { signedIn: false }));
  await tick();
  await submitLogin(gated, ADMIN);
  assert.deepEqual(gated.navigated, []);
  assert.match(gated.document.querySelector('#login-title').textContent, /请先更改临时密码/);
  assert.equal(gated.document.querySelector('.chat-account-trigger'), null);
});

test('对话端各角色登录后留在对话；仅正式管理员可见并点击「管理后台」，演示管理员保留「打开演示管理台」，其余不可见', async t => {
  for (const [account, expected, absent] of [[ADMIN, '管理后台', '打开演示管理台'], [DEMO, '打开演示管理台', '管理后台']]) {
    const page = mountApp(t, 'chat', CONFIG.chatUrl, mockFetch(account, { signedIn: false }));
    await tick();
    await submitLogin(page, account);
    assert.deepEqual(page.navigated, []);
    assert.equal(page.document.querySelector('main.chat').hidden, false);
    const items = await openMenu(page.document);
    const labels = items.map(el => el.textContent.trim());
    assert.ok(labels.includes(expected));
    assert.equal(labels.includes(absent), false);
    items.find(el => el.textContent.trim() === expected).click();
    await tick();
    assert.deepEqual(page.navigated, [CONFIG.adminUrl]);
  }

  for (const [account, config] of [[ADMIN, { chatUrl: CONFIG.chatUrl }], [USER, CONFIG], [VISITOR, CONFIG]]) {
    const page = mountApp(t, 'chat', CONFIG.chatUrl, mockFetch(account, { config }));
    await tick();
    const labels = (await openMenu(page.document)).map(el => el.textContent.trim());
    assert.equal(labels.includes('管理后台'), false);
    assert.equal(labels.includes('打开演示管理台'), false);
  }
});

test('已认证正式管理员直达或刷新 5173/admin#users 保留完整管理台，无权用户访问 /admin 时个人菜单无管理后台入口', async t => {
  const full = mountApp(t, 'admin', 'http://127.0.0.1:5173/admin#users', mockFetch(ADMIN));
  await tick();
  assert.deepEqual(full.navigated, []);
  assert.equal(full.document.querySelector('#shell').hidden, false);
  assert.equal(full.document.querySelector('#title').textContent, '用户管理');

  const denied = mountApp(t, 'admin', 'http://127.0.0.1:5173/admin', mockFetch(USER));
  await tick();
  assert.equal(denied.document.querySelector('#shell').hidden, true);
  assert.equal((await openMenu(denied.document)).some(el => el.textContent.includes('管理后台')), false);
});
