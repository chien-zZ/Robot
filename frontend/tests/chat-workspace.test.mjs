import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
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
const threadRow = (overrides = {}) => ({
  id: 'legacy', title: null, updatedAt: null, pinned: false, status: null, requestId: null, ...overrides,
});
const reqRow = (overrides = {}) => ({
  id: '11111111-1111-4111-8111-111111111111',
  threadId: 't-1',
  question: '出差住宿报销标准是什么？',
  mode: null,
  status: 'running',
  createdAt: '2026-12-09T09:00:00Z',
  updatedAt: '2026-12-09T09:00:00Z',
  answer: null,
  error: null,
  ...overrides,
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

async function openThreadMenu(document, threadId) {
  const trigger = document.querySelector(`.chat-thread-item[data-thread-id="${threadId}"] .chat-thread-menu-trigger`);
  assert.ok(trigger, `expected menu trigger for ${threadId}`);
  trigger.click();
  await tick();
  return [...document.querySelectorAll('.thread-dropdown-item')];
}

test('新建对话仅打开空草稿，快捷提问不建项，首问受理即现主题标题与运行态，切换与续订不停止任务', async () => {
  const dom = createWorkspaceDom('http://127.0.0.1:9090/#thread=t-2');
  const { window } = dom, { document } = window;
  let threads = [
    threadRow({ id: 'legacy', title: '服务器任意标题', updatedAt: null }),
    threadRow({ id: 't-2', title: '差旅制度咨询', updatedAt: '2026-12-07T08:00:00Z' }),
  ];
  let postThreadCalls = 0;
  let stopCalls = 0;
  let resumeCalls = 0;
  let resolveSlowLegacy;
  let activeController1, resumeController1;
  let req1Id;
  const tid1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const tidB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const chatCalls = [];

  window.fetch = async (url, init) => {
    if (url === '/api/me') return json({ id: 'u1', email: 'lin@example.test', role: 'user' });
    if (url === '/api/me/profile') return json({ displayName: '林晓', avatarUrl: null });
    if (url === '/api/auth/config') return json({});
    if (url === '/api/chat/threads' && init?.method === 'POST') {
      postThreadCalls += 1;
      return json({ thread: threadRow({ id: 'should-not-happen' }) });
    }
    if (url === '/api/chat/threads?lifecycle=durable') return json({ threads });
    if (url === '/api/chat/history?lifecycle=durable&threadId=t-2') {
      return json({ history: [{ question: '机票报销要求', reply: '需提供电子行程单。' }], requests: [] });
    }
    if (url === '/api/chat/history?lifecycle=durable&threadId=legacy') {
      return new Promise(resolve => { resolveSlowLegacy = resolve; });
    }
    if (url === `/api/chat/history?lifecycle=durable&threadId=${tid1}`) {
      return json({
        history: [],
        requests: [reqRow({ id: req1Id, threadId: tid1, question: '出差住宿报销标准是什么？', status: 'running' })],
      });
    }
    if (url === '/api/chat' && init?.method === 'POST') {
      const body = JSON.parse(init.body);
      chatCalls.push(body);
      if (chatCalls.length === 1) {
        req1Id = body.requestId;
        threads = [
          threadRow({ id: tid1, title: '出差住宿报销标准', updatedAt: '2026-12-09T10:00:00Z', status: 'running', requestId: req1Id }),
          ...threads,
        ];
        return new Response(new ReadableStream({
          start(c) {
            activeController1 = c;
            c.enqueue(new TextEncoder().encode(`{"type":"start","id":"${req1Id}","threadId":"${tid1}"}\n`));
          },
        }), { headers: { 'Content-Type': 'application/x-ndjson' } });
      }
      const reqBId = body.requestId;
      threads = [
        threadRow({ id: tidB, title: '休假咨询', updatedAt: '2026-12-09T10:01:00Z', status: 'running', requestId: reqBId }),
        ...threads,
      ];
      return new Response(new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(`{"type":"start","id":"${reqBId}","threadId":"${tidB}"}\n`));
        },
      }), { headers: { 'Content-Type': 'application/x-ndjson' } });
    }
    if (url.endsWith('/stop')) {
      stopCalls += 1;
      return json({}, 500);
    }
    if (url === `/api/chat/requests/${req1Id}/resume`) {
      resumeCalls += 1;
      return new Response(new ReadableStream({
        start(c) {
          resumeController1 = c;
          c.enqueue(new TextEncoder().encode(`{"type":"start","id":"${req1Id}","threadId":"${tid1}"}\n`));
        },
      }), { headers: { 'Content-Type': 'application/x-ndjson' } });
    }
    return json({}, 404);
  };
  try {
    window.eval('"use strict";\n' + bundle.text);
    await tick();
    assert.equal(document.querySelector('#chat-thread-title').textContent, '差旅制度咨询');
    assert.deepEqual([...document.querySelectorAll('.chat-thread-item')].map(el => el.textContent.trim()), ['历史对话', '差旅制度咨询']);

    // Click legacy (slow), then click 新建对话 repeatedly -> opens blank draft, zero POST /threads
    document.querySelector('.chat-thread-item[data-thread-id="legacy"]').click();
    await tick();
    document.querySelector('.chat-new-thread-btn').click();
    document.querySelector('.chat-new-thread-btn').click();
    await tick();
    assert.equal(postThreadCalls, 0, 'New Chat must never call POST /api/chat/threads');
    assert.ok(document.querySelector('#empty'));
    assert.equal(document.querySelectorAll('.chat-thread-item').length, 2);

    // Late legacy history resolves -> must NOT contaminate blank draft
    resolveSlowLegacy(json({ history: [{ question: '旧会话内容', reply: '不应串入草稿' }], requests: [] }));
    await tick();
    assert.doesNotMatch(document.querySelector('#messages').textContent, /旧会话内容|不应串入/);

    // Clicking a quick prompt ONLY fills composer -> still 2 sidebar rows
    const promptChip = [...document.querySelectorAll('.suggestion-chip')].find(el => el.textContent.includes('提交周报'));
    assert.ok(promptChip, 'quick prompt chip should exist');
    promptChip.click();
    await tick();
    assert.equal(document.querySelector('#question').value, '帮我设一个明天上午九点的提醒，提交周报');
    assert.equal(document.querySelectorAll('.chat-thread-item').length, 2);
    assert.equal(chatCalls.length, 0);

    // Submit quick prompt -> immediately appears in sidebar with topic title + spinner BEFORE any reply
    document.querySelector('#composer').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    assert.equal(chatCalls.length, 1);
    assert.equal(chatCalls[0].threadId, undefined);
    const row1 = document.querySelector(`.chat-thread-item[data-thread-id="${tid1}"]`);
    assert.ok(row1, 'first accepted send must immediately render sidebar row');
    assert.equal(row1.textContent.trim(), '出差住宿报销标准');
    assert.ok(row1.querySelector('.chat-thread-spinner'), 'running thread must display right-side spinner');

    // Emit draft delta on thread 1, then switch to t-2 and New Chat -> NO /stop call, spinner remains on tid1
    activeController1.enqueue(new TextEncoder().encode('{"type":"delta","text":"未审核草稿"}\n'));
    await setImmediate();
    document.querySelector('.chat-thread-item[data-thread-id="t-2"]').click();
    await tick();
    assert.equal(stopCalls, 0, 'switching threads must NOT stop running job');
    assert.ok(document.querySelector(`.chat-thread-item[data-thread-id="${tid1}"] .chat-thread-spinner`), 'spinner stays visible while viewing another thread');

    // Start a second concurrent thread from blank draft -> BOTH threads show spinners simultaneously!
    document.querySelector('.chat-new-thread-btn').click();
    await tick();
    setField(window, document.querySelector('#question'), '年假怎么请？');
    document.querySelector('#composer').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    assert.ok(document.querySelector(`.chat-thread-item[data-thread-id="${tid1}"] .chat-thread-spinner`));
    assert.ok(document.querySelector(`.chat-thread-item[data-thread-id="${tidB}"] .chat-thread-spinner`));

    // Switch back to tid1 -> calls /resume, does NOT replay draft, shows approved answer on done
    document.querySelector(`.chat-thread-item[data-thread-id="${tid1}"]`).click();
    await tick();
    assert.equal(resumeCalls, 1);
    assert.doesNotMatch(document.querySelector('#messages').textContent, /未审核草稿/, 'resume must not replay draft');
    assert.match(document.querySelector('article [role=status]').textContent, /正在后台生成/);

    threads = threads.map(t => (t.id === tid1 ? { ...t, status: 'completed' } : t));
    resumeController1.enqueue(new TextEncoder().encode('{"type":"done","answer":"一线城市 600 元/晚。"}\n'));
    resumeController1.close();
    await tick();
    assert.match(document.querySelector('#messages').textContent, /一线城市 600 元\/晚/);
    assert.equal(document.querySelector(`.chat-thread-item[data-thread-id="${tid1}"] .chat-thread-spinner`), null);
    assert.ok(document.querySelector(`.chat-thread-item[data-thread-id="${tidB}"] .chat-thread-spinner`), 'other running thread keeps its spinner');
  } finally { window.close(); }
});

