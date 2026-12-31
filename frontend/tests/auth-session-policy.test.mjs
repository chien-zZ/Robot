import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import { json, mountAdmin as mountUsersAdmin, setSelect, stubDialogs, tick } from './admin-accounts-helpers.mjs';
import { OAUTH_HOUR_OPTIONS } from './mcp-helpers.mjs';

const chatBundle = buildSync({
  entryPoints: [fileURLToPath(new URL('../src/chat.js', import.meta.url))],
  bundle: true, format: 'esm', write: false,
}).outputFiles[0].text;
const chatHtml = readFileSync(new URL('../chat.html', import.meta.url), 'utf8');

function mountChat(t, { url = 'http://127.0.0.1:9090/', fetchImpl }) {
  const dom = new JSDOM(chatHtml, { url, runScripts: 'outside-only' });
  const { window } = dom;
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.fetch = fetchImpl;
  window.__echoNavigate = () => {};
  window.eval('"use strict";\n' + chatBundle);
  t.after(() => dom.window.close());
  return { window, document: window.document };
}

test('全局网页登录有效期遵守服务端选项、支持保存与重加载，并区分网络故障、格式异常、422 与 403', async t => {
  let savedHours = 168;
  let getAttempt = 0;
  let failSave422 = true;
  const postBodies = [];
  const fetchImpl = async (url, init) => {
    if (url === '/api/me') return json({ id: 'a1', email: 'admin@example.test', role: 'admin' });
    if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
    if (url.startsWith('/api/admin/users?')) {
      return json({
        users: [{ id: 'a1', email: 'admin@example.test', role: 'admin', status: 'active', sessionCount: 1, online: true }],
        total: 1, page: 1, pageSize: 20,
      });
    }
    if (url === '/api/admin/session-policy' && init?.method === 'POST') {
      const body = JSON.parse(init.body);
      postBodies.push(body);
      if (failSave422) {
        failSave422 = false;
        return json({ message: '请选择有效的时长。', field: 'hours' }, 422);
      }
      savedHours = body.hours;
      return json({ hours: savedHours, options: OAUTH_HOUR_OPTIONS });
    }
    if (url === '/api/admin/session-policy') {
      getAttempt += 1;
      if (getAttempt === 1) throw new TypeError('Failed to fetch');
      if (getAttempt === 2) return json({ hours: 168, options: [] });
      if (getAttempt === 3) return json({ message: '禁止读取会话策略' }, 403);
      return json({ hours: savedHours, options: OAUTH_HOUR_OPTIONS });
    }
    return json({ message: 'unexpected ' + url }, 404);
  };

  const { window, document } = mountUsersAdmin(t, { fetchImpl });
  await tick();

  // Attempt 1: network error -> distinguishable retry without breaking accounts table
  assert.match(document.querySelector('.accounts-policy-panel [role=alert]').textContent, /网络连接失败/);
  assert.ok(document.querySelector('[data-action="retry-session-policy"]'));
  assert.equal(document.querySelectorAll('.accounts-table tbody tr').length, 1);

  // Attempt 2: malformed server response -> distinguishable format error + retry
  document.querySelector('[data-action="retry-session-policy"]').click();
  await tick();
  assert.match(document.querySelector('.accounts-policy-panel [role=alert]').textContent, /格式异常/);

  // Attempt 3: 403 forbidden -> distinct state with NO retry button
  document.querySelector('[data-action="retry-session-policy"]').click();
  await tick();
  assert.match(document.querySelector('.accounts-policy-panel [role=alert]').textContent, /禁止读取会话策略/);
  assert.equal(document.querySelector('[data-action="retry-session-policy"]'), null);

  // Reload recovers to ready state with exact backend option order
  document.querySelector('#refresh').click();
  await tick();
  const select = document.querySelector('#admin-session-policy-hours');
  assert.deepEqual([...select.options].map(o => [Number(o.value), o.textContent]), [
    [24, '24 小时（1 天）'],
    [72, '72 小时（3 天）'],
    [168, '168 小时（7 天）'],
    [336, '336 小时（14 天）'],
    [720, '720 小时（30 天）'],
  ]);
  assert.equal(select.value, '168');
  assert.equal(document.querySelector('[data-action="save-session-policy"]').disabled, true);

  // Select 24h -> 422 marks trigger invalid & preserves draft, retry succeeds
  setSelect(window, select, '24');
  assert.equal(document.querySelector('[data-action="save-session-policy"]').disabled, false);
  document.querySelector('.session-policy-form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.deepEqual(postBodies[0], { hours: 24 });
  assert.match(document.querySelector('.session-policy-feedback[role=alert]').textContent, /请选择有效的时长/);
  assert.equal(document.querySelector('.accounts-policy-panel .select-trigger').getAttribute('aria-invalid'), 'true');
  assert.equal(document.querySelector('#admin-session-policy-hours').value, '24');

  document.querySelector('.session-policy-form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.equal(savedHours, 24);
  assert.match(document.querySelector('.session-policy-feedback[role=status]').textContent, /24 小时（1 天）/);
  assert.equal(document.querySelector('[data-action="save-session-policy"]').disabled, true);

  // Reload page reflects persisted value
  const reloaded = mountUsersAdmin(t, { fetchImpl });
  await tick();
  assert.equal(reloaded.document.querySelector('#admin-session-policy-hours').value, '24');
});

test('用户列表区分在线多会话、离线但有有效会话与无会话，禁止强退本人，强退他人需确认并记录 sessions_revoked 审计', async t => {
  const usersData = [
    {
      id: '11111111-1111-4111-8111-111111111111', email: 'admin@example.test', role: 'admin', status: 'active',
      lastLoginAt: '2026-12-30T08:00:00Z', sessionCount: 2, lastActiveAt: '2026-12-31T01:59:00Z', online: true,
    },
    {
      id: '22222222-2222-4222-8222-222222222222', email: 'alice@example.test', role: 'user', status: 'active',
      lastLoginAt: '2026-12-31T01:00:00Z', sessionCount: 2, lastActiveAt: '2026-12-31T01:50:00Z', online: false,
    },
    {
      id: '33333333-3333-4333-8333-333333333333', email: 'idle@example.test', role: 'user', status: 'active',
      lastLoginAt: '2026-12-20T01:00:00Z', sessionCount: 0, lastActiveAt: null, online: false,
    },
  ];
  const signOutBodies = [];
  const eventsByUser = new Map();

  const { window, document } = mountUsersAdmin(t, {
    fetchImpl: async (url, init) => {
      if (url === '/api/me') return json({ id: usersData[0].id, email: usersData[0].email, role: 'admin' });
      if (url === '/api/auth/config') return json({});
      if (url === '/api/admin/session-policy') return json({ hours: 168, options: OAUTH_HOUR_OPTIONS });
      if (url.startsWith('/api/admin/users?')) {
        return json({ users: usersData.map(u => ({ ...u })), total: usersData.length, page: 1, pageSize: 20 });
      }
      const signOutMatch = /^\/api\/admin\/users\/([^/]+)\/sign-out$/.exec(url);
      if (signOutMatch && init?.method === 'POST') {
        const body = JSON.parse(init.body);
        signOutBodies.push({ id: signOutMatch[1], body });
        const target = usersData.find(u => u.id === signOutMatch[1]);
        target.sessionCount = 0;
        target.online = false;
        target.lastActiveAt = null;
        eventsByUser.set(target.id, [{
          id: 'ev-revoke-1', kind: 'sessions_revoked', occurredAt: '2026-12-31T02:00:00Z',
          actorEmail: 'admin@example.test', fromRole: null, toRole: null,
        }]);
        return json({ ok: true });
      }
      const evMatch = /^\/api\/admin\/users\/([^/]+)\/events\?/.exec(url);
      if (evMatch) return json({ events: eventsByUser.get(evMatch[1]) || [], nextCursor: null });
      return json({ message: 'unexpected ' + url }, 404);
    },
  });
  await tick();
  stubDialogs(document);

  const rows = [...document.querySelectorAll('.accounts-table tbody tr')];
  assert.match(rows[0].querySelector('.accounts-presence-cell').textContent, /在线.*2 个会话/);
  assert.match(rows[1].querySelector('.accounts-presence-cell').textContent, /离线.*2 个会话/);
  assert.match(rows[2].querySelector('.accounts-presence-cell').textContent, /离线.*无有效会话/);

  // Self row never offers sign-out even with active sessions
  document.querySelector(`[data-action="more"][data-user-id="${usersData[0].id}"]`).click();
  assert.equal(document.querySelector('.accounts-row-menu [data-action="sign-out"]'), null);

  // Zero-session row omits sign-out
  document.querySelector(`[data-action="more"][data-user-id="${usersData[2].id}"]`).click();
  assert.equal(document.querySelector('.accounts-row-menu [data-action="sign-out"]'), null);

  // Offline-with-valid-sessions user IS revocable after confirmation
  document.querySelector(`[data-action="more"][data-user-id="${usersData[1].id}"]`).click();
  const signOutItem = document.querySelector('.accounts-row-menu [data-action="sign-out"]');
  assert.ok(signOutItem);
  signOutItem.click();
  const dialog = document.querySelector('dialog.user-action-dialog');
  assert.equal(dialog.hasAttribute('open'), true);
  assert.match(dialog.textContent, /alice@example\.test.*2 个有效网页会话.*不会断开/);

  // Cancel leaves sessions untouched
  dialog.querySelector('button.secondary').click();
  assert.equal(signOutBodies.length, 0);

  // Confirm posts { confirmed: true } and refreshes presence to 0 sessions
  document.querySelector(`[data-action="more"][data-user-id="${usersData[1].id}"]`).click();
  document.querySelector('.accounts-row-menu [data-action="sign-out"]').click();
  dialog.querySelector('button.danger').click();
  await tick();
  assert.deepEqual(signOutBodies, [{ id: usersData[1].id, body: { confirmed: true } }]);
  assert.match(document.querySelector('.accounts-feedback').textContent, /已强制退出 alice@example\.test/);
  assert.match(document.querySelectorAll('.accounts-table tbody tr')[1].querySelector('.accounts-presence-cell').textContent, /无有效会话/);

  // History drawer lists & filters sessions_revoked audit event in Chinese
  document.querySelector(`[data-history-trigger="email"][data-user-id="${usersData[1].id}"]`).click();
  await tick();
  const drawer = document.querySelector('dialog.account-history-drawer');
  assert.match(drawer.textContent, /已强制退出全部会话/);
  assert.match(drawer.textContent, /操作人：admin@example\.test/);
  const kindSelect = drawer.querySelector('select[name="kind"]');
  assert.ok([...kindSelect.options].some(o => o.value === 'sessions_revoked' && o.textContent === '强制退出会话'));
  setSelect(window, kindSelect, 'sessions_revoked');
  await tick();
  assert.match(drawer.textContent, /已强制退出全部会话/);
});

test('管理端与对话端常规会话在后台重检遇到 401 时立即失权退出，支持重新登录，临时故障不误踢', async t => {
  // 1) Admin surface: transient 503 keeps session, 401 exits to login
  let adminMeState = 'ok';
  const admin = mountUsersAdmin(t, {
    fetchImpl: async url => {
      if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
      if (url === '/api/me') {
        if (adminMeState === '503') return json({ message: '暂不可用' }, 503);
        if (adminMeState === '401') return json({ message: '请登录账号' }, 401);
        return json({ id: 'a1', email: 'admin@example.test', role: 'admin' });
      }
      if (url === '/api/me/profile') return json({ displayName: '管理员', avatarUrl: null });
      if (url === '/api/admin/session-policy') return json({ hours: 168, options: OAUTH_HOUR_OPTIONS });
      if (url.startsWith('/api/admin/users?')) return json({ users: [], total: 0, page: 1, pageSize: 20 });
      return json({}, 404);
    },
  });
  await tick();
  assert.equal(admin.document.querySelector('#shell').hidden, false);

  adminMeState = '503';
  admin.window.dispatchEvent(new admin.window.Event('focus'));
  await tick();
  assert.equal(admin.document.querySelector('#shell').hidden, false);

  adminMeState = '401';
  Object.defineProperty(admin.document, 'visibilityState', { value: 'visible', configurable: true });
  admin.document.dispatchEvent(new admin.window.Event('visibilitychange'));
  await tick();
  assert.equal(admin.document.querySelector('#shell').hidden, true);
  assert.equal(admin.document.querySelector('#login').hidden, false);
  assert.match(admin.document.querySelector('#login-error').textContent, /登录会话已过期/);

  // 2) Chat surface: revoked session exits on focus/visibility recheck and allows fresh re-login
  let chatMeState = 'ok';
  const chat = mountChat(t, {
    fetchImpl: async (url, init) => {
      if (url === '/api/auth/config') return json({});
      if (url === '/api/me') {
        if (chatMeState === '401') return json({ message: '请登录账号' }, 401);
        return json({ id: 'u1', email: 'alice@example.test', role: 'user' });
      }
      if (url === '/api/login' && init?.method === 'POST') {
        chatMeState = 'ok';
        return json({ id: 'u1', email: 'alice@example.test', role: 'user' });
      }
      if (url === '/api/me/profile') return json({ displayName: 'Alice', avatarUrl: null });
      if (url.startsWith('/api/chat/threads')) return json({ threads: [] });
      if (url === '/api/chat' && !init) return json({ reminders: [] });
      return json({}, 404);
    },
  });
  await tick();
  assert.equal(chat.document.querySelector('main.chat').hidden, false);

  chatMeState = '401';
  chat.window.dispatchEvent(new chat.window.Event('focus'));
  await tick();
  assert.equal(chat.document.querySelector('main.chat').hidden, true);
  assert.equal(chat.document.querySelector('#login').hidden, false);

  // Re-login works cleanly
  chat.document.querySelector('#auth-email').value = 'alice@example.test';
  chat.document.querySelector('#auth-password').value = 'ValidPass-2026!';
  chat.document.querySelector('#credentials').dispatchEvent(new chat.window.Event('submit', { cancelable: true }));
  await tick();
  assert.equal(chat.document.querySelector('main.chat').hidden, false);
  assert.equal(chat.document.querySelector('#login').hidden, true);
});

test('对话端流式输出期间普通会话被管理员强制退出后立即终止并回到登录页', async t => {
  let streamCtrl;
  let revoked = false;
  const encoder = new TextEncoder();
  const chat = mountChat(t, {
    fetchImpl: async (url, init) => {
      if (url === '/api/auth/config') return json({});
      if (url === '/api/me') {
        return revoked ? json({ message: '请登录账号' }, 401) : json({ id: 'u1', email: 'alice@example.test', role: 'user' });
      }
      if (url === '/api/me/profile') return json({ displayName: 'Alice', avatarUrl: null });
      if (url.startsWith('/api/chat/threads')) return json({ threads: [] });
      if (url === '/api/chat' && init?.method === 'POST') {
        const body = JSON.parse(init.body);
        const readable = new ReadableStream({
          start(controller) {
            streamCtrl = controller;
            controller.enqueue(encoder.encode(JSON.stringify({ type: 'start', id: body.requestId, threadId: 't-1' }) + '\n'));
            controller.enqueue(encoder.encode(JSON.stringify({ type: 'delta', text: '正在整理答案…' }) + '\n'));
          },
        });
        return new Response(readable, { status: 200, headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8' } });
      }
      if (url.startsWith('/api/chat/requests/')) return json({ message: '请登录账号' }, 401);
      return json({}, 404);
    },
  });
  await tick();

  const question = chat.document.querySelector('#question');
  question.value = '差旅住宿标准是什么？';
  question.dispatchEvent(new chat.window.Event('input', { bubbles: true }));
  chat.document.querySelector('#composer').dispatchEvent(new chat.window.Event('submit', { cancelable: true }));
  await tick();
  assert.ok(streamCtrl);

  revoked = true;
  streamCtrl.close();
  await tick(40);
  assert.equal(chat.document.querySelector('main.chat').hidden, true);
  assert.equal(chat.document.querySelector('#login').hidden, false);
  assert.match(chat.document.querySelector('#login-error').textContent, /登录会话已过期/);
});

test('合并回归：对话优先登录后保留管理后台入口，后台重检正确处理身份切换、强制改密与通知页失权', async t => {
  const cfg = { chatUrl: 'http://127.0.0.1:9090/', adminUrl: 'http://127.0.0.1:5173/admin' };
  const adminAcc = { id: 'a1', email: 'admin@example.test', role: 'admin', mustChangePassword: false };
  const userAcc = { id: 'u1', email: 'member@example.test', role: 'user', mustChangePassword: false };
  let chatMe = null;

  const openAccountLabels = async doc => {
    doc.querySelector('.chat-account-trigger').click();
    await tick();
    return [...doc.querySelectorAll('.account-dropdown-item')].map(el => el.textContent.trim());
  };

  // 1) Chat-first admin login keeps admin in chat with 「管理后台」, handles revocation, re-login, demotion & forced password
  const chat = mountChat(t, {
    fetchImpl: async (url, init) => {
      if (url === '/api/auth/config') return json(cfg);
      if (url === '/api/me') return chatMe ? json(chatMe) : json({ message: '请登录账号' }, 401);
      if (url === '/api/login' && init?.method === 'POST') {
        chatMe = adminAcc;
        return json(adminAcc);
      }
      if (url === '/api/me/profile') return json({ displayName: chatMe?.email || '', avatarUrl: null });
      if (url.startsWith('/api/chat/threads')) return json({ threads: [] });
      if (url === '/api/chat' && !init) return json({ reminders: [] });
      return json({}, 404);
    },
  });
  await tick();
  chat.document.querySelector('#auth-email').value = adminAcc.email;
  chat.document.querySelector('#auth-password').value = 'ValidPass-2026!';
  chat.document.querySelector('#credentials').dispatchEvent(new chat.window.Event('submit', { cancelable: true }));
  await tick();
  assert.equal(chat.document.querySelector('main.chat').hidden, false);
  assert.ok((await openAccountLabels(chat.document)).includes('管理后台'));

  // Identity switches from admin -> regular user on focus recheck: 「管理后台」 disappears
  chatMe = userAcc;
  chat.window.dispatchEvent(new chat.window.Event('focus'));
  await tick();
  assert.equal((await openAccountLabels(chat.document)).includes('管理后台'), false);

  // Identity switches to mustChangePassword: chat hides and shows force password gate
  chatMe = { ...userAcc, mustChangePassword: true };
  chat.window.dispatchEvent(new chat.window.Event('focus'));
  await tick();
  assert.equal(chat.document.querySelector('main.chat').hidden, true);
  assert.match(chat.document.querySelector('#login-title').textContent, /请先更改临时密码/);

  // 2) Admin /admin denied notice & root fallback notice both monitor regular sessions for 401 and identity switch
  let adminMe = userAcc;
  const adminDenied = mountUsersAdmin(t, {
    url: 'http://127.0.0.1:5173/admin#users',
    fetchImpl: async url => {
      if (url === '/api/auth/config') return json(cfg);
      if (url === '/api/me') return adminMe ? json(adminMe) : json({ message: '请登录账号' }, 401);
      if (url === '/api/me/profile') return json({ displayName: adminMe?.email || '', avatarUrl: null });
      if (url === '/api/admin/session-policy') return json({ hours: 168, options: OAUTH_HOUR_OPTIONS });
      if (url.startsWith('/api/admin/users?')) return json({ users: [], total: 0, page: 1, pageSize: 20 });
      return json({}, 404);
    },
  });
  await tick();
  assert.equal(adminDenied.document.querySelector('#shell').hidden, true);
  assert.match(adminDenied.document.querySelector('#login-title').textContent, /无权访问管理台/);

  // Revocation while on /admin denied notice exits to login
  adminMe = null;
  adminDenied.window.dispatchEvent(new adminDenied.window.Event('focus'));
  await tick();
  assert.match(adminDenied.document.querySelector('#login-title').textContent, /登录回声/);
  assert.match(adminDenied.document.querySelector('#login-error').textContent, /登录会话已过期/);

  // Root signed-in notice (no chatUrl) preserves 「管理后台」 and exits on 401 recheck
  let rootMe = adminAcc;
  const rootNotice = mountUsersAdmin(t, {
    url: 'http://127.0.0.1:5173/',
    fetchImpl: async url => {
      if (url === '/api/auth/config') return json({ adminUrl: cfg.adminUrl });
      if (url === '/api/me') return rootMe ? json(rootMe) : json({ message: '请登录账号' }, 401);
      if (url === '/api/me/profile') return json({ displayName: adminAcc.email, avatarUrl: null });
      return json({}, 404);
    },
  });
  await tick();
  assert.match(rootNotice.document.querySelector('#login-title').textContent, /当前账号已登录/);
  assert.ok((await openAccountLabels(rootNotice.document)).includes('管理后台'));
  rootMe = null;
  rootNotice.window.dispatchEvent(new rootNotice.window.Event('focus'));
  await tick();
  assert.match(rootNotice.document.querySelector('#login-title').textContent, /登录回声/);
  assert.match(rootNotice.document.querySelector('#login-error').textContent, /登录会话已过期/);
});
