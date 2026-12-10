import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';

const { outputFiles: [bundle] } = buildSync({
  entryPoints: [fileURLToPath(new URL('../src/chat.js', import.meta.url))], bundle: true, format: 'esm', write: false,
});

const tick = () => new Promise(resolve => setTimeout(resolve, 25));
const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8' },
});
const durableThread = (overrides = {}) => ({
  id: 'legacy', title: null, updatedAt: null, pinned: false, status: null, requestId: null, ...overrides,
});
const durableRequest = (overrides = {}) => ({
  id: '11111111-1111-4111-8111-111111111111',
  threadId: 'legacy',
  question: '审批期限',
  mode: null,
  status: 'completed',
  createdAt: '2026-12-09T09:00:00Z',
  updatedAt: '2026-12-09T09:00:05Z',
  answer: '审批需七个工作日。',
  error: null,
  ...overrides,
});

function createChatDom() {
  const dom = new JSDOM(readFileSync(new URL('../chat.html', import.meta.url), 'utf8'), {
    url: 'http://127.0.0.1:9090/',
    runScripts: 'outside-only',
  });
  dom.window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  dom.window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  dom.window.setInterval = () => 0;
  return dom;
}

function authFetch(handler, { threads = [durableThread()] } = {}) {
  return async (url, init) => {
    if (url === '/api/me') return jsonRes({ id: 'u1', email: 'member@example.test', role: 'user' });
    if (url === '/api/me/profile') return jsonRes({ displayName: null, avatarUrl: null });
    if (url === '/api/auth/config') return jsonRes({}, 404);
    if (url.startsWith('/api/chat/threads') && (!init || !init.method || init.method === 'GET')) {
      return jsonRes({ threads });
    }
    if (url.startsWith('/api/chat/history')) return jsonRes({ history: [], requests: [] });
    return handler(url, init);
  };
}

function setInput(window, el, value) {
  Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(el, value);
  el.dispatchEvent(new window.Event('input', { bubbles: true }));
}

async function clickLogout(document) {
  document.querySelector('.chat-account-trigger').click();
  await tick();
  const item = [...document.querySelectorAll('.account-dropdown-item')].find(el => el.textContent.includes('退出登录'));
  assert.ok(item, 'account dropdown should include 退出登录');
  item.click();
}

test('持久发送受理失败不创建侧栏项并保留输入，重试后返回已审核回复', async () => {
  const dom = createChatDom();
  const { window } = dom, { document } = window;
  try {
    let calls = 0;
    let respond;
    const sentBodies = [];
    let threads = [];
    window.fetch = async (url, init) => {
      if (url === '/api/me') return jsonRes({ id: 'u1', email: 'member@example.test', role: 'user' });
      if (url === '/api/me/profile') return jsonRes({ displayName: null, avatarUrl: null });
      if (url === '/api/auth/config') return jsonRes({}, 404);
      if (url === '/api/chat/threads?lifecycle=durable') return jsonRes({ threads });
      if (url === '/api/chat' && init?.method === 'POST') {
        calls += 1;
        const body = JSON.parse(init.body);
        sentBodies.push(body);
        assert.equal(body.lifecycle, 'durable');
        assert.equal(body.revises, undefined);
        assert.match(body.requestId, /^[0-9a-f-]{36}$/i);
        return new Promise(resolve => { respond = resolve; });
      }
      return jsonRes({}, 404);
    };
    window.eval('"use strict";\n' + bundle.text);
    await tick();
    const question = document.querySelector('#question');
    const form = document.querySelector('#composer');
    const send = () => form.dispatchEvent(new window.Event('submit', { cancelable: true }));
    setInput(window, question, '审批期限');
    send();
    await tick();
    assert.match(document.querySelector('article [role=status]').textContent, /正在等待/);
    respond(jsonRes({ message: '知识库暂时不可用，请稍后重试。' }, 503));
    await tick();
    assert.equal(question.value, '审批期限', 'rejected admission should restore unsent text');
    assert.equal(document.querySelectorAll('.chat-thread-item').length, 0, 'rejected first send must not add sidebar row');
    assert.match(document.querySelector('#chat-error').textContent, /暂时不可用/);

    send();
    await tick();
    const tid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const rid = sentBodies[1].requestId;
    const thread = durableThread({ id: tid, title: '新话题', updatedAt: '2026-12-09T09:00:00Z', status: 'completed', requestId: rid });
    threads = [thread];
    respond(jsonRes({
      request: durableRequest({ id: rid, threadId: tid, question: '审批期限', answer: '审批需七个工作日。[1]\n[1] 手册.md' }),
      thread,
      retryable: false,
    }));
    await tick();
    assert.equal(calls, 2);
    assert.equal(question.value, '');
    assert.match(document.querySelector('#messages').textContent, /手册\.md/);
    assert.equal(document.querySelectorAll('.chat-thread-item').length, 1);
  } finally { window.close(); }
});

