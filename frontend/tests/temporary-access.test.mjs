import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PASS_CODE, PASS_CODE_LOWER, adminHtml, chatHtml, deferred,
  getAdminBundle, getChatBundle, json, mountEntry, setTextInput, tick,
} from './temporary-access-helpers.mjs';

function createChatLoginFetch(expiresSoon, chatLogins, chatSeen) {
  return async (url, init) => {
    chatSeen.push(url);
    if (url === '/api/me') return json({ message: '请登录账号' }, 401);
    if (url === '/api/auth/config') return json({ adminUrl: 'http://127.0.0.1:8080/admin', travelDemo: true });
    if (url === '/api/login') {
      const body = JSON.parse(init.body);
      chatLogins.push(body);
      if (chatLogins.length === 1) return json({ message: '通行证无效或已失效。', code: 'TEMPORARY_ACCESS_INVALID' }, 401);
      return json({
        id: 'temp-u1', email: null, role: 'user', mustChangePassword: false,
        temporaryAccess: { id: 'p-1', name: '张面试', role: 'user', expiresAt: expiresSoon },
      });
    }
    if (url === '/api/me/profile') return json({ displayName: '张面试', avatarUrl: null });
    if (url.startsWith('/api/chat/threads')) return json({ threads: [] });
    return json({}, 404);
  };
}

async function assertAdminDeniedForTempUser(t, expiresSoon) {
  const adminSeen = [];
  const adminDenied = mountEntry(t, {
    html: adminHtml, bundle: getAdminBundle(), url: 'http://127.0.0.1:8080/admin',
    fetchImpl: async url => {
      adminSeen.push(url);
      if (url === '/api/me') {
        return json({
          id: 'temp-u1', email: null, role: 'user', mustChangePassword: false,
          temporaryAccess: { id: 'p-1', name: '张面试', role: 'user', expiresAt: expiresSoon },
        });
      }
      if (url === '/api/auth/config') {
        return json({
          adminUrl: 'http://127.0.0.1:8080/admin?leak=1#frag',
          chatUrl: 'http://127.0.0.1:9090/?from=admin#hash',
        });
      }
      if (url === '/api/me/profile') return json({ displayName: '张面试', avatarUrl: null });
      return json({}, 404);
    },
  });
  await tick();
  assert.equal(adminDenied.document.querySelector('#shell').hidden, true);
  assert.match(adminDenied.document.querySelector('#login-title').textContent, /无权访问管理台/);
  assert.match(adminDenied.document.querySelector('.auth-account-pill').textContent, /张面试/);
  assert.equal(adminSeen.some(u => u.includes('/api/knowledge') || u.includes('/api/admin/')), false);
}

