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
const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8' },
});
const threadRow = (overrides = {}) => ({
  id: 'legacy', title: null, updatedAt: null, pinned: false, status: null, requestId: null, ...overrides,
});
const reqRow = (overrides = {}) => ({
  id: '11111111-1111-4111-8111-111111111111',
  threadId: 'legacy',
  question: '测试问题',
  mode: null,
  status: 'completed',
  createdAt: '2026-12-09T09:00:00Z',
  updatedAt: '2026-12-09T09:00:05Z',
  answer: '正式回答',
  error: null,
  ...overrides,
});

function createDom(url = 'http://127.0.0.1:9090/') {
  const dom = new JSDOM(chatHtml, { url, runScripts: 'outside-only' });
  const { window } = dom;
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.setInterval = () => 0;
  return dom;
}

function setInput(window, el, value) {
  Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(el, value);
  el.dispatchEvent(new window.Event('input', { bubbles: true }));
}

test('1. 切离后的迟到 start/snapshot/reconcile 不会清除另一条歧义提交 B 的 requestId UUID', async () => {
  const dom = createDom();
  const { window } = dom, { document } = window;
  let resolvePostA;
  const postedIds = [];
  const tidA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  let threads = [threadRow({ id: 'legacy' })];

  window.fetch = async (url, init) => {
    if (url === '/api/me') return jsonRes({ id: 'u1', email: 'lin@example.test', role: 'user' });
    if (url === '/api/me/profile') return jsonRes({ displayName: '林晓', avatarUrl: null });
    if (url === '/api/auth/config') return jsonRes({}, 404);
    if (url === '/api/chat/threads?lifecycle=durable') return jsonRes({ threads });
    if (url.startsWith('/api/chat/history')) return jsonRes({ history: [], requests: [] });
    if (url === '/api/chat' && init?.method === 'POST') {
      const body = JSON.parse(init.body);
      postedIds.push(body);
      if (postedIds.length === 1) {
        return new Promise(resolve => { resolvePostA = resolve; });
      }
      if (postedIds.length === 2) {
        throw new TypeError('ambiguous drop on B');
      }
      return jsonRes({
        request: reqRow({ id: body.requestId, threadId: 'legacy', question: body.question, answer: 'B 已成功' }),
        thread: threadRow({ id: 'legacy', status: 'completed', requestId: body.requestId }),
        retryable: false,
      });
    }
    if (url.startsWith('/api/chat/requests/')) {
      return jsonRes({ message: '未找到请求。' }, 404);
    }
    return jsonRes({}, 404);
  };
  try {
    window.eval('"use strict";\n' + bundle.text);
    await tick();
    // Send A from blank draft (pending admission), then switch to legacy and trigger ambiguous send B
    document.querySelector('.chat-new-thread-btn').click();
    await tick();
    setInput(window, document.querySelector('#question'), '草稿问题 A');
    document.querySelector('#composer').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    assert.equal(postedIds.length, 1);

    document.querySelector('.chat-thread-item[data-thread-id="legacy"]').click();
    await tick();
    setInput(window, document.querySelector('#question'), '旧会话问题 B');
    document.querySelector('#composer').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    assert.equal(postedIds.length, 2);
    const idA = postedIds[0].requestId;
    const idB = postedIds[1].requestId;
    assert.notEqual(idA, idB);

    // Late start for detached A resolves while B's unconfirmedSubmit is pending
    threads = [threadRow({ id: tidA, title: '新话题', status: 'running', requestId: idA }), ...threads];
    resolvePostA(new Response(new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(`{"type":"start","id":"${idA}","threadId":"${tidA}"}\n`));
        c.close();
      },
    }), { headers: { 'Content-Type': 'application/x-ndjson' } }));
    await tick();

    // Resend B -> MUST still reuse idB (not wiped by detached A's late start!)
    document.querySelector('#composer').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    assert.equal(postedIds.length, 3);
    assert.equal(postedIds[2].requestId, idB, 'detached A start must not clear ambiguous B requestId');
  } finally { window.close(); }
});

