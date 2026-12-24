import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';

const { outputFiles: [bundle] } = buildSync({
  entryPoints: [fileURLToPath(new URL('../src/chat.js', import.meta.url))],
  bundle: true,
  format: 'esm',
  write: false,
});

const chatHtml = readFileSync(new URL('../chat.html', import.meta.url), 'utf8');
const tick = () => new Promise(resolve => setTimeout(resolve, 25));
const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8' },
});
const durableThread = (overrides = {}) => ({
  id: 'legacy', title: null, updatedAt: null, pinned: false, status: null, requestId: null, ...overrides,
});

function createStreamHarness({ allowRetry = false } = {}) {
  const dom = new JSDOM(chatHtml, { url: 'http://127.0.0.1:9090/', runScripts: 'outside-only' });
  const { window } = dom;
  const { document } = window;
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.setInterval = () => 0;

  let stream;
  let lastRequestId;
  const retryUrls = [];
  window.fetch = async (url, init) => {
    if (url === '/api/me') return jsonRes({ id: 'u1', email: 'member@example.test', role: 'user' });
    if (url === '/api/me/profile') return jsonRes({ displayName: null, avatarUrl: null });
    if (url === '/api/auth/config') return jsonRes({}, 404);
    if (url.startsWith('/api/chat/threads') && (!init?.method || init.method === 'GET')) {
      return jsonRes({ threads: [durableThread()] });
    }
    if (url.startsWith('/api/chat/history')) return jsonRes({ history: [], requests: [] });
    if (url === '/api/chat' && init?.method === 'POST') {
      lastRequestId = JSON.parse(init.body).requestId;
      return new Response(new ReadableStream({ start(c) { stream = c; } }), {
        headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8' },
      });
    }
    if (allowRetry && url === `/api/chat/requests/${lastRequestId}/retry` && init?.method === 'POST') {
      retryUrls.push(url);
      return new Response(new ReadableStream({ start(c) { stream = c; } }), {
        headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8' },
      });
    }
    return jsonRes({}, 404);
  };

  const push = async (...events) => {
    stream.enqueue(new TextEncoder().encode(events.map(e => JSON.stringify(e) + '\n').join('')));
    await setImmediate();
  };
  const submit = text => {
    const q = document.querySelector('#question');
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(q, text);
    q.dispatchEvent(new window.Event('input', { bubbles: true }));
    document.querySelector('#composer').dispatchEvent(new window.Event('submit', { cancelable: true }));
  };

  return {
    window,
    document,
    retryUrls,
    getRequestId: () => lastRequestId,
    closeStream: () => stream.close(),
    push,
    submit,
  };
}

test('知识库首轮直通完成自动收起过程，补查更正期间展示进度提示而非孤立前缀，终帧替换为已审核引用', async () => {
  const harness = createStreamHarness();
  const { window, document, push, submit } = harness;
  const copied = [];
  const docId = 'a'.repeat(32);
  const citationUrl = `http://127.0.0.1:9090/?citation=${docId}:1&start=28&end=49`;
  const approved1 = `门禁工牌损坏后须交回前台办理换发。[1]\n\n资料来源\n[1] [门禁工牌使用说明.md · 第 12–14 行](${citationUrl})`;
  const approved2 = `更正：损坏的门禁工牌须交回前台办理换发。[1]\n\n资料来源\n[1] [门禁工牌使用说明.md · 第 12–14 行](${citationUrl})`;
  window.navigator.clipboard = { writeText: text => copied.push(text) };

  try {
    window.eval('"use strict";\n' + bundle.text);
    await tick();

    submit('门禁工牌坏了怎么办？');
    await tick();
    await push({ type: 'start', id: harness.getRequestId(), threadId: 'legacy' }, { type: 'step', text: '已检索到 1 条知识库资料' });
    const details1 = document.querySelectorAll('#messages details')[0];
    assert.equal(details1.open, true);
    await push({ type: 'done', answer: approved1 });
    harness.closeStream();
    await tick();
    assert.equal(details1.open, false, 'first-pass non-streaming knowledge answer should collapse details on done');
    assert.equal(document.querySelectorAll('.chat-answer a')[0].href, citationUrl);

    submit('通行凭证损坏怎么换发？');
    await tick();
    await push(
      { type: 'start', id: harness.getRequestId(), threadId: 'legacy' },
      { type: 'step', text: '已检索到 1 条知识库资料' },
      { type: 'step', text: '已检索到 2 条知识库资料' },
      { type: 'correction', text: '更正：' },
    );
    const details2 = document.querySelectorAll('#messages details')[1];
    const answer2 = document.querySelectorAll('.chat-answer')[1];
    const note2 = document.querySelectorAll('#messages article [role=status]')[1];
    assert.equal(details2.open, true, 'prefix-only correction should keep retrieval steps visible while rewriting');
    assert.equal(details2.querySelector('summary').textContent, '查看过程 · 2 步');
    assert.equal(answer2.textContent.trim(), '', 'prefix-only correction must not render bare 更正：');
    assert.equal(note2.textContent, '正在核实并更正回答…');

    await push({ type: 'done', answer: approved2 });
    harness.closeStream();
    await tick();
    assert.equal(details2.open, false, 'completed corrected answer should collapse details');
    assert.equal(note2.textContent, '');
    assert.match(answer2.textContent, /更正：损坏的门禁工牌须交回前台办理换发。\[1\]/);
    assert.equal(answer2.querySelector('a').href, citationUrl);
    const copyBtns = [...document.querySelectorAll('button[aria-label="复制回答"]')];
    copyBtns[1].click();
    assert.deepEqual(copied, [approved2]);
  } finally {
    window.close();
  }
});