test('侧栏上下文菜单支持置顶、取消置顶与确认删除，无归档，并阻止删除运行中会话', async () => {
  const dom = createWorkspaceDom();
  const { window } = dom, { document } = window;
  let threads = [
    threadRow({ id: 't-a', title: '最新会话', updatedAt: '2026-12-09T11:00:00Z', pinned: false, status: 'completed' }),
    threadRow({ id: 't-b', title: '较早会话', updatedAt: '2026-12-09T09:00:00Z', pinned: false, status: 'completed' }),
    threadRow({ id: 't-run', title: '生成中会话', updatedAt: '2026-12-09T08:00:00Z', pinned: false, status: 'running', requestId: '99999999-9999-4999-8999-999999999999' }),
  ];
  const pinCalls = [];
  const deleteCalls = [];
  let force409Once = true;

  window.fetch = async (url, init) => {
    if (url === '/api/me') return json({ id: 'u1', email: 'lin@example.test', role: 'user' });
    if (url === '/api/me/profile') return json({ displayName: '林晓', avatarUrl: null });
    if (url === '/api/auth/config') return json({});
    if (url === '/api/chat/threads?lifecycle=durable') return json({ threads });
    if (url.startsWith('/api/chat/history')) return json({ history: [], requests: [] });
    if (url === '/api/chat/threads/t-b/pin' && init?.method === 'POST') {
      const body = JSON.parse(init.body);
      pinCalls.push(body);
      threads = threads.map(t => (t.id === 't-b' ? { ...t, pinned: body.pinned } : t))
        .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
      return json({ thread: threads.find(t => t.id === 't-b') });
    }
    if (url === '/api/chat/threads/t-a/delete' && init?.method === 'POST') {
      const body = JSON.parse(init.body);
      deleteCalls.push(body);
      if (force409Once) {
        force409Once = false;
        return json({ message: '会话正在生成，请先停止回答。' }, 409);
      }
      threads = threads.filter(t => t.id !== 't-a');
      return json({ threadId: 't-a' });
    }
    return json({}, 404);
  };
  try {
    window.eval('"use strict";\n' + bundle.text);
    await tick();

    // Verify menu items on running thread: pin + disabled delete, NO archive
    const runItems = await openThreadMenu(document, 't-run');
    const runLabels = runItems.map(el => el.textContent.trim());
    assert.deepEqual(runLabels, ['置顶对话', '删除对话']);
    assert.ok(runItems[1].classList.contains('is-disabled'), 'delete should be disabled while running');

    // Pin t-b -> server re-sorts t-b to top
    const bItems = await openThreadMenu(document, 't-b');
    bItems[0].click();
    await tick();
    assert.deepEqual(pinCalls, [{ pinned: true }]);
    assert.deepEqual([...document.querySelectorAll('.chat-thread-item')].map(el => el.dataset.threadId), ['t-b', 't-a', 't-run']);
    assert.equal(document.querySelector('.chat-thread-item[data-thread-id="t-b"]').dataset.pinned, 'true');

    // Unpin t-b -> returns to server order
    const bItems2 = await openThreadMenu(document, 't-b');
    assert.equal(bItems2[0].textContent.trim(), '取消置顶');
    bItems2[0].click();
    await tick();
    assert.deepEqual(pinCalls, [{ pinned: true }, { pinned: false }]);
    assert.deepEqual([...document.querySelectorAll('.chat-thread-item')].map(el => el.dataset.threadId), ['t-a', 't-b', 't-run']);

    // Confirmed delete on active thread t-a: first returns 409 inline error, second succeeds and switches to blank draft
    const aItems = await openThreadMenu(document, 't-a');
    aItems[1].click();
    await tick();
    const confirmBtn = document.querySelector('.thread-delete-confirm-btn');
    assert.ok(confirmBtn, 'delete confirmation modal should open');
    confirmBtn.click();
    await tick();
    assert.match(document.querySelector('.thread-delete-modal-body [role=alert]').textContent, /会话正在生成/);

    document.querySelector('.thread-delete-confirm-btn').click();
    await tick();
    assert.deepEqual(deleteCalls, [{ confirmed: true }, { confirmed: true }]);
    assert.equal(document.querySelector('.chat-thread-item[data-thread-id="t-a"]'), null);
    assert.ok(document.querySelector('#empty'), 'deleting active thread returns cleanly to blank draft');
  } finally { window.close(); }
});