test('2. 首次列表在发送后受理前返回时保留草稿发送意图，不自动切回旧会话', async () => {
  const dom = createDom();
  const { window } = dom, { document } = window;
  let resolveInitialThreads;
  let resolvePost;
  let historyCalls = 0;
  const tidNew = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  let sentId;

  window.fetch = async (url, init) => {
    if (url === '/api/me') return jsonRes({ id: 'u1', email: 'lin@example.test', role: 'user' });
    if (url === '/api/me/profile') return jsonRes({ displayName: '林晓', avatarUrl: null });
    if (url === '/api/auth/config') return jsonRes({}, 404);
    if (url === '/api/chat/threads?lifecycle=durable') {
      if (!resolveInitialThreads) return new Promise(resolve => { resolveInitialThreads = resolve; });
      return jsonRes({
        threads: [
          threadRow({ id: tidNew, title: '出差住宿报销标准', status: 'completed', requestId: sentId }),
          threadRow({ id: 'old-1', title: '旧会话' }),
        ],
      });
    }
    if (url.startsWith('/api/chat/history')) {
      historyCalls += 1;
      return jsonRes({ history: [{ question: '旧问', reply: '旧答' }], requests: [] });
    }
    if (url === '/api/chat' && init?.method === 'POST') {
      sentId = JSON.parse(init.body).requestId;
      return new Promise(resolve => { resolvePost = resolve; });
    }
    return jsonRes({}, 404);
  };
  try {
    window.eval('"use strict";\n' + bundle.text);
    await tick();
    // User clicks New Chat and sends while initial GET /threads is still pending
    document.querySelector('.chat-new-thread-btn').click();
    await tick();
    setInput(window, document.querySelector('#question'), '出差住宿报销标准是什么？');
    document.querySelector('#composer').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    assert.ok(sentId, 'draft submit should be in flight');

    // Initial GET /threads resolves BEFORE POST /api/chat admission returns
    resolveInitialThreads(jsonRes({ threads: [threadRow({ id: 'old-1', title: '旧会话' })] }));
    await tick();
    assert.equal(historyCalls, 0, 'initial threads response must not hijack pending draft to old-1');
    assert.match(document.querySelector('#messages').textContent, /出差住宿报销标准是什么/);

    // Now POST /api/chat resolves -> binds draft to tidNew
    resolvePost(jsonRes({
      request: reqRow({ id: sentId, threadId: tidNew, question: '出差住宿报销标准是什么？', answer: '一线城市 600 元/晚。' }),
      thread: threadRow({ id: tidNew, title: '出差住宿报销标准', status: 'completed', requestId: sentId }),
      retryable: false,
    }));
    await tick();
    assert.equal(window.location.hash, `#thread=${tidNew}`);
    assert.match(document.querySelector('#messages').textContent, /600 元\/晚/);
  } finally { window.close(); }
});