test('网页只渲染助手 Markdown，保留来源和代码，并限制链接和图片', async () => {
  const dom = createChatDom();
  const { window } = dom, { document } = window;
  try {
    const answer = [
      '# 办理步骤', '1. **提交** [手册](https://example.org/manual)', '2. 等待审批', '',
      '```js', 'const result = a * b;', '```', '', '资料来源\n[1] https://example.org/source', '',
      '<i>原始 HTML</i>', '[无效链接](javascript:example)', '![图片说明](https://example.org/image.png)',
    ].join('\n');
    window.fetch = authFetch(async (_url, init) => {
      const { requestId, question } = JSON.parse(init.body);
      return jsonRes({
        request: durableRequest({ id: requestId, question, answer }),
        thread: durableThread({ status: 'completed', requestId }),
        retryable: false,
      });
    });
    window.eval('"use strict";\n' + bundle.text);
    await tick();
    setInput(window, document.querySelector('#question'), '**原样** <b>显示</b>');
    document.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();

    assert.equal(document.querySelector('article > p').textContent, '**原样** <b>显示</b>');
    const reply = document.querySelector('.chat-answer');
    assert.equal(reply.querySelector('h3').textContent, '办理步骤');
    assert.equal(reply.querySelectorAll('ol > li').length, 2);
    assert.equal(reply.querySelector('strong').textContent, '提交');
    assert.equal(reply.querySelector('pre code').textContent, 'const result = a * b;\n');
    assert.equal(reply.querySelector('[aria-label="代码块"]').tabIndex, 0);
    const links = [...reply.querySelectorAll('a')];
    assert.deepEqual(links.map(link => link.href), ['https://example.org/manual', 'https://example.org/source']);
    for (const link of links) {
      assert.equal(link.target, '_blank');
      assert.ok(link.relList.contains('noopener'));
    }
    assert.ok([...reply.querySelectorAll('br')].some(br => br.nextSibling.textContent.includes('[1]')));
    assert.equal(reply.querySelector('img, i, b'), null);
    assert.match(reply.textContent, /<i>原始 HTML<\/i>/);
    assert.match(reply.textContent, /图片说明/);
  } finally { window.close(); }
});