test('双入口支持临时通行证手动输入登录、格式校验、401 报错与普通访客隔离路由', async t => {
  const chatLogins = [];
  const chatSeen = [];
  const expiresSoon = new Date(Date.now() + 18 * 60 * 1000).toISOString();
  const chat = mountEntry(t, {
    html: chatHtml, bundle: getChatBundle(), url: 'http://127.0.0.1:9090/',
    fetchImpl: createChatLoginFetch(expiresSoon, chatLogins, chatSeen),
  });
  await tick();
  chat.document.querySelector('.auth-tab[data-mode="pass"]').click();
  await tick();
  assert.match(chat.document.querySelector('#login-title').textContent, /临时通行证/);
  assert.equal(chat.document.querySelector('#auth-email').closest('.login-field').hidden, true);
  assert.equal(chat.document.querySelector('#auth-pass-code').closest('.login-field').hidden, false);

  chat.document.querySelector('#credentials').dispatchEvent(new chat.window.Event('submit', { cancelable: true }));
  assert.match(chat.document.querySelector('#auth-pass-code-error').textContent, /请输入临时通行证/);
  chat.document.querySelector('#auth-pass-code').value = 'bad-pass';
  chat.document.querySelector('#credentials').dispatchEvent(new chat.window.Event('submit', { cancelable: true }));
  assert.match(chat.document.querySelector('#auth-pass-code-error').textContent, /RP 开头/);
  assert.equal(chatLogins.length, 0);

  chat.document.querySelector('#auth-pass-code').value = PASS_CODE;
  chat.document.querySelector('#credentials').dispatchEvent(new chat.window.Event('submit', { cancelable: true }));
  await tick();
  assert.match(chat.document.querySelector('#login-error').textContent, /通行证无效或已失效/);

  chat.document.querySelector('#auth-pass-code').value = PASS_CODE_LOWER;
  chat.document.querySelector('#credentials').dispatchEvent(new chat.window.Event('submit', { cancelable: true }));
  await tick();
  assert.deepEqual(chatLogins[1], { code: PASS_CODE_LOWER });
  assert.equal(chat.document.querySelector('main.chat').hidden, false);
  assert.equal(chat.document.querySelector('.chat-account-name').textContent, '张面试');
  assert.match(chat.document.querySelector('.temp-expiry-pill').textContent, /分钟后到期/);
  assert.equal(chatSeen.some(u => u.includes('/api/travel')), false);

  chat.document.querySelector('.chat-account-trigger').click();
  await tick();
  const menuText = chat.document.querySelector('.account-dropdown-root').textContent;
  assert.match(menuText, /临时访客/);
  assert.match(menuText, /退出登录/);
  assert.doesNotMatch(menuText, /个人资料|更换头像|修改密码/);

  await assertAdminDeniedForTempUser(t, expiresSoon);
});