test('3. 点击当前已选中的同一会话不清除 unconfirmedSubmit UUID', async () => {
  const dom = createDom();
  const { window } = dom, { document } = window;
  const postedIds = [];
  window.fetch = async (url, init) => {
    if (url === '/api/me') return jsonRes({ id: 'u1', email: 'lin@example.test', role: 'user' });
    if (url === '/api/me/profile') return jsonRes({ displayName: '林晓', avatarUrl: null });
    if (url === '/api/auth/config') return jsonRes({}, 404);
    if (url === '/api/chat/threads?lifecycle=durable') return jsonRes({ threads: [threadRow({ id: 'legacy' })] });
    if (url.startsWith('/api/chat/history')) return jsonRes({ history: [], requests: [] });
    if (url === '/api/chat' && init?.method === 'POST') {
      const body = JSON.parse(init.body);
      postedIds.push(body.requestId);
      if (postedIds.length === 1) throw new TypeError('network dropped');
      return jsonRes({
        request: reqRow({ id: body.requestId, threadId: 'legacy', question: body.question, answer: '重试恢复' }),
        thread: threadRow({ id: 'legacy', status: 'completed', requestId: body.requestId }),
        retryable: false,
      });
    }
    if (url.startsWith('/api/chat/requests/')) return jsonRes({ message: '未找到请求。' }, 404);
    return jsonRes({}, 404);
  };
  try {
    window.eval('"use strict";\n' + bundle.text);
    await tick();
    setInput(window, document.querySelector('#question'), '同一会话重试');
    document.querySelector('#composer').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    assert.equal(postedIds.length, 1);

    // Click the already-active legacy thread row in sidebar
    document.querySelector('.chat-thread-item[data-thread-id="legacy"]').click();
    await tick();

    // Resend -> must still reuse postedIds[0]
    document.querySelector('#composer').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    assert.equal(postedIds.length, 2);
    assert.equal(postedIds[1], postedIds[0], 'clicking same thread must preserve unconfirmedSubmit UUID');
  } finally { window.close(); }
});

test('4. 切走释放 refreshUnconfirmedTurn 锁，返回后新的刷新状态按钮仍可正常工作', async () => {
  const dom = createDom();
  const { window } = dom, { document } = window;
  let firstId, secondId;
  let statusCallsForFirst = 0;
  let statusCallsForSecond = 0;
  let resolveFirstRefresh;
  let sendIdx = 0;
  const threads = [
    threadRow({ id: 't-1', title: '会话一' }),
    threadRow({ id: 't-2', title: '会话二' }),
  ];

  window.fetch = async (url, init) => {
    if (url === '/api/me') return jsonRes({ id: 'u1', email: 'lin@example.test', role: 'user' });
    if (url === '/api/me/profile') return jsonRes({ displayName: '林晓', avatarUrl: null });
    if (url === '/api/auth/config') return jsonRes({}, 404);
    if (url === '/api/chat/threads?lifecycle=durable') return jsonRes({ threads });
    if (url.startsWith('/api/chat/history')) return jsonRes({ history: [], requests: [] });
    if (url === '/api/chat' && init?.method === 'POST') {
      sendIdx += 1;
      const body = JSON.parse(init.body);
      const tid = body.threadId;
      if (sendIdx === 1) firstId = body.requestId;
      else secondId = body.requestId;
      return new Response(new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(`{"type":"start","id":"${body.requestId}","threadId":"${tid}"}\n`));
          c.close();
        },
      }), { headers: { 'Content-Type': 'application/x-ndjson' } });
    }
    if (url === `/api/chat/requests/${firstId}`) {
      statusCallsForFirst += 1;
      if (statusCallsForFirst === 1) throw new TypeError('offline');
      return new Promise(resolve => { resolveFirstRefresh = resolve; });
    }
    if (url === `/api/chat/requests/${secondId}`) {
      statusCallsForSecond += 1;
      if (statusCallsForSecond === 1) throw new TypeError('offline');
      return jsonRes({
        request: reqRow({ id: secondId, threadId: 't-2', question: '第二会话问', status: 'completed', answer: '第二会话已刷新恢复' }),
        thread: threadRow({ id: 't-2', title: '会话二', status: 'completed', requestId: secondId }),
        retryable: false,
      });
    }
    return jsonRes({}, 404);
  };
  try {
    window.eval('"use strict";\n' + bundle.text);
    await tick();
    // On t-1, stream disconnects -> click 刷新状态 (stays pending, sets refreshing = true)
    setInput(window, document.querySelector('#question'), '第一会话问');
    document.querySelector('#composer').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    const refresh1 = document.querySelector('.turn-retry-btn[data-action="refresh-status"]');
    assert.ok(refresh1);
    refresh1.click();
    await tick();
    assert.equal(statusCallsForFirst, 2);

    // Switch to t-2 while first refresh is STILL pending -> detach must release refreshing lock!
    document.querySelector('.chat-thread-item[data-thread-id="t-2"]').click();
    await tick();
    setInput(window, document.querySelector('#question'), '第二会话问');
    document.querySelector('#composer').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    const refresh2 = document.querySelector('.turn-retry-btn[data-action="refresh-status"]');
    assert.ok(refresh2);
    refresh2.click();
    await tick();
    assert.equal(statusCallsForSecond, 2, 'second refresh button must not be stuck inert after prior detach');
    assert.match(document.querySelector('#messages').textContent, /第二会话已刷新恢复/);

    // Late resolution of first refresh stays ignored
    resolveFirstRefresh(jsonRes({
      request: reqRow({ id: firstId, threadId: 't-1', question: '第一会话问', answer: '过期答案' }),
      thread: threadRow({ id: 't-1', title: '会话一', status: 'completed', requestId: firstId }),
      retryable: false,
    }));
    await tick();
    assert.doesNotMatch(document.querySelector('#messages').textContent, /过期答案/);
  } finally { window.close(); }
});