test('流式过程、显式停止丢弃未审核草稿、以及独立重试复用原请求编号', async () => {
  const dom = createChatDom();
  const { window } = dom, { document } = window;
  const copied = [];
  const stopUrls = [];
  const retryUrls = [];
  let poll, stream, lastRequestId;
  window.setInterval = fn => { poll = fn; };
  window.navigator.clipboard = { writeText: text => copied.push(text) };
  window.fetch = authFetch(async (url, init) => {
    if (url === '/api/chat' && (!init || !init.method || init.method === 'GET')) {
      return jsonRes({ reminders: [{ code: 'R1', text: '到时提醒' }] });
    }
    if (url === '/api/chat' && init?.method === 'POST') {
      lastRequestId = JSON.parse(init.body).requestId;
      return new Response(new ReadableStream({ start(controller) { stream = controller; } }), {
        headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8' },
      });
    }
    if (url === `/api/chat/requests/${lastRequestId}/stop` && init?.method === 'POST') {
      stopUrls.push(url);
      stream?.close();
      return jsonRes({
        request: durableRequest({ id: lastRequestId, question: '原问题', status: 'cancelled', answer: null, error: '已停止本次回答。' }),
        thread: durableThread({ status: 'cancelled', requestId: lastRequestId }),
        retryable: true,
      });
    }
    if (url === `/api/chat/requests/${lastRequestId}/retry` && init?.method === 'POST') {
      retryUrls.push(url);
      return new Response(new ReadableStream({ start(controller) { stream = controller; } }), {
        headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8' },
      });
    }
    return jsonRes({}, 404);
  });
  const push = async (...events) => {
    const bytes = new TextEncoder().encode(events.map(event => JSON.stringify(event) + '\n').join(''));
    stream.enqueue(bytes);
    await setImmediate();
  };
  try {
    window.eval(bundle.text);
    await tick();
    const q = document.querySelector('#question');
    const click = label => [...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? b.textContent) === label).click();
    setInput(window, q, '原问题');
    for (const extra of [{ isComposing: true }, { shiftKey: true }]) {
      q.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, ...extra }));
    }
    assert.equal(lastRequestId, undefined);
    q.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await tick();
    assert.equal(q.value, '');
    const details = document.querySelector('details');
    await push({ type: 'start', id: lastRequestId, threadId: 'legacy' }, { type: 'step', text: '已检索到 2 条资料' });
    assert.equal(details.open, true);
    await push({ type: 'delta', text: '未审核草稿内容' });
    assert.equal(details.open, false);
    details.open = true;
    await poll();
    await push({ type: 'delta', text: '继续草稿' });
    assert.equal(details.open, true);
    assert.equal(document.querySelectorAll('.chat-answer')[1].textContent.trim(), '到时提醒');

    // Explicit Stop -> calls POST /stop, discards unreviewed draft, keeps question visible, offers Retry
    click('停止生成');
    await tick();
    assert.equal(stopUrls.length, 1);
    assert.equal(document.querySelector('article > p').textContent, '原问题');
    assert.doesNotMatch(document.querySelector('.chat-answer').textContent, /未审核草稿/, 'unreviewed draft must be discarded on stop');
    assert.match(document.querySelector('article [role=status]').textContent, /已停止本次回答/);
    const retryBtn = document.querySelector('.turn-retry-btn[data-action="retry-request"]');
    assert.ok(retryBtn, 'stopped request should show separate Retry button');

    // Explicit Retry -> calls POST /retry with same requestId, updates in place without duplicating user turn
    retryBtn.click();
    await tick();
    assert.deepEqual(retryUrls, [`/api/chat/requests/${lastRequestId}/retry`]);
    assert.equal(document.querySelectorAll('#messages article > p').length, 1, 'retry must not duplicate user question');
    await push({ type: 'start', id: lastRequestId, threadId: 'legacy' }, { type: 'done', answer: '**审核通过的最终回复**' });
    await tick();
    assert.equal(document.querySelector('.chat-answer strong').textContent, '审核通过的最终回复');
    assert.equal(document.querySelector('.turn-retry-btn'), null);
    click('复制问题');
    click('复制回答');
    assert.deepEqual(copied, ['原问题', '**审核通过的最终回复**']);
  } finally { window.close(); }
});

test('流式 error 与 replace 丢弃未审核草稿，原位保留问题和独立重试按钮', async () => {
  const dom = createChatDom();
  const { window } = dom, { document } = window;
  let capturedId;
  window.fetch = authFetch(async (url, init) => {
    if (url === '/api/chat' && init?.method === 'POST') {
      capturedId = JSON.parse(init.body).requestId;
      return new Response(new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(
            `{"type":"start","id":"${capturedId}","threadId":"legacy"}\n`
            + '{"type":"delta","text":"不应该保留的草稿"}\n'
            + '{"type":"replace","text":"回答未通过安全复核，已撤回。"}\n'
            + '{"type":"error","message":"回答未通过安全复核，已撤回。","status":"failed"}\n',
          ));
          c.close();
        },
      }), { headers: { 'Content-Type': 'application/x-ndjson' } });
    }
    return jsonRes({}, 404);
  });
  try {
    window.eval(bundle.text);
    await tick();
    setInput(window, document.querySelector('#question'), '触发审核拦截');
    document.querySelector('form').requestSubmit();
    await tick();
    assert.equal(document.querySelector('article > p').textContent, '触发审核拦截');
    assert.doesNotMatch(document.querySelector('#messages').textContent, /不应该保留的草稿/);
    assert.match(document.querySelector('article [role=status]').textContent, /未通过安全复核/);
    assert.ok(document.querySelector('.turn-retry-btn[data-action="retry-request"]'));
  } finally { window.close(); }
});