test('侧栏覆盖加载、错误重试与 403 无权态，且窄屏 Ant Drawer 阻断底层对话交互并在新建对话时打开空草稿', async () => {
  const dom = createWorkspaceDom();
  const { window } = dom, { document } = window;
  let attempts = 0;
  window.fetch = async url => {
    if (url === '/api/me') return json({ id: 'u1', email: 'lin@example.test', role: 'user' });
    if (url === '/api/me/profile') return json({ displayName: '林晓', avatarUrl: null });
    if (url === '/api/auth/config') return json({});
    if (url === '/api/chat/threads?lifecycle=durable') {
      attempts += 1;
      if (attempts === 1) return json({ message: '列表服务暂不可用' }, 503);
      return json({ threads: [threadRow({ id: 'legacy' })] });
    }
    if (url.startsWith('/api/chat/history')) return json({ history: [{ question: '旧问', reply: '旧答' }], requests: [] });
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

    // Open narrow Ant Drawer -> underlying main.chat is inert; clicking 新建对话 closes drawer & opens blank draft
    document.querySelector('.chat-drawer-toggle').click();
    await tick();
    assert.equal(document.querySelector('main.chat').inert, true);
    assert.ok(document.querySelector('.chat-nav-drawer-section'));
    document.querySelector('.chat-nav-drawer-section .chat-new-thread-btn').click();
    await tick();
    assert.equal(document.querySelector('main.chat').inert, false);
    assert.ok(document.querySelector('#empty'));
  } finally { window.close(); }

  const dom403 = createWorkspaceDom();
  dom403.window.fetch = async url => {
    if (url === '/api/me') return json({ id: 'u1', email: 'lin@example.test', role: 'user' });
    if (url === '/api/me/profile') return json({ displayName: null, avatarUrl: null });
    if (url === '/api/auth/config') return json({});
    if (url === '/api/chat/threads?lifecycle=durable') return json({ message: '无权访问对话列表' }, 403);
    return json({}, 404);
  };
  try {
    dom403.window.eval('"use strict";\n' + bundle.text);
    await tick();
    assert.ok(dom403.window.document.querySelector('.sidebar-state.is-forbidden'));
    assert.equal(dom403.window.document.querySelector('.sidebar-retry-btn'), null);
  } finally { dom403.window.close(); }
});