test('联网检索更正先清空旧草稿并提示核实，收到改写首字后拼接更正前缀，终帧保留搜索来源', async () => {
  const harness = createStreamHarness();
  const { window, document, push, submit } = harness;
  try {
    window.eval('"use strict";\n' + bundle.text);
    await tick();
    submit('最新政策是什么？');
    await tick();
    await push(
      { type: 'start', id: harness.getRequestId(), threadId: 'legacy' },
      { type: 'step', text: '已检索到 2 条资料' },
      { type: 'delta', text: '待审核的旧草稿' },
    );
    const answer = document.querySelector('.chat-answer');
    const note = document.querySelector('#messages article [role=status]');
    assert.match(answer.textContent, /待审核的旧草稿/);

    await push({ type: 'correction', text: '更正：' }, { type: 'delta', text: '   ' });
    assert.equal(answer.textContent.trim(), '', 'correction must clear old draft and not show bare prefix');
    assert.equal(note.textContent, '正在核实并更正回答…');

    await push({ type: 'delta', text: '核实后的结论' });
    assert.match(answer.textContent, /更正：核实后的结论/);
    assert.equal(note.textContent, '');

    await push({ type: 'done', answer: '更正：核实后的结论。[1]\n\n搜索来源\n[1] https://example.org/verified' });
    harness.closeStream();
    await tick();
    assert.match(answer.textContent, /更正：核实后的结论。\[1\]/);
    const link = answer.querySelector('a');
    assert.equal(link.href, 'https://example.org/verified');
    assert.equal(link.target, '_blank');
  } finally {
    window.close();
  }
});

test('知识库拒答或交付前撤销会清理更正中状态并提供原位重试，重试时重新展开过程步骤', async () => {
  const harness = createStreamHarness({ allowRetry: true });
  const { window, document, push, submit, retryUrls } = harness;
  try {
    window.eval('"use strict";\n' + bundle.text);
    await tick();
    submit('宠物疫苗可以报销吗？');
    await tick();
    await push(
      { type: 'start', id: harness.getRequestId(), threadId: 'legacy' },
      { type: 'step', text: '已检索到 1 条知识库资料' },
      { type: 'correction', text: '更正：' },
      { type: 'error', status: 'failed', message: '知识库中未找到依据。可以换个关键词，或补充要查询的资料名称。' },
    );
    harness.closeStream();
    await tick();
    const details = document.querySelector('#messages details');
    assert.equal(document.querySelector('.chat-answer').textContent.trim(), '');
    assert.equal(details.hidden, true);
    assert.match(document.querySelector('#messages article [role=status]').textContent, /知识库中未找到依据/);
    const retryBtn = document.querySelector('.turn-retry-btn[data-action="retry-request"]');
    assert.ok(retryBtn);

    retryBtn.click();
    await tick();
    assert.deepEqual(retryUrls, [`/api/chat/requests/${harness.getRequestId()}/retry`]);
    assert.equal(document.querySelectorAll('#messages article > p').length, 1);
    await push({ type: 'start', id: harness.getRequestId(), threadId: 'legacy' }, { type: 'step', text: '已检索到 1 条知识库资料' });
    assert.equal(details.hidden, false);
    assert.equal(details.open, true, 'retry must reset details.open so live retrieval steps are visible');
    await push({ type: 'done', answer: '已补充制度：不支持宠物疫苗报销。[1]' });
    harness.closeStream();
    await tick();
    assert.equal(details.open, false);
    assert.equal(document.querySelector('.turn-retry-btn'), null);
    assert.match(document.querySelector('.chat-answer').textContent, /不支持宠物疫苗报销/);
  } finally {
    window.close();
  }
});