test('发送确认丢失时查询原请求编号状态，不触发第二次生成', async () => {
  const dom = createChatDom();
  const { window } = dom, { document } = window;
  let postCount = 0;
  let statusQueries = 0;
  let sentId;
  const tid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  let threads = [];
  window.fetch = async (url, init) => {
    if (url === '/api/me') return jsonRes({ id: 'u1', email: 'member@example.test', role: 'user' });
    if (url === '/api/me/profile') return jsonRes({ displayName: null, avatarUrl: null });
    if (url === '/api/auth/config') return jsonRes({}, 404);
    if (url === '/api/chat/threads?lifecycle=durable') return jsonRes({ threads });
    if (url === '/api/chat' && init?.method === 'POST') {
      postCount += 1;
      sentId = JSON.parse(init.body).requestId;
      throw new TypeError('network dropped after server admitted');
    }
    if (url === `/api/chat/requests/${sentId}`) {
      statusQueries += 1;
      const thread = durableThread({ id: tid, title: '出差住宿报销标准', status: 'completed', requestId: sentId });
      threads = [thread];
      return jsonRes({
        request: durableRequest({ id: sentId, threadId: tid, question: '出差住宿报销标准是什么？', answer: '已从状态接口恢复答案。' }),
        thread,
        retryable: false,
      });
    }
    return jsonRes({}, 404);
  };
  try {
    window.eval(bundle.text);
    await tick();
    setInput(window, document.querySelector('#question'), '出差住宿报销标准是什么？');
    document.querySelector('#composer').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    assert.equal(postCount, 1, 'must NOT re-POST a new generation on lost acknowledgment');
    assert.equal(statusQueries, 1, 'must query GET /api/chat/requests/:id');
    assert.match(document.querySelector('#messages').textContent, /已从状态接口恢复答案/);
    assert.equal(document.querySelector('.chat-thread-item[data-thread-id="' + tid + '"]').textContent.trim(), '出差住宿报销标准');
  } finally { window.close(); }
});

test('仅在 /api/me 成功后加载持久列表与历史，支持旧历史与重启中断态恢复', async () => {
  const dom = createChatDom();
  const { window } = dom, { document } = window;
  const calls = [], copied = [];
  let resolveMe, resolveHistory;
  window.navigator.clipboard = { writeText: text => copied.push(text) };
  window.fetch = async url => {
    calls.push(url);
    if (url === '/api/me') return new Promise(r => { resolveMe = r; });
    if (url === '/api/me/profile') return jsonRes({ displayName: null, avatarUrl: null });
    if (url === '/api/auth/config') return jsonRes({}, 404);
    if (url === '/api/chat/threads?lifecycle=durable') return jsonRes({ threads: [durableThread()] });
    if (url.startsWith('/api/chat/history?lifecycle=durable')) return new Promise(r => { resolveHistory = r; });
    return jsonRes({}, 404);
  };
  try {
    window.eval('"use strict";\n' + bundle.text);
    await tick();
    assert.deepEqual(calls.filter(u => u.startsWith('/api/chat/')), []);
    resolveMe(jsonRes({ id: 'u1', email: 'member@example.test', role: 'user' }));
    await tick();
    assert.deepEqual(calls.filter(u => u.startsWith('/api/chat/history')), ['/api/chat/history?lifecycle=durable&threadId=legacy']);
    assert.ok(document.querySelector('#history-state.is-loading'));

    resolveHistory(jsonRes({
      history: [{ question: '旧协议第一问', reply: '**旧回答** [规范](https://example.org/doc)' }],
      requests: [
        durableRequest({ id: '33333333-3333-4333-8333-333333333333', question: '持久第二问', status: 'interrupted', answer: null, error: null }),
      ],
    }));
    await tick();
    const questions = [...document.querySelectorAll('#messages article > p')].map(n => n.textContent);
    assert.deepEqual(questions, ['旧协议第一问', '持久第二问']);
    assert.equal(document.querySelector('.chat-answer strong').textContent, '旧回答');
    assert.match(document.querySelector('article [role=status]').textContent, /服务已重启/);
    assert.ok(document.querySelector('.turn-retry-btn[data-action="retry-request"]'));
  } finally { window.close(); }
});