test('迟到的 GET /api/chat/threads 不会劫持用户显式打开的空草稿', async () => {
  const dom = createWorkspaceDom();
  const { window } = dom, { document } = window;
  let resolveInitialThreads;
  const historyCalls = [];
  window.fetch = async url => {
    if (url === '/api/me') return json({ id: 'u1', email: 'lin@example.test', role: 'user' });
    if (url === '/api/me/profile') return json({ displayName: '林晓', avatarUrl: null });
    if (url === '/api/auth/config') return json({});
    if (url === '/api/chat/threads?lifecycle=durable') {
      return new Promise(resolve => { resolveInitialThreads = resolve; });
    }
    if (url.startsWith('/api/chat/history')) {
      historyCalls.push(url);
      return json({ history: [{ question: '旧问', reply: '旧答' }], requests: [] });
    }
    return json({}, 404);
  };
  try {
    window.eval('"use strict";\n' + bundle.text);
    await tick();
    assert.ok(document.querySelector('.sidebar-state.is-loading'));
    document.querySelector('.chat-new-thread-btn').click();
    await tick();
    assert.ok(document.querySelector('#empty'));

    resolveInitialThreads(json({ threads: [threadRow({ id: 'legacy', title: '旧标题' })] }));
    await tick();
    assert.ok(document.querySelector('#empty'), 'late threads load must keep explicit blank draft');
    assert.equal(document.querySelector('.chat-thread-item[data-thread-id="legacy"]').getAttribute('aria-current'), null);
    assert.deepEqual(historyCalls, []);
  } finally { window.close(); }
});