test('流式生成期间通行证被撤销时立即停止输出与后续受保护请求，并返回通行证登录页展示原因', async t => {
  const seenAfterRevoke = [];
  let revoked = false;
  const expiresAt = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
  const thread = { id: 't-1', title: '面试问答', updatedAt: '2026-12-20T09:00:00Z', pinned: false, status: null, requestId: null };
  let streamController;
  const encoder = new TextEncoder();

  const chat = mountEntry(t, {
    html: chatHtml, bundle: getChatBundle(), url: 'http://127.0.0.1:9090/',
    fetchImpl: async (url, init) => {
      if (revoked) seenAfterRevoke.push(url);
      if (url === '/api/me') {
        return json({
          id: 'temp-u2', email: null, role: 'user', mustChangePassword: false,
          temporaryAccess: { id: 'p-2', name: '王候选', role: 'user', expiresAt },
        });
      }
      if (url === '/api/me/profile') return json({ displayName: '王候选', avatarUrl: null });
      if (url === '/api/auth/config') return json({});
      if (url.startsWith('/api/chat/threads')) return json({ threads: [thread] });
      if (url.startsWith('/api/chat/history')) return json({ history: [], requests: [] });
      if (url === '/api/chat' && init?.method === 'POST') {
        const body = JSON.parse(init.body);
        const readable = new ReadableStream({
          start(controller) {
            streamController = controller;
            controller.enqueue(encoder.encode(JSON.stringify({ type: 'start', id: body.requestId, threadId: 't-1' }) + '\n'));
            controller.enqueue(encoder.encode(JSON.stringify({ type: 'delta', text: '正在整理回答…' }) + '\n'));
          },
        });
        return new Response(readable, { status: 200, headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8' } });
      }
      return json({}, 404);
    },
  });
  await tick();
  assert.equal(chat.document.querySelector('.temp-expiry-pill'), null, '>30m left hides warning');
  const q = chat.document.querySelector('#question');
  setTextInput(chat.window, q, '报销标准是什么？');
  chat.document.querySelector('#composer').dispatchEvent(new chat.window.Event('submit', { cancelable: true }));
  await tick();

  revoked = true;
  streamController.enqueue(encoder.encode(JSON.stringify({
    type: 'error', code: 'TEMPORARY_ACCESS_REVOKED', message: '临时通行证已撤销，请联系管理员。',
  }) + '\n'));
  streamController.close();
  await tick(40);

  assert.equal(chat.document.querySelector('#login').hidden, false);
  assert.equal(chat.document.querySelector('main.chat').hidden, true);
  assert.equal(chat.document.querySelector('.auth-tab[data-mode="pass"]').getAttribute('aria-selected'), 'true');
  assert.match(chat.document.querySelector('#login-error').textContent, /临时通行证已撤销/);
  assert.deepEqual(seenAfterRevoke, [], 'no protected requests fired after revocation frame');
});

function createDemoAdminFetch(seen, expiresSoon, traceId) {
  return async url => {
    seen.push(url);
    if (url === '/api/me') {
      return json({
        id: 'temp-da', email: null, role: 'user', mustChangePassword: false,
        temporaryAccess: { id: 'p-da', name: '面试演示官', role: 'demo_admin', expiresAt: expiresSoon },
      });
    }
    if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
    if (url === '/api/me/profile') return json({ displayName: '面试演示官', avatarUrl: null });
    if (url === '/api/demo/config') {
      return json({ modelMode: 'knowledge', knowledge: true, workflows: ['chat', 'knowledge', 'preferences', 'reminders', 'tasks'] });
    }
    if (url.startsWith('/api/traces/' + traceId)) {
      return json({
        id: traceId, platform: 'web', slot: null, started: 1734700000000, outcome: 'ended',
        events: [
          { id: traceId + ':1', at: 1734700000000, stage: 'model.request', status: 'submitted', bodyStatus: 'stored', detail: {} },
        ],
        truncated: false,
      });
    }
    if (url.startsWith('/api/traces')) {
      return json({
        rows: [{ id: traceId, platform: 'web', slot: null, started: 1734700000000, outcome: 'ended' }],
        next: null,
      });
    }
    return json({ message: 'unexpected ' + url }, 404);
  };
}

test('演示管理员在管理台仅可访问脱敏概览与本人请求追踪，越权路由不请求敏感接口', async t => {
  const seen = [];
  const expiresSoon = new Date(Date.now() + 20 * 60 * 1000).toISOString();
  const traceId = '22222222-2222-4222-8222-222222222222';
  const admin = mountEntry(t, {
    html: adminHtml, bundle: getAdminBundle(), url: 'http://127.0.0.1:8080/admin',
    fetchImpl: createDemoAdminFetch(seen, expiresSoon, traceId),
  });
  await tick();
  assert.equal(admin.document.querySelector('#shell').hidden, false);
  assert.equal(admin.document.querySelector('#title').textContent, '演示概览');
  assert.equal(admin.document.querySelector('.site-brand-tag').textContent, '演示管理台');
  assert.match(admin.document.querySelector('.temp-expiry-pill').textContent, /分钟后到期/);
  assert.match(admin.document.querySelector('#view').textContent, /知识库问答.*已启用.*网页对话/);
  assert.equal(admin.document.querySelector('#view a[href="http://127.0.0.1:9090/"]').textContent, '前往网页对话');

  const visibleNavHashes = [...admin.document.querySelectorAll('#masthead-drawer nav a')]
    .filter(a => !a.hidden)
    .map(a => a.hash);
  assert.deepEqual(visibleNavHashes, ['#demo', '#traces']);

  admin.window.location.hash = '#traces';
  admin.window.dispatchEvent(new admin.window.HashChangeEvent('hashchange'));
  await tick();
  assert.match(admin.document.querySelector('#view').textContent, new RegExp(traceId));
  admin.window.location.hash = `#traces?trace=${traceId}`;
  admin.window.dispatchEvent(new admin.window.HashChangeEvent('hashchange'));
  await tick();
  assert.match(admin.document.querySelector('#view').textContent, /演示管理员不可查看原始正文/);
  assert.equal(seen.some(u => u.includes('/body')), false);

  admin.window.location.hash = '#users';
  admin.window.dispatchEvent(new admin.window.HashChangeEvent('hashchange'));
  await tick();
  assert.match(admin.document.querySelector('#view').textContent, /演示管理员无权访问/);
  admin.window.location.hash = '#model';
  admin.window.dispatchEvent(new admin.window.HashChangeEvent('hashchange'));
  await tick();
  assert.match(admin.document.querySelector('#view').textContent, /演示管理员无权访问/);
  assert.equal(seen.some(u => u.includes('/api/model') || u.includes('/api/admin/')), false);

  // Unconfigured server mode displays 未启用模型 instead of obsolete fixed-reply copy
  const unconfigured = mountEntry(t, {
    html: adminHtml, bundle: getAdminBundle(), url: 'http://127.0.0.1:8080/admin',
    fetchImpl: async url => {
      if (url === '/api/me') {
        return json({
          id: 'temp-da', email: null, role: 'user', mustChangePassword: false,
          temporaryAccess: { id: 'p-da', name: '面试演示官', role: 'demo_admin', expiresAt: expiresSoon },
        });
      }
      if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
      if (url === '/api/me/profile') return json({ displayName: '面试演示官', avatarUrl: null });
      if (url === '/api/demo/config') return json({ modelMode: 'fixed', knowledge: false, workflows: ['chat'] });
      return json({ message: 'unexpected ' + url }, 404);
    },
  });
  await tick();
  assert.match(unconfigured.document.querySelector('#view').textContent, /未启用模型/);
  assert.doesNotMatch(unconfigured.document.querySelector('#view').textContent, /固定回复/);
});

async function assertChatCrossTabSwitch(t, expiresAt) {
  let active = 'A';
  const staleReminder = deferred();
  let reminderCb = null;
  const chat = mountEntry(t, {
    html: chatHtml, bundle: getChatBundle(), url: 'http://127.0.0.1:9090/',
    disableIntervals: false,
    fetchImpl: async (url, init) => {
      if (url === '/api/me') {
        if (active === 'A') {
          return json({ id: 'ta', email: null, role: 'user', temporaryAccess: { id: 'pa', name: '访客甲', role: 'user', expiresAt } });
        }
        if (active === 'B') {
          return json({ id: 'tb', email: null, role: 'user', temporaryAccess: { id: 'pb', name: '访客乙', role: 'user', expiresAt } });
        }
        return json({ id: 'uc', email: 'c@example.test', role: 'user', mustChangePassword: true });
      }
      if (url === '/api/auth/config') return json({});
      if (url === '/api/me/profile') return json({ displayName: active === 'A' ? '访客甲' : '访客乙', avatarUrl: null });
      if (url.startsWith('/api/chat/threads')) {
        const title = active === 'A' ? '甲的对话' : '乙的对话';
        const id = active === 'A' ? 'th-a' : 'th-b';
        return json({ threads: [{ id, title, updatedAt: '2026-12-20T09:00:00Z', pinned: false, status: null, requestId: null }] });
      }
      if (url.startsWith('/api/chat/history')) {
        const reply = active === 'A' ? '甲的私有回答' : '乙的私有回答';
        return json({ history: [{ question: '你好', reply }], requests: [] });
      }
      if (url === '/api/chat' && !init) return staleReminder.promise;
      return json({}, 404);
    },
  });
  const origSetInterval = chat.window.setInterval;
  chat.window.setInterval = (fn, ms) => {
    if (ms === 2000) { reminderCb = fn; return 99; }
    return origSetInterval(fn, ms);
  };
  await tick(40);
  assert.match(chat.document.querySelector('#messages').textContent, /甲的私有回答/);

  // Kick off reminder poll under A, then switch cookie to B in another tab and trigger /api/me via visibilitychange
  reminderCb?.();
  active = 'B';
  Object.defineProperty(chat.document, 'visibilityState', { value: 'visible', configurable: true });
  chat.document.dispatchEvent(new chat.window.Event('visibilitychange'));
  await tick(40);
  assert.equal(chat.document.querySelector('.chat-account-name').textContent, '访客乙');
  assert.match(chat.document.querySelector('#messages').textContent, /乙的私有回答/);
  assert.doesNotMatch(chat.document.querySelector('#messages').textContent, /甲的私有回答/);

  // Late reminder from old epoch must be discarded
  staleReminder.resolve(json({ reminders: [{ code: 'R-STALE', text: '旧身份的提醒内容' }] }));
  await tick(40);
  assert.doesNotMatch(chat.document.querySelector('#messages').textContent, /旧身份的提醒内容/);

  // Cookie switch to mustChangePassword account re-gates and clears chat
  active = 'C';
  chat.document.dispatchEvent(new chat.window.Event('visibilitychange'));
  await tick(40);
  assert.equal(chat.document.querySelector('main.chat').hidden, true);
  assert.match(chat.document.querySelector('#login-title').textContent, /请先更改临时密码/);
}

async function assertAdminCrossTabSwitch(t, expiresAt) {
  let active = 'DA1';
  const traceA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const traceB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const admin = mountEntry(t, {
    html: adminHtml, bundle: getAdminBundle(), url: 'http://127.0.0.1:8080/admin#traces',
    fetchImpl: async url => {
      if (url === '/api/me') {
        if (active === 'DA1') {
          return json({ id: 'da1', email: null, role: 'user', temporaryAccess: { id: 'p-da1', name: '演示官甲', role: 'demo_admin', expiresAt } });
        }
        if (active === 'DA2') {
          return json({ id: 'da2', email: null, role: 'user', temporaryAccess: { id: 'p-da2', name: '演示官乙', role: 'demo_admin', expiresAt } });
        }
        return json({ id: 'tu', email: null, role: 'user', temporaryAccess: { id: 'p-u', name: '普通访客丙', role: 'user', expiresAt } });
      }
      if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
      if (url === '/api/me/profile') return json({ displayName: active === 'DA1' ? '演示官甲' : '演示官乙', avatarUrl: null });
      if (url.startsWith('/api/traces')) {
        const id = active === 'DA1' ? traceA : traceB;
        return json({ rows: [{ id, platform: 'web', slot: null, started: 1734700000000, outcome: 'ended' }], next: null });
      }
      return json({}, 404);
    },
  });
  await tick(40);
  assert.match(admin.document.querySelector('#view').textContent, new RegExp(traceA));

  // Switch cookie to Demo Admin B -> clears A's traces and loads B's traces
  active = 'DA2';
  Object.defineProperty(admin.document, 'visibilityState', { value: 'visible', configurable: true });
  admin.document.dispatchEvent(new admin.window.Event('visibilitychange'));
  await tick(40);
  assert.equal(admin.document.querySelector('.chat-account-name').textContent, '演示官乙');
  assert.match(admin.document.querySelector('#view').textContent, new RegExp(traceB));
  assert.doesNotMatch(admin.document.querySelector('#view').textContent, new RegExp(traceA));

  // Switch cookie to ordinary temporary user -> clears traces and re-gates to forbidden notice
  active = 'USER';
  admin.document.dispatchEvent(new admin.window.Event('visibilitychange'));
  await tick(40);
  assert.equal(admin.document.querySelector('#shell').hidden, true);
  assert.equal(admin.document.querySelector('#view').textContent, '');
  assert.match(admin.document.querySelector('#login-title').textContent, /无权访问管理台/);
}

test('跨标签页切换 Cookie 身份时双端均清空旧消息或追踪、丢弃旧轮询并重新门控', async t => {
  const expiresAt = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
  await assertChatCrossTabSwitch(t, expiresAt);
  await assertAdminCrossTabSwitch(t, expiresAt);
});