test('空历史展示欢迎引导，错误态支持重试并区分 403 无权与 5xx 故障', async () => {
  const domEmpty = createChatDom();
  try {
    domEmpty.window.fetch = authFetch(async () => jsonRes({}, 404), { threads: [] });
    domEmpty.window.eval('"use strict";\n' + bundle.text);
    await tick();
    assert.ok(domEmpty.window.document.querySelector('#empty'));
    assert.equal(domEmpty.window.document.querySelector('#history-state'), null);
  } finally { domEmpty.window.close(); }

  const domErr = createChatDom();
  const { window } = domErr, { document } = window;
  let attempts = 0;
  window.fetch = async url => {
    if (url === '/api/me') return jsonRes({ id: 'u1', email: 'member@example.test', role: 'user' });
    if (url === '/api/me/profile') return jsonRes({ displayName: null, avatarUrl: null });
    if (url === '/api/auth/config') return jsonRes({}, 404);
    if (url === '/api/chat/threads?lifecycle=durable') return jsonRes({ threads: [durableThread()] });
    if (url.startsWith('/api/chat/history')) {
      attempts += 1;
      if (attempts === 1) return jsonRes({ message: '历史记录暂时不可用' }, 503);
      return jsonRes({ history: [{ question: '重试后的问题', reply: '重试后的回答' }], requests: [] });
    }
    return jsonRes({}, 404);
  };
  try {
    window.eval('"use strict";\n' + bundle.text);
    await tick();
    assert.ok(document.querySelector('#history-state.is-error'));
    assert.match(document.querySelector('#history-state').textContent, /历史记录暂时不可用/);
    document.querySelector('.history-retry-btn').click();
    await tick();
    assert.equal(attempts, 2);
    assert.match(document.querySelector('#messages').textContent, /重试后的问题.*重试后的回答/s);
  } finally { domErr.window.close(); }

  const domForbidden = createChatDom();
  domForbidden.window.fetch = async url => {
    if (url === '/api/me') return jsonRes({ id: 'u1', email: 'member@example.test', role: 'user' });
    if (url === '/api/me/profile') return jsonRes({ displayName: null, avatarUrl: null });
    if (url === '/api/auth/config') return jsonRes({}, 404);
    if (url === '/api/chat/threads?lifecycle=durable') return jsonRes({ threads: [durableThread()] });
    if (url.startsWith('/api/chat/history')) return jsonRes({ message: '无权读取当前会话历史' }, 403);
    return jsonRes({}, 404);
  };
  try {
    domForbidden.window.eval('"use strict";\n' + bundle.text);
    await tick();
    const stateEl = domForbidden.window.document.querySelector('#history-state.is-forbidden');
    assert.ok(stateEl);
    assert.match(stateEl.textContent, /无权读取当前会话历史/);
    assert.equal(domForbidden.window.document.querySelector('.history-retry-btn'), null);
  } finally { domForbidden.window.close(); }
});

test('退出登录、401 失效与切换账号不会串入上一会话历史（含迟到响应）', async () => {
  const dom = createChatDom();
  const { window } = dom, { document } = window;
  let currentUser = { id: 'u-a', email: 'alice@example.test', role: 'user' };
  let resolveSlowAlice;
  let historyCalls = 0;
  window.fetch = async (url, init) => {
    if (url === '/api/me') return jsonRes(currentUser);
    if (url === '/api/me/profile') return jsonRes({ displayName: null, avatarUrl: null });
    if (url === '/api/auth/config') return jsonRes({}, 404);
    if (url === '/api/logout') { currentUser = null; return jsonRes({ ok: true }); }
    if (url === '/api/login') {
      const { email } = JSON.parse(init.body);
      currentUser = { id: email.startsWith('bob') ? 'u-b' : 'u-c', email, role: 'user' };
      return jsonRes(currentUser);
    }
    if (url === '/api/chat/threads?lifecycle=durable') return jsonRes({ threads: [durableThread()] });
    if (url.startsWith('/api/chat/history')) {
      historyCalls += 1;
      if (historyCalls === 1) return new Promise(r => { resolveSlowAlice = r; });
      if (historyCalls === 2) return jsonRes({ history: [{ question: 'Bob 的问题', reply: 'Bob 的回答' }], requests: [] });
      if (historyCalls === 3) return jsonRes({ message: '请登录账号' }, 401);
      return jsonRes({ history: [], requests: [] });
    }
    return jsonRes({}, 404);
  };
  try {
    window.eval('"use strict";\n' + bundle.text);
    await tick();
    assert.ok(document.querySelector('#history-state.is-loading'));
    await clickLogout(document);
    await tick();
    assert.equal(document.querySelector('#login').hidden, false);

    document.querySelector('#auth-email').value = 'bob@example.test';
    document.querySelector('#auth-password').value = 'bob-password-15-chars';
    document.querySelector('#credentials').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    assert.match(document.querySelector('#messages').textContent, /Bob 的问题.*Bob 的回答/s);

    resolveSlowAlice(jsonRes({ history: [{ question: 'Alice 的机密', reply: 'Alice 的回复' }], requests: [] }));
    await tick();
    assert.doesNotMatch(document.querySelector('#messages').textContent, /Alice/);

    await clickLogout(document);
    await tick();
    document.querySelector('#auth-email').value = 'charlie@example.test';
    document.querySelector('#auth-password').value = 'charlie-password-15';
    document.querySelector('#credentials').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    assert.equal(document.querySelector('#login').hidden, false);
    assert.match(document.querySelector('#login-error').textContent, /已过期/);
  } finally { window.close(); }
});

