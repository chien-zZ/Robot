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

const tick = () => new Promise(resolve => setTimeout(resolve, 20));
function createChatDom() {
  const dom = new JSDOM(readFileSync(new URL('../chat.html', import.meta.url), 'utf8'), {
    url: 'http://127.0.0.1:9090/',
    runScripts: 'outside-only',
  });
  dom.window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  dom.window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  return dom;
}
function authFetch(handler, { threads = [{ id: 'legacy', title: null, updatedAt: null }] } = {}) {
  return async (url, init) => {
    if (url === '/api/me') return { ok: true, status: 200, json: async () => ({ id: 'u1', email: 'member@example.test', role: 'user' }) };
    if (url === '/api/me/profile') return { ok: true, status: 200, json: async () => ({ displayName: null, avatarUrl: null }) };
    if (url === '/api/auth/config') return { ok: false, status: 404, json: async () => ({}) };
    if (url === '/api/chat/threads' && (!init || !init.method || init.method === 'GET')) {
      return { ok: true, status: 200, json: async () => ({ threads }) };
    }
    if (url.startsWith('/api/chat/history')) return { ok: true, status: 200, json: async () => ({ history: [] }) };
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

test('网页对话显示等待和来源，出错保留原问题并可重试', async () => {
  const dom = createChatDom();
  const { window } = dom;
  try {
    let respond;
    window.fetch = authFetch((_url, { body }) => {
      assert.deepEqual(JSON.parse(body), { question: '审批期限', threadId: 'legacy' });
      return new Promise(resolve => { respond = resolve; });
    });
    window.eval('"use strict";\n' + bundle.text);
    await tick();
    const question = window.document.querySelector('#question');
    const form = window.document.querySelector('#composer');
    const send = () => form.dispatchEvent(new window.Event('submit', { cancelable: true }));
    setInput(window, question, '审批期限');
    send();
    await tick();
    assert.match(window.document.querySelector('article [role=status]').textContent, /正在等待/);
    respond({ ok: false, json: async () => ({ message: '知识库暂时不可用，请稍后重试。' }) });
    await setImmediate();
    assert.equal(question.value, '');
    assert.equal(window.document.querySelector('article > p').textContent, '审批期限');
    assert.match(window.document.querySelector('article [role=status]').textContent, /暂时不可用/);
    setInput(window, question, '审批期限');
    send();
    await tick();
    respond({ ok: true, json: async () => ({ answer: '审批需七个工作日。[1]\n[1] 手册.md' }) });
    await setImmediate();
    assert.equal(question.value, '');
    assert.match(window.document.querySelector('#messages').textContent, /手册\.md/);
  } finally { window.close(); }
});

test('网页只渲染助手 Markdown，保留来源和代码，并限制链接和图片', async () => {
  const dom = createChatDom();
  const { window } = dom;
  try {
    const answer = [
      '# 办理步骤', '1. **提交** [手册](https://example.org/manual)', '2. 等待审批', '',
      '```js', 'const result = a * b;', '```', '', '资料来源\n[1] https://example.org/source', '',
      '<i>原始 HTML</i>', '[无效链接](javascript:example)', '![图片说明](https://example.org/image.png)',
    ].join('\n');
    window.fetch = authFetch(async () => ({ ok: true, json: async () => ({ answer }) }));
    window.eval('"use strict";\n' + bundle.text);
    await tick();
    const { document } = window;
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

test('流中断与修订：消息动作和提醒不依赖最后一个节点', async () => {
  const dom = createChatDom();
  const { window } = dom, { document } = window;
  const requests = [], copied = [];
  let poll, stream;
  window.TextDecoderStream = TextDecoderStream;
  window.setInterval = fn => { poll = fn; };
  window.navigator.clipboard = { writeText: text => copied.push(text) };
  window.fetch = authFetch(async (_url, init) => {
    if (!init) return { ok: true, json: async () => ({ reminders: [{ code: 'R1', text: '到时提醒' }] }) };
    requests.push(JSON.parse(init.body));
    return new Response(new ReadableStream({ start(controller) { stream = controller; } }), {
      headers: { 'Content-Type': 'application/x-ndjson' },
    });
  });
  const push = async (...events) => {
    const bytes = new TextEncoder().encode(events.map(event => JSON.stringify(event) + '\n').join(''));
    for (const byte of bytes) stream.enqueue(Uint8Array.of(byte));
    await setImmediate();
  };
  try {
    window.eval(bundle.text);
    await tick();
    assert.equal(document.querySelectorAll('textarea').length, 1);
    const q = document.querySelector('#question'), submit = () => document.querySelector('form').requestSubmit();
    const click = label => [...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? b.textContent) === label).click();
    function composerIcons(labels) {
      const visible = [...document.querySelectorAll('.composer-send')].filter(button => !button.hidden);
      assert.deepEqual(visible.map(button => button.getAttribute('aria-label')), labels);
      for (const button of visible) {
        assert.equal(button.textContent.trim(), '');
        assert.equal(button.title, button.getAttribute('aria-label'));
        assert.ok(button.querySelector('svg[aria-hidden=true] path'));
      }
    }
    composerIcons(['发送']);
    setInput(window, q, '原问题');
    for (const extra of [{ isComposing: true }, { shiftKey: true }]) {
      q.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, ...extra }));
    }
    assert.equal(requests.length, 0);
    q.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await tick();
    assert.equal(q.value, '');
    composerIcons(['停止生成']);
    const actions = [...document.querySelectorAll('.message-action')];
    assert.deepEqual(actions.map(b => b.getAttribute('aria-label')), ['复制问题', '编辑问题', '复制回答']);
    for (const b of actions) {
      assert.equal(b.textContent, '');
      assert.ok(b.querySelector('svg[aria-hidden=true] path'));
      assert.equal(b.title, b.getAttribute('aria-label'));
    }
    const details = document.querySelector('details');
    await push({ type: 'start', id: 'one' }, { type: 'step', text: '已检索到 2 条资料' });
    assert.equal(details.open, true);
    await push({ type: 'delta', text: '**第一段**' });
    assert.equal(details.open, false);
    details.open = true;
    await poll();
    await push({ type: 'delta', text: '末尾' });
    assert.equal(details.open, true);
    click('停止生成');
    composerIcons(['发送']);
    click('复制问题'); click('复制回答');
    assert.deepEqual(copied, ['原问题', '**第一段**末尾']);
    assert.match(document.querySelector('#messages').textContent, /已停止生成/);
    assert.equal(document.querySelectorAll('.chat-answer')[1].textContent.trim(), '到时提醒');
    setInput(window, q, '保留草稿'); click('编辑问题'); setInput(window, q, '不要保存'); click('取消编辑');
    assert.equal(q.value, '保留草稿');
    click('编辑问题'); assert.equal(q.value, '原问题'); setInput(window, q, '新问题');
    composerIcons(['取消编辑', '重新生成']);
    const late = stream;
    submit();
    await tick();
    late.enqueue(new TextEncoder().encode('{"type":"delta","text":"迟到"}\n'));
    await push({ type: 'delta', text: '部分' }); stream.close(); await setImmediate();
    assert.deepEqual(requests[1], { question: '新问题', threadId: 'legacy', revises: 'one' });
    assert.doesNotMatch(document.querySelector('#messages').textContent, /迟到|原问题/);
    assert.match(document.querySelector('#messages').textContent, /部分.*连接中断/s);
  } finally { window.close(); }
});

test('流式 error 事件不白屏，原位提示错误且可继续提问', async () => {
  const dom = createChatDom();
  const { window } = dom, { document } = window;
  window.TextDecoderStream = TextDecoderStream;
  let calls = 0;
  window.fetch = authFetch(async () => (++calls === 1
    ? new Response(new ReadableStream({ start(c) {
      c.enqueue(new TextEncoder().encode('{"type":"start","id":"e1"}\n{"type":"error","message":"模型暂时无法回答，请重试。"}\n'));
      c.close();
    } }), { headers: { 'Content-Type': 'application/x-ndjson' } })
    : { ok: true, json: async () => ({ answer: '恢复正常回答。' }) }));
  try {
    window.eval(bundle.text);
    await tick();
    const q = document.querySelector('#question');
    setInput(window, q, '触发流式报错');
    document.querySelector('form').requestSubmit();
    await tick();
    assert.ok(document.querySelector('#composer'));
    assert.match(document.querySelector('article [role=status]').textContent, /模型暂时无法回答/);
    setInput(window, q, '重试问题');
    document.querySelector('form').requestSubmit();
    await tick();
    assert.match(document.querySelector('#messages').textContent, /恢复正常回答/);
  } finally { window.close(); }
});

test('仅在 /api/me 成功后加载对话列表与历史，展示加载态并按顺序恢复 Markdown 与复制动作', async () => {
  const dom = createChatDom();
  const { window } = dom, { document } = window;
  const calls = [], copied = [];
  let resolveMe, resolveHistory;
  window.setInterval = () => 0;
  window.navigator.clipboard = { writeText: text => copied.push(text) };
  window.fetch = async url => {
    calls.push(url);
    if (url === '/api/me') return new Promise(r => { resolveMe = r; });
    if (url === '/api/me/profile') return { ok: true, status: 200, json: async () => ({ displayName: null, avatarUrl: null }) };
    if (url === '/api/auth/config') return { ok: false, status: 404, json: async () => ({}) };
    if (url === '/api/chat/threads') return { ok: true, status: 200, json: async () => ({ threads: [{ id: 'legacy', title: null, updatedAt: null }] }) };
    if (url.startsWith('/api/chat/history')) return new Promise(r => { resolveHistory = r; });
    return { ok: false, status: 404, json: async () => ({}) };
  };
  try {
    window.eval('"use strict";\n' + bundle.text);
    await tick();
    assert.deepEqual(calls.filter(u => u.startsWith('/api/chat/')), [], 'must not fetch chat data before /api/me succeeds');
    resolveMe({ ok: true, status: 200, json: async () => ({ id: 'u1', email: 'member@example.test', role: 'user' }) });
    await tick();
    assert.deepEqual(calls.filter(u => u.startsWith('/api/chat/history')), ['/api/chat/history?threadId=legacy']);
    assert.ok(document.querySelector('#history-state.is-loading'));
    assert.match(document.querySelector('#history-state').textContent, /正在加载历史对话/);
    assert.equal(document.querySelector('#empty'), null);

    resolveHistory({
      ok: true, status: 200, json: async () => ({
        history: [
          { question: '第一问 **原样**', reply: '**第一答** [规范](https://example.org/doc)' },
          { question: '第二问', reply: '第二答内容' },
        ],
      }),
    });
    await tick();
    assert.equal(document.querySelector('#history-state'), null);
    assert.equal(document.querySelector('#empty'), null);
    const questions = [...document.querySelectorAll('#messages article > p')].map(n => n.textContent);
    assert.deepEqual(questions, ['第一问 **原样**', '第二问']);
    const answers = [...document.querySelectorAll('#messages .chat-answer')];
    assert.equal(answers.length, 2);
    assert.equal(answers[0].querySelector('strong').textContent, '第一答');
    assert.equal(answers[0].querySelector('a').href, 'https://example.org/doc');
    assert.equal(answers[1].textContent.trim(), '第二答内容');
    const actionLabels = [...document.querySelectorAll('.message-action')].map(b => b.getAttribute('aria-label'));
    assert.deepEqual(actionLabels, ['复制问题', '复制回答', '复制问题', '复制回答']);
    document.querySelectorAll('.message-action')[0].click();
    document.querySelectorAll('.message-action')[1].click();
    assert.deepEqual(copied, ['第一问 **原样**', '**第一答** [规范](https://example.org/doc)']);
  } finally { window.close(); }
});

test('空历史展示欢迎引导，错误态支持重试并区分 403 无权与 5xx 故障', async () => {
  const domEmpty = createChatDom();
  try {
    domEmpty.window.setInterval = () => 0;
    domEmpty.window.fetch = authFetch(async () => ({ ok: true, status: 200, json: async () => ({ answer: '收到' }) }), { threads: [] });
    domEmpty.window.eval('"use strict";\n' + bundle.text);
    await tick();
    assert.ok(domEmpty.window.document.querySelector('#empty'));
    assert.equal(domEmpty.window.document.querySelector('#history-state'), null);
  } finally { domEmpty.window.close(); }

  const domErr = createChatDom();
  const { window } = domErr, { document } = window;
  let attempts = 0;
  window.setInterval = () => 0;
  window.fetch = async url => {
    if (url === '/api/me') return { ok: true, status: 200, json: async () => ({ id: 'u1', email: 'member@example.test', role: 'user' }) };
    if (url === '/api/me/profile') return { ok: true, status: 200, json: async () => ({ displayName: null, avatarUrl: null }) };
    if (url === '/api/auth/config') return { ok: false, status: 404, json: async () => ({}) };
    if (url === '/api/chat/threads') return { ok: true, status: 200, json: async () => ({ threads: [{ id: 'legacy', title: null, updatedAt: null }] }) };
    if (url.startsWith('/api/chat/history')) {
      attempts += 1;
      if (attempts === 1) return { ok: false, status: 503, json: async () => ({ message: '历史记录暂时不可用' }) };
      return { ok: true, status: 200, json: async () => ({ history: [{ question: '重试后的问题', reply: '重试后的回答' }] }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  try {
    window.eval('"use strict";\n' + bundle.text);
    await tick();
    assert.ok(document.querySelector('#history-state.is-error'));
    assert.match(document.querySelector('#history-state').textContent, /历史记录暂时不可用/);
    assert.equal(document.querySelector('#question').disabled, false);
    document.querySelector('.history-retry-btn').click();
    await tick();
    assert.equal(attempts, 2);
    assert.equal(document.querySelector('#history-state'), null);
    assert.match(document.querySelector('#messages').textContent, /重试后的问题.*重试后的回答/s);
  } finally { domErr.window.close(); }

  const domForbidden = createChatDom();
  domForbidden.window.setInterval = () => 0;
  domForbidden.window.fetch = async url => {
    if (url === '/api/me') return { ok: true, status: 200, json: async () => ({ id: 'u1', email: 'member@example.test', role: 'user' }) };
    if (url === '/api/me/profile') return { ok: true, status: 200, json: async () => ({ displayName: null, avatarUrl: null }) };
    if (url === '/api/auth/config') return { ok: false, status: 404, json: async () => ({}) };
    if (url === '/api/chat/threads') return { ok: true, status: 200, json: async () => ({ threads: [{ id: 'legacy', title: null, updatedAt: null }] }) };
    if (url.startsWith('/api/chat/history')) return { ok: false, status: 403, json: async () => ({ message: '无权读取当前会话历史' }) };
    return { ok: false, status: 404, json: async () => ({}) };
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
  window.setInterval = () => 0;
  window.fetch = async (url, init) => {
    if (url === '/api/me') return { ok: true, status: 200, json: async () => currentUser };
    if (url === '/api/me/profile') return { ok: true, status: 200, json: async () => ({ displayName: null, avatarUrl: null }) };
    if (url === '/api/auth/config') return { ok: false, status: 404, json: async () => ({}) };
    if (url === '/api/logout') { currentUser = null; return { ok: true, status: 200, json: async () => ({ ok: true }) }; }
    if (url === '/api/login') {
      const { email } = JSON.parse(init.body);
      currentUser = { id: email.startsWith('bob') ? 'u-b' : 'u-c', email, role: 'user' };
      return { ok: true, status: 200, json: async () => currentUser };
    }
    if (url === '/api/chat/threads') return { ok: true, status: 200, json: async () => ({ threads: [{ id: 'legacy', title: null, updatedAt: null }] }) };
    if (url.startsWith('/api/chat/history')) {
      historyCalls += 1;
      if (historyCalls === 1) return new Promise(r => { resolveSlowAlice = r; });
      if (historyCalls === 2) return { ok: true, status: 200, json: async () => ({ history: [{ question: 'Bob 的问题', reply: 'Bob 的回答' }] }) };
      if (historyCalls === 3) return { ok: false, status: 401, json: async () => ({ message: '请登录账号' }) };
      return { ok: true, status: 200, json: async () => ({ history: [] }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  try {
    window.eval('"use strict";\n' + bundle.text);
    await tick();
    assert.ok(document.querySelector('#history-state.is-loading'));

    await clickLogout(document);
    await tick();
    assert.equal(document.querySelector('#login').hidden, false);
    assert.equal(document.querySelector('#messages').children.length, 0);

    document.querySelector('#auth-email').value = 'bob@example.test';
    document.querySelector('#auth-password').value = 'bob-password-15-chars';
    document.querySelector('#credentials').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    assert.match(document.querySelector('#messages').textContent, /Bob 的问题.*Bob 的回答/s);

    resolveSlowAlice({
      ok: true, status: 200, json: async () => ({ history: [{ question: 'Alice 的机密', reply: 'Alice 的回复' }] }),
    });
    await tick();
    assert.doesNotMatch(document.querySelector('#messages').textContent, /Alice/);
    assert.match(document.querySelector('#messages').textContent, /Bob 的问题/);

    await clickLogout(document);
    await tick();
    assert.equal(document.querySelector('#messages').querySelectorAll('article').length, 0);
    document.querySelector('#auth-email').value = 'charlie@example.test';
    document.querySelector('#auth-password').value = 'charlie-password-15';
    document.querySelector('#credentials').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    assert.equal(document.querySelector('#login').hidden, false);
    assert.match(document.querySelector('#login-error').textContent, /已过期/);
    assert.equal(document.querySelector('#messages').querySelectorAll('article').length, 0);

    document.querySelector('#auth-email').value = 'charlie@example.test';
    document.querySelector('#auth-password').value = 'charlie-password-15';
    document.querySelector('#credentials').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    assert.ok(document.querySelector('#empty'));
    assert.doesNotMatch(document.querySelector('#messages').textContent, /Alice|Bob/);
  } finally { window.close(); }
});

test('开发代理白名单包含全部对话与账号接口并保留卡片预览路由', () => {
  const devSource = readFileSync(new URL('../dev.mjs', import.meta.url), 'utf8');
  for (const path of ['/api/chat/history', '/api/chat/threads', '/api/me/profile', '/api/me/avatar', '/api/me/password']) {
    assert.match(devSource, new RegExp(`['"]${path.replace(/\//g, '\\/')}['"]`), `dev.mjs should allow ${path}`);
  }
  assert.match(devSource, /card-preview/);
});
