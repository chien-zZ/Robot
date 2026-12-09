import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';

const { outputFiles: [bundle] } = buildSync({
  entryPoints: [fileURLToPath(new URL('../src/chat.js', import.meta.url))],
  bundle: true, format: 'esm', write: false,
});
const chatHtml = readFileSync(new URL('../chat.html', import.meta.url), 'utf8');
const tick = () => new Promise(resolve => setTimeout(resolve, 25));
const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { 'Content-Type': 'application/json' },
});

function createWorkspaceDom(url = 'http://127.0.0.1:9090/') {
  const dom = new JSDOM(chatHtml, { url, runScripts: 'outside-only' });
  const { window } = dom;
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.setInterval = () => 0;
  window.URL.createObjectURL = () => 'blob:http://localhost/avatar-preview';
  window.URL.revokeObjectURL = () => {};
  return dom;
}

function setField(window, el, value) {
  const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
  el.dispatchEvent(new window.Event('input', { bubbles: true }));
}

async function openAccountMenu(document, label) {
  document.querySelector('.chat-account-trigger').click();
  await tick();
  const item = [...document.querySelectorAll('.account-dropdown-item')].find(el => el.textContent.includes(label));
  assert.ok(item, `expected account menu item ${label}`);
  item.click();
  await tick();
}

test('遗留会话始终显示为“历史对话”，新建对话独立并首问后刷新标题，且切换隔离迟到响应', async () => {
  const dom = createWorkspaceDom('http://127.0.0.1:9090/#thread=t-2');
  const { window } = dom, { document } = window;
  let threads = [
    { id: 'legacy', title: '服务器任意标题', updatedAt: null },
    { id: 't-2', title: '差旅制度咨询', updatedAt: '2026-12-07T08:00:00Z' },
  ];
  let resolveSlowLegacy;
  const chatCalls = [];
  window.fetch = async (url, init) => {
    if (url === '/api/me') return json({ id: 'u1', email: 'lin@example.test', role: 'user' });
    if (url === '/api/me/profile') return json({ displayName: '林晓', avatarUrl: null });
    if (url === '/api/auth/config') return json({});
    if (url === '/api/chat/threads' && (!init || !init.method || init.method === 'GET')) return json({ threads });
    if (url === '/api/chat/threads' && init?.method === 'POST') {
      const created = { id: 't-new', title: null, updatedAt: '2026-12-07T09:00:00Z' };
      threads = [created, ...threads];
      return json({ thread: created });
    }
    if (url === '/api/chat/history?threadId=t-2') {
      return json({ history: [{ question: '机票报销要求', reply: '需提供电子行程单。' }] });
    }
    if (url === '/api/chat/history?threadId=legacy') {
      return new Promise(resolve => { resolveSlowLegacy = resolve; });
    }
    if (url === '/api/chat' && init?.method === 'POST') {
      const body = JSON.parse(init.body);
      chatCalls.push(body);
      threads = threads.map(t => (t.id === 't-new' ? { ...t, title: '年假天数规定' } : t));
      return json({ answer: '工作满一年可享五天年假。' });
    }
    return json({}, 404);
  };
  try {
    window.eval('"use strict";\n' + bundle.text);
    await tick();
    // Hash restored t-2 and legacy item is always labeled 历史对话 regardless of server title
    assert.equal(document.querySelector('#chat-thread-title').textContent, '差旅制度咨询');
    assert.match(document.querySelector('#messages').textContent, /电子行程单/);
    const labels = [...document.querySelectorAll('.chat-thread-item')].map(el => el.textContent.trim());
    assert.deepEqual(labels, ['历史对话', '差旅制度咨询']);

    // Click legacy (slow in-flight), then immediately click 新建对话
    document.querySelector('.chat-thread-item[data-thread-id="legacy"]').click();
    await tick();
    assert.ok(document.querySelector('#history-state.is-loading'));
    document.querySelector('.chat-new-thread-btn').click();
    await tick();
    assert.ok(document.querySelector('#empty'));
    assert.equal(document.querySelector('#chat-thread-title').textContent, '新对话');

    // Late legacy history resolves -> must NOT contaminate t-new
    resolveSlowLegacy(json({ history: [{ question: '旧会话内容', reply: '不应串入新对话' }] }));
    await tick();
    assert.doesNotMatch(document.querySelector('#messages').textContent, /旧会话内容|不应串入/);
    assert.ok(document.querySelector('#empty'));

    // First question in new thread refreshes title in sidebar
    setField(window, document.querySelector('#question'), '年假天数怎么算？');
    document.querySelector('#composer').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    assert.deepEqual(chatCalls, [{ question: '年假天数怎么算？', threadId: 't-new' }]);
    assert.match(document.querySelector('#messages').textContent, /五天年假/);
    assert.equal(document.querySelector('#chat-thread-title').textContent, '年假天数规定');
    assert.equal(document.querySelector('.chat-thread-item[data-thread-id="t-new"]').textContent.trim(), '年假天数规定');
  } finally { window.close(); }
});