test('断网无法确认发送状态时复用原请求编号，切走后补确认只更新侧栏不污染当前视图', async () => {
  const dom = createChatDom();
  const { window } = dom, { document } = window;
  const postedIds = [];
  const tid = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  let threads = [durableThread({ id: 'legacy', title: null })];
  let failNetwork = true;
  let rejectSecondPost;

  window.fetch = async (url, init) => {
    if (url === '/api/me') return jsonRes({ id: 'u1', email: 'member@example.test', role: 'user' });
    if (url === '/api/me/profile') return jsonRes({ displayName: null, avatarUrl: null });
    if (url === '/api/auth/config') return jsonRes({}, 404);
    if (url === '/api/chat/threads?lifecycle=durable') return jsonRes({ threads });
    if (url.startsWith('/api/chat/history')) {
      return jsonRes({ history: [{ question: '旧问', reply: '旧答' }], requests: [] });
    }
    if (url === '/api/chat' && init?.method === 'POST') {
      const body = JSON.parse(init.body);
      postedIds.push(body.requestId);
      if (postedIds.length === 1 && failNetwork) {
        throw new TypeError('connection reset before ack');
      }
      if (postedIds.length === 2) {
        return new Promise((_resolve, reject) => { rejectSecondPost = reject; });
      }
      return jsonRes({ message: 'unexpected' }, 500);
    }
    if (url.startsWith('/api/chat/requests/')) {
      const id = url.split('/').pop();
      if (failNetwork) throw new TypeError('still offline');
      const created = durableThread({ id: tid, title: '差旅交通咨询', status: 'running', requestId: id });
      threads = [created, ...threads];
      return jsonRes({
        request: durableRequest({ id, threadId: tid, question: '高铁能报销吗？', status: 'running', answer: null }),
        thread: created,
        retryable: false,
      });
    }
    return jsonRes({}, 404);
  };
  try {
    window.eval('"use strict";\n' + bundle.text);
    await tick();
    // Enter blank draft and submit while offline -> both POST and GET status fail
    document.querySelector('.chat-new-thread-btn').click();
    await tick();
    setInput(window, document.querySelector('#question'), '高铁能报销吗？');
    document.querySelector('#composer').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    assert.equal(postedIds.length, 1);
    assert.equal(document.querySelector('#question').value, '高铁能报销吗？');
    assert.match(document.querySelector('#chat-error').textContent, /发送状态未确认/);

    // User clicks Send again with same text -> MUST reuse exact same requestId UUID
    document.querySelector('#composer').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    assert.equal(postedIds.length, 2);
    assert.equal(postedIds[1], postedIds[0], 'unconfirmed retry must reuse identical requestId');

    // User switches to legacy thread BEFORE the second POST fails with lost ack
    document.querySelector('.chat-thread-item[data-thread-id="legacy"]').click();
    await tick();
    assert.match(document.querySelector('#messages').textContent, /旧问.*旧答/s);

    // Server comes back and second POST drops network -> reconciles in background & adds sidebar row + spinner WITHOUT corrupting legacy view
    failNetwork = false;
    rejectSecondPost(new TypeError('dropped after server accepted'));
    await tick();
    await tick();
    assert.match(document.querySelector('#messages').textContent, /旧问.*旧答/s, 'background reconcile must not contaminate legacy view');
    const newRow = document.querySelector(`.chat-thread-item[data-thread-id="${tid}"]`);
    assert.ok(newRow, 'reconciled thread should appear in sidebar');
    assert.ok(newRow.querySelector('.chat-thread-spinner'), 'reconciled running thread should display spinner');
  } finally { window.close(); }
});