test('5. 停止期间传输先 EOF 且 /stop 失败时，自动查询持久状态而不是卡死在生成态', async () => {
  const dom = createDom();
  const { window } = dom, { document } = window;
  let streamCtrl, reqId, rejectStop;
  let statusQueries = 0;

  window.fetch = async (url, init) => {
    if (url === '/api/me') return jsonRes({ id: 'u1', email: 'lin@example.test', role: 'user' });
    if (url === '/api/me/profile') return jsonRes({ displayName: '林晓', avatarUrl: null });
    if (url === '/api/auth/config') return jsonRes({}, 404);
    if (url === '/api/chat/threads?lifecycle=durable') return jsonRes({ threads: [threadRow({ id: 'legacy' })] });
    if (url.startsWith('/api/chat/history')) return jsonRes({ history: [], requests: [] });
    if (url === '/api/chat' && init?.method === 'POST') {
      reqId = JSON.parse(init.body).requestId;
      return new Response(new ReadableStream({
        start(c) {
          streamCtrl = c;
          c.enqueue(new TextEncoder().encode(`{"type":"start","id":"${reqId}","threadId":"legacy"}\n{"type":"delta","text":"草稿"}\n`));
        },
      }), { headers: { 'Content-Type': 'application/x-ndjson' } });
    }
    if (url === `/api/chat/requests/${reqId}/stop` && init?.method === 'POST') {
      return new Promise((_resolve, reject) => { rejectStop = reject; });
    }
    if (url === `/api/chat/requests/${reqId}`) {
      statusQueries += 1;
      return jsonRes({
        request: reqRow({ id: reqId, threadId: 'legacy', question: '停止测试', status: 'cancelled', answer: null, error: '已停止本次回答。' }),
        thread: threadRow({ id: 'legacy', status: 'cancelled', requestId: reqId }),
        retryable: true,
      });
    }
    return jsonRes({}, 404);
  };
  try {
    window.eval('"use strict";\n' + bundle.text);
    await tick();
    setInput(window, document.querySelector('#question'), '停止测试');
    document.querySelector('#composer').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    const stopBtn = document.querySelector('.composer-stop');
    assert.ok(stopBtn, 'acknowledged stream should show Stop');

    // Click Stop -> /stop in flight, then stream hits EOF while stopping, then /stop fails!
    stopBtn.click();
    await tick();
    streamCtrl.close();
    await tick();
    rejectStop(Object.assign(Error('停止接口暂时不可用'), { status: 503 }));
    await tick();

    assert.equal(statusQueries, 1, 'failed stop after EOF must reconcile durable request status');
    assert.equal(document.querySelector('.composer-stop'), null, 'composer must not stay stuck in running state');
    assert.match(document.querySelector('article [role=status]').textContent, /已停止本次回答/);
    assert.ok(document.querySelector('.turn-retry-btn[data-action="retry-request"]'), 'reconciled cancelled state offers Retry');
  } finally { window.close(); }
});