test('侧栏覆盖加载、错误重试与 403 无权态，且窄屏 Ant Drawer 阻断底层对话交互', async () => {
  const dom = createWorkspaceDom();
  const { window } = dom, { document } = window;
  let attempts = 0;
  window.fetch = async url => {
    if (url === '/api/me') return json({ id: 'u1', email: 'lin@example.test', role: 'user' });
    if (url === '/api/me/profile') return json({ displayName: '林晓', avatarUrl: null });
    if (url === '/api/auth/config') return json({});
    if (url === '/api/chat/threads') {
      attempts += 1;
      if (attempts === 1) return json({ message: '列表服务暂不可用' }, 503);
      return json({ threads: [{ id: 'legacy', title: null, updatedAt: null }] });
    }
    if (url.startsWith('/api/chat/history')) return json({ history: [] });
    return json({}, 404);
  };
  try {
    window.eval('"use strict";\n' + bundle.text);
    await tick();
    assert.ok(document.querySelector('.sidebar-state.is-error'));
    assert.match(document.querySelector('.sidebar-state').textContent, /列表服务暂不可用/);
    document.querySelector('.sidebar-retry-btn').click();
    await tick();
    assert.equal(attempts, 2);
    assert.equal(document.querySelector('.chat-thread-item[data-thread-id="legacy"]').textContent.trim(), '历史对话');

    // Open narrow Ant Drawer -> underlying main.chat is inert
    document.querySelector('.chat-drawer-toggle').click();
    await tick();
    assert.equal(document.querySelector('main.chat').inert, true);
    assert.ok(document.querySelector('.chat-nav-drawer-section'), 'Ant Drawer panel should mount');
    assert.ok(document.querySelector('.chat-nav-drawer-section .chat-new-thread-btn'));
    document.querySelector('.chat-nav-drawer-close').click();
    await tick();
    assert.equal(document.querySelector('main.chat').inert, false);
  } finally { window.close(); }

  const dom403 = createWorkspaceDom();
  dom403.window.fetch = async url => {
    if (url === '/api/me') return json({ id: 'u1', email: 'lin@example.test', role: 'user' });
    if (url === '/api/me/profile') return json({ displayName: null, avatarUrl: null });
    if (url === '/api/auth/config') return json({});
    if (url === '/api/chat/threads') return json({ message: '无权访问对话列表' }, 403);
    return json({}, 404);
  };
  try {
    dom403.window.eval('"use strict";\n' + bundle.text);
    await tick();
    assert.ok(dom403.window.document.querySelector('.sidebar-state.is-forbidden'));
    assert.equal(dom403.window.document.querySelector('.sidebar-retry-btn'), null);
  } finally { dom403.window.close(); }
});