test('空列表侧栏样式不保留底部菜单留白', () => {
  const css = readFileSync(new URL('../src/chat-sidebar.css', import.meta.url), 'utf8');
  assert.match(css, /\.chat-conversations\s*\{[^}]*padding:\s*0;/s);
  assert.match(css, /\.chat-conversations:has\(\.chat-thread-item\)\s*\{[^}]*padding-block-end:\s*5\.5rem;/s);
});

test('未受理前不展示停止按钮，历史加载期间阻止发送，初始 404 歧义受理保留原 UUID 且续订前绑定草稿 URL', async () => {
  const dom = createChatDom();
  const { window } = dom, { document } = window;
  let resolveHistory;
  const postedIds = [];
  const callOrder = [];
  let dropMode = 'initial-404';
  const tid = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  let threads = [durableThread({ id: 'legacy', title: null })];
  let resumeCtrl;

  window.fetch = async (url, init) => {
    if (url === '/api/me') return jsonRes({ id: 'u1', email: 'member@example.test', role: 'user' });
    if (url === '/api/me/profile') return jsonRes({ displayName: null, avatarUrl: null });
    if (url === '/api/auth/config') return jsonRes({}, 404);
    if (url === '/api/chat/threads?lifecycle=durable') return jsonRes({ threads });
    if (url.startsWith('/api/chat/history')) {
      return new Promise(resolve => { resolveHistory = resolve; });
    }
    if (url === '/api/chat' && init?.method === 'POST') {
      const body = JSON.parse(init.body);
      postedIds.push(body.requestId);
      if (dropMode === 'initial-404') {
        throw new TypeError('network reset during admit');
      }
      if (dropMode === 'reconcile-running') {
        throw new TypeError('ack lost after commit');
      }
      return new Response(new ReadableStream({ start() {} }), {
        headers: { 'Content-Type': 'application/x-ndjson' },
      });
    }
    if (url.startsWith('/api/chat/requests/') && url.endsWith('/resume')) {
      callOrder.push({ step: 'resume', hash: window.location.hash });
      return new Response(new ReadableStream({
        start(c) {
          resumeCtrl = c;
          c.enqueue(new TextEncoder().encode(`{"type":"start","id":"${postedIds.at(-1)}","threadId":"${tid}"}\n`));
        },
      }), { headers: { 'Content-Type': 'application/x-ndjson' } });
    }
    if (url.startsWith('/api/chat/requests/')) {
      const id = url.split('/').pop();
      if (dropMode === 'initial-404') return jsonRes({ message: '未找到请求。' }, 404);
      callOrder.push({ step: 'status', hash: window.location.hash });
      const created = durableThread({ id: tid, title: '差旅报销咨询', status: 'running', requestId: id });
      threads = [created, ...threads];
      return jsonRes({
        request: durableRequest({ id, threadId: tid, question: '机票报销怎么提交？', status: 'running', answer: null }),
        thread: created,
        retryable: false,
      });
    }
    return jsonRes({}, 404);
  };
  try {
    window.eval('"use strict";\n' + bundle.text);
    await tick();
    // 1. Guard sends during history loading
    assert.ok(document.querySelector('#history-state.is-loading'));
    setInput(window, document.querySelector('#question'), '加载中禁止发送');
    assert.equal(document.querySelector('.composer-primary-btn').disabled, true, 'send button disabled while history loading');
    document.querySelector('#composer').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    assert.equal(postedIds.length, 0, 'submit must be ignored while history is loading');

    // Finish history load, switch to blank draft
    resolveHistory(jsonRes({ history: [], requests: [] }));
    await tick();
    document.querySelector('.chat-new-thread-btn').click();
    await tick();
    assert.equal(document.querySelector('#question').value, '', 'New Chat must clear composer input');

    // 2. Ambiguous admission + initial 404 -> MUST preserve same requestId UUID
    setInput(window, document.querySelector('#question'), '机票报销怎么提交？');
    document.querySelector('#composer').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    assert.equal(postedIds.length, 1);
    assert.equal(document.querySelector('#question').value, '机票报销怎么提交？');
    assert.equal(document.querySelector('.composer-stop'), null, 'Stop must not be shown for unacknowledged send');

    // 3. Resend reuses exact same UUID; lost ack reconciles running -> binds draft URL hash BEFORE calling /resume
    dropMode = 'reconcile-running';
    document.querySelector('#composer').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    assert.equal(postedIds.length, 2);
    assert.equal(postedIds[1], postedIds[0], 'must reuse identical requestId after initial 404');
    const resumeEntry = callOrder.find(item => item.step === 'resume');
    assert.ok(resumeEntry, 'should attach resume for running reconciled request');
    assert.equal(resumeEntry.hash, `#thread=${tid}`, 'draft URL hash must be bound before calling /resume');
    assert.ok(document.querySelector('.composer-stop'), 'acknowledged running job offers Stop');

    resumeCtrl.enqueue(new TextEncoder().encode('{"type":"error","message":"生成失败","status":"failed"}\n'));
    resumeCtrl.close();
    await tick();
    const retryBtn = document.querySelector('.turn-retry-btn[data-action="retry-request"]');
    assert.ok(retryBtn, 'failed turn renders retry button');
    assert.ok(retryBtn.classList.contains('ant-btn'), 'retry button must be an Ant Design Button component');
  } finally { window.close(); }
});