test('账号菜单个人资料、头像上传与修改密码在持久对话模式下保持正常', async () => {
  const dom = createWorkspaceDom();
  const { window } = dom, { document } = window;
  const profilePosts = [], avatarPuts = [], passwordPosts = [];
  let avatarAttempts = 0, passwordAttempts = 0;
  window.fetch = async (url, init) => {
    if (url === '/api/me') return json({ id: 'u1', email: 'user@example.test', role: 'user' });
    if (url === '/api/auth/config') return json({});
    if (url === '/api/chat/threads?lifecycle=durable') return json({ threads: [] });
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
    await openAccountMenu(document, '个人资料');
    setField(window, document.querySelector('#profile-display-name'), '陈明');
    document.querySelector('.account-modal-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await tick();
    assert.deepEqual(profilePosts, [{ displayName: '陈明' }]);
    assert.equal(document.querySelector('.chat-account-name').textContent, '陈明');

    await openAccountMenu(document, '更换头像');
    const fileInput = document.querySelector('#avatar-file-input');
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
    assert.equal(document.querySelector('.chat-account-avatar img').getAttribute('src'), '/api/me/avatar?v=2');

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
    assert.equal(document.querySelector('#login').hidden, false);
  } finally { window.close(); }
});

test('静默刷新遇到 503 暴露可恢复重试提示，遇到 403 清空未授权数据并展示无权态', async () => {
  const dom = createWorkspaceDom();
  const { window } = dom, { document } = window;
  let threadsCall = 0;
  let mode = 'ok';
  let threads = [
    threadRow({ id: 't-1', title: '报销制度咨询', updatedAt: '2026-12-09T10:00:00Z', pinned: false, status: 'completed' }),
  ];
  window.fetch = async (url, init) => {
    if (url === '/api/me') return json({ id: 'u1', email: 'lin@example.test', role: 'user' });
    if (url === '/api/me/profile') return json({ displayName: '林晓', avatarUrl: null });
    if (url === '/api/auth/config') return json({});
    if (url === '/api/chat/threads?lifecycle=durable') {
      threadsCall += 1;
      if (mode === '503') return json({ message: '侧栏同步服务暂时不可用' }, 503);
      if (mode === '403') return json({ message: '当前账号权限已撤销' }, 403);
      return json({ threads });
    }
    if (url.startsWith('/api/chat/history')) {
      return json({ history: [{ question: '机密问题', reply: '机密回复' }], requests: [] });
    }
    if (url === '/api/chat/threads/t-1/pin' && init?.method === 'POST') {
      threads = threads.map(t => ({ ...t, pinned: true }));
      return json({ thread: threads[0] });
    }
    return json({}, 404);
  };
  try {
    window.eval('"use strict";\n' + bundle.text);
    await tick();
    assert.equal(document.querySelectorAll('.chat-thread-item').length, 1);
    assert.match(document.querySelector('#messages').textContent, /机密回复/);

    // Trigger quiet refresh failure with 503 via pin -> existing rows stay, recoverable refresh error + retry shown
    mode = '503';
    const items = await openThreadMenu(document, 't-1');
    items[0].click();
    await tick();
    assert.equal(document.querySelectorAll('.chat-thread-item').length, 1, '503 quiet refresh should retain existing list');
    assert.match(document.querySelector('.sidebar-refresh-error').textContent, /侧栏同步服务暂时不可用/);
    const retryBtn = document.querySelector('.sidebar-refresh-retry-btn');
    assert.ok(retryBtn, '503 quiet refresh must offer manual retry button');

    // Manual retry succeeds -> clears refresh error
    mode = 'ok';
    retryBtn.click();
    await tick();
    assert.equal(document.querySelector('.sidebar-refresh-error'), null);

    // Trigger quiet refresh failure with 403 -> clears unauthorized list, transcript, hash, shows forbidden state
    mode = '403';
    const items2 = await openThreadMenu(document, 't-1');
    items2[0].click();
    await tick();
    assert.equal(document.querySelectorAll('.chat-thread-item').length, 0, '403 must clear unauthorized sidebar rows');
    assert.doesNotMatch(document.querySelector('#messages').textContent, /机密/, '403 must clear unauthorized transcript');
    assert.ok(document.querySelector('.sidebar-state.is-forbidden'));
    assert.ok(document.querySelector('#history-state.is-forbidden'));
    assert.equal(document.querySelector('.sidebar-retry-btn'), null);
    assert.ok(threadsCall >= 4);
  } finally { window.close(); }
});

test('窄屏样式通过显式单列网格与标题省略防止长对话标题撑破 375px 视口', () => {
  const css = readFileSync(new URL('../src/chat.css', import.meta.url), 'utf8');
  assert.match(css, /\.chat-page\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/s);
  assert.match(css, /\.chat\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/s);
  assert.match(css, /\.chat-title-copy\s*\{[^}]*min-width:\s*0[^}]*overflow:\s*hidden/s);
  assert.match(css, /\.chat-title h1\s*\{[^}]*text-overflow:\s*ellipsis/s);
});