test('底部账号菜单支持修改个人资料、上传头像与失败提示、以及修改密码后返回登录页', async () => {
  const dom = createWorkspaceDom();
  const { window } = dom, { document } = window;
  const profilePosts = [], avatarPuts = [], passwordPosts = [];
  let avatarAttempts = 0, passwordAttempts = 0;
  window.fetch = async (url, init) => {
    if (url === '/api/me') return json({ id: 'u1', email: 'user@example.test', role: 'user' });
    if (url === '/api/auth/config') return json({});
    if (url === '/api/chat/threads') return json({ threads: [] });
    if (url === '/api/me/profile' && (!init || !init.method || init.method === 'GET')) {
      return json({ displayName: '旧昵称', avatarUrl: null });
    }
    if (url === '/api/me/profile' && init?.method === 'POST') {
      const body = JSON.parse(init.body);
      profilePosts.push(body);
      return json({ displayName: body.displayName, avatarUrl: null });
    }
    if (url === '/api/me/avatar' && init?.method === 'PUT') {
      avatarAttempts += 1;
      avatarPuts.push({ contentType: init.headers['Content-Type'], byteLength: init.body?.byteLength ?? 0 });
      if (avatarAttempts === 1) return json({ message: '图片尺寸超出限制' }, 422);
      return json({ displayName: '陈明', avatarUrl: '/api/me/avatar?v=2' });
    }
    if (url === '/api/me/password' && init?.method === 'POST') {
      passwordAttempts += 1;
      passwordPosts.push(JSON.parse(init.body));
      if (passwordAttempts === 1) return json({ message: '当前密码不正确', field: 'currentPassword' }, 422);
      return json({ ok: true });
    }
    return json({}, 404);
  };
  try {
    window.eval('"use strict";\n' + bundle.text);
    await tick();
    assert.equal(document.querySelector('.chat-account-name').textContent, '旧昵称');

    // 1. Update displayName
    await openAccountMenu(document, '个人资料');
    const nameInput = document.querySelector('#profile-display-name');
    setField(window, nameInput, '陈明');
    document.querySelector('.account-modal-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await tick();
    assert.deepEqual(profilePosts, [{ displayName: '陈明' }]);
    assert.equal(document.querySelector('.chat-account-name').textContent, '陈明');

    // 2. Upload avatar: reject unsupported file locally, handle server 422, then succeed
    await openAccountMenu(document, '更换头像');
    const fileInput = document.querySelector('#avatar-file-input');
    const badFile = new window.File(['text'], 'note.txt', { type: 'text/plain' });
    Object.defineProperty(fileInput, 'files', { value: [badFile], configurable: true });
    fileInput.dispatchEvent(new window.Event('change', { bubbles: true }));
    await tick();
    assert.match(document.querySelector('#avatar-upload-error').textContent, /仅支持 PNG/);

    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const goodFile = new window.File([pngBytes], 'avatar.png', { type: 'image/png' });
    goodFile.arrayBuffer = async () => pngBytes.buffer;
    Object.defineProperty(fileInput, 'files', { value: [goodFile], configurable: true });
    fileInput.dispatchEvent(new window.Event('change', { bubbles: true }));
    await tick();
    document.querySelector('.account-modal-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await tick();
    assert.match(document.querySelector('#avatar-upload-error').textContent, /图片尺寸超出限制/);

    document.querySelector('.account-modal-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await tick();
    assert.equal(avatarPuts[0].contentType, 'image/png');
    assert.equal(avatarPuts[0].byteLength, 8);
    assert.equal(document.querySelector('.chat-account-avatar img').getAttribute('src'), '/api/me/avatar?v=2');

    // 3. Change password: 422 field error preserves input, then 200 clears session and returns to login
    await openAccountMenu(document, '修改密码');
    setField(window, document.querySelector('#account-current-password'), 'wrong-old-pw');
    setField(window, document.querySelector('#account-new-password'), 'NewPass-2026!');
    setField(window, document.querySelector('#account-confirm-password'), 'NewPass-2026!');
    document.querySelector('.account-modal-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await tick();
    assert.match(document.querySelector('#account-current-password-error').textContent, /当前密码不正确/);

    setField(window, document.querySelector('#account-current-password'), 'old-correct-pw');
    document.querySelector('.account-modal-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await tick();
    assert.deepEqual(passwordPosts[1], { currentPassword: 'old-correct-pw', newPassword: 'NewPass-2026!' });
    assert.equal(document.querySelector('#login').hidden, false);
    assert.equal(document.querySelector('#auth-email').value, 'user@example.test');
    assert.match(document.querySelector('#auth-status').textContent, /密码已修改/);
  } finally { window.close(); }
});

test('迟到的 GET /api/chat/threads 不会撤销新建对话的选中态或覆盖新会话', async () => {
  const dom = createWorkspaceDom();
  const { window } = dom, { document } = window;
  let resolveInitialThreads;
  let threadGets = 0;
  const historyCalls = [];
  window.fetch = async (url, init) => {
    if (url === '/api/me') return json({ id: 'u1', email: 'lin@example.test', role: 'user' });
    if (url === '/api/me/profile') return json({ displayName: '林晓', avatarUrl: null });
    if (url === '/api/auth/config') return json({});
    if (url === '/api/chat/threads' && (!init || !init.method || init.method === 'GET')) {
      threadGets += 1;
      if (threadGets === 1) return new Promise(resolve => { resolveInitialThreads = resolve; });
      return json({
        threads: [
          { id: 't-fresh', title: null, updatedAt: '2026-12-08T05:00:00Z' },
          { id: 'legacy', title: '旧标题', updatedAt: null },
        ],
      });
    }
    if (url === '/api/chat/threads' && init?.method === 'POST') {
      return json({ thread: { id: 't-fresh', title: null, updatedAt: '2026-12-08T05:00:00Z' } });
    }
    if (url.startsWith('/api/chat/history')) {
      historyCalls.push(url);
      return json({ history: [{ question: '旧问', reply: '旧答' }] });
    }
    return json({}, 404);
  };
  try {
    window.eval('"use strict";\n' + bundle.text);
    await tick();
    assert.ok(document.querySelector('.sidebar-state.is-loading'));

    // User clicks 新建对话 while initial GET /api/chat/threads is still pending
    document.querySelector('.chat-new-thread-btn').click();
    await tick();
    assert.equal(document.querySelector('#chat-thread-title').textContent, '新对话');
    assert.ok(document.querySelector('.chat-thread-item[data-thread-id="t-fresh"][aria-current="true"]'));
    assert.ok(document.querySelector('#empty'));

    // Stale initial GET /api/chat/threads resolves late without t-fresh -> must be ignored
    resolveInitialThreads(json({ threads: [{ id: 'legacy', title: '旧标题', updatedAt: null }] }));
    await tick();
    assert.equal(document.querySelector('#chat-thread-title').textContent, '新对话');
    assert.ok(document.querySelector('.chat-thread-item[data-thread-id="t-fresh"][aria-current="true"]'));
    assert.ok(document.querySelector('#empty'));
    assert.deepEqual(historyCalls, []);
  } finally { window.close(); }
});

test('上一账号未完成的个人资料、头像或密码写入在切换账号后不会污染当前界面', async () => {
  const dom = createWorkspaceDom();
  const { window } = dom, { document } = window;
  let currentUser = { id: 'u-alice', email: 'alice@example.test', role: 'user' };
  let resolveAliceProfileWrite;
  let resolveAlicePasswordWrite;
  window.fetch = async (url, init) => {
    if (url === '/api/me') return json(currentUser);
    if (url === '/api/auth/config') return json({});
    if (url === '/api/chat/threads') return json({ threads: [] });
    if (url === '/api/logout') {
      currentUser = null;
      return json({ ok: true });
    }
    if (url === '/api/login') {
      const { email } = JSON.parse(init.body);
      currentUser = { id: 'u-bob', email, role: 'user' };
      return json(currentUser);
    }
    if (url === '/api/me/profile' && (!init || !init.method || init.method === 'GET')) {
      return json({ displayName: currentUser?.id === 'u-bob' ? 'Bob' : 'Alice', avatarUrl: null });
    }
    if (url === '/api/me/profile' && init?.method === 'POST') {
      return new Promise(resolve => { resolveAliceProfileWrite = resolve; });
    }
    if (url === '/api/me/password' && init?.method === 'POST') {
      return new Promise(resolve => { resolveAlicePasswordWrite = resolve; });
    }
    return json({}, 404);
  };
  try {
    window.eval('"use strict";\n' + bundle.text);
    await tick();
    assert.equal(document.querySelector('.chat-account-name').textContent, 'Alice');

    // Alice starts a slow profile update
    await openAccountMenu(document, '个人资料');
    setField(window, document.querySelector('#profile-display-name'), 'Alice-Updated');
    document.querySelector('.account-modal-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await tick();

    // Alice logs out (simulated via menu after closing modal) and Bob logs in
    document.querySelector('.ant-modal-close')?.click();
    await tick();
    await openAccountMenu(document, '退出登录');
    await tick();
    assert.equal(document.querySelector('#login').hidden, false);

    document.querySelector('#auth-email').value = 'bob@example.test';
    document.querySelector('#auth-password').value = 'bob-password-15-chars';
    document.querySelector('#credentials').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    assert.equal(document.querySelector('.chat-account-name').textContent, 'Bob');

    // Alice's stale profile write resolves late with Alice's name + avatar -> must NOT touch Bob
    resolveAliceProfileWrite(json({ displayName: 'Alice-Updated', avatarUrl: '/api/me/avatar?v=alice' }));
    await tick();
    assert.equal(document.querySelector('.chat-account-name').textContent, 'Bob');
    assert.equal(document.querySelector('.chat-account-avatar img'), null);
    assert.equal(document.querySelector('#login').hidden, true);

    // Repeat for slow password write resolving after account switch (must NOT log Bob out)
    await openAccountMenu(document, '修改密码');
    setField(window, document.querySelector('#account-current-password'), 'bob-password-15-chars');
    setField(window, document.querySelector('#account-new-password'), 'BobNew-2026!');
    setField(window, document.querySelector('#account-confirm-password'), 'BobNew-2026!');
    document.querySelector('.account-modal-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await tick();
    document.querySelector('.ant-modal-close')?.click();
    await tick();
    await openAccountMenu(document, '退出登录');
    await tick();
    document.querySelector('#auth-email').value = 'charlie@example.test';
    document.querySelector('#auth-password').value = 'charlie-password-15';
    document.querySelector('#credentials').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    assert.equal(document.querySelector('#login').hidden, true);

    resolveAlicePasswordWrite(json({ ok: true }));
    await tick();
    assert.equal(document.querySelector('#login').hidden, true);
    assert.equal(document.querySelector('main.chat').hidden, false);
  } finally { window.close(); }
});

test('窄屏样式通过显式单列网格与标题省略防止长对话标题撑破 375px 视口', () => {
  const css = readFileSync(new URL('../src/chat.css', import.meta.url), 'utf8');
  assert.match(css, /\.chat-page\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/s);
  assert.match(css, /\.chat\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/s);
  assert.match(css, /\.chat-title-copy\s*\{[^}]*min-width:\s*0[^}]*overflow:\s*hidden/s);
  assert.match(css, /\.chat-title h1\s*\{[^}]*text-overflow:\s*ellipsis/s);
});