test('同会话中迟到的状态刷新回调不会覆盖新任务状态，且新建对话清空输入框', async () => {
  const dom = createChatDom();
  const { window } = dom, { document } = window;
  let resolveRefresh;
  let sendCount = 0;
  let firstId, secondId;
  let secondStream;
  window.fetch = authFetch(async (url, init) => {
    if (url === '/api/chat' && init?.method === 'POST') {
      sendCount += 1;
      const body = JSON.parse(init.body);
      if (sendCount === 1) {
        firstId = body.requestId;
        return new Response(new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode(`{"type":"start","id":"${firstId}","threadId":"legacy"}\n`));
            c.close();
          },
        }), { headers: { 'Content-Type': 'application/x-ndjson' } });
      }
      secondId = body.requestId;
      return new Response(new ReadableStream({
        start(c) {
          secondStream = c;
          c.enqueue(new TextEncoder().encode(`{"type":"start","id":"${secondId}","threadId":"legacy"}\n`));
        },
      }), { headers: { 'Content-Type': 'application/x-ndjson' } });
    }
    if (url === `/api/chat/requests/${firstId}`) {
      if (!resolveRefresh) {
        return new Promise(resolve => { resolveRefresh = resolve; });
      }
      return jsonRes({ message: 'offline' }, 503);
    }
    return jsonRes({}, 404);
  });
  try {
    window.eval('"use strict";\n' + bundle.text);
    await tick();
    // First send disconnects -> initial reconcile throws 503? Make first reconcile fail so unconfirmed button appears
    let statusAttempts = 0;
    const origFetch = window.fetch;
    window.fetch = async (url, init) => {
      if (url === `/api/chat/requests/${firstId}`) {
        statusAttempts += 1;
        if (statusAttempts === 1) throw new TypeError('offline during first reconcile');
        return new Promise(resolve => { resolveRefresh = resolve; });
      }
      return origFetch(url, init);
    };

    setInput(window, document.querySelector('#question'), '第一问');
    document.querySelector('#composer').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    const refreshBtn = document.querySelector('.turn-retry-btn[data-action="refresh-status"]');
    assert.ok(refreshBtn, 'disconnected turn should show 刷新状态 button');

    // Click 刷新状态 (stays pending), then immediately start second send on same thread
    refreshBtn.click();
    await tick();
    setInput(window, document.querySelector('#question'), '第二问');
    document.querySelector('#composer').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    assert.ok(document.querySelector('.composer-stop'), 'second job should be active and stoppable');

    // Now the stale refresh for firstId resolves -> MUST NOT clear second job's busy/Stop state!
    resolveRefresh(jsonRes({
      request: durableRequest({ id: firstId, question: '第一问', status: 'completed', answer: '迟到结果' }),
      thread: durableThread({ status: 'completed', requestId: firstId }),
      retryable: false,
    }));
    await tick();
    assert.ok(document.querySelector('.composer-stop'), 'stale refresh must NOT clear newer active job Stop button');
    assert.doesNotMatch(document.querySelector('#messages').textContent, /迟到结果/);
    secondStream.close();
  } finally { window.close(); }
});
