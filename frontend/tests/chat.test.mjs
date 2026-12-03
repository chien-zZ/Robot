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

const tick = () => new Promise(resolve => setTimeout(resolve, 15));
function createChatDom() {
  const dom = new JSDOM(readFileSync(new URL('../chat.html', import.meta.url), 'utf8'), { runScripts: 'outside-only' });
  dom.window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  dom.window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  return dom;
}
function setInput(window, el, value) {
  Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(el, value);
  el.dispatchEvent(new window.Event('input', { bubbles: true }));
}

test('网页对话显示等待和来源，出错保留原问题并可重试', async () => {
  const dom = createChatDom();
  const { window } = dom;
  try {
    let respond;
    window.fetch = (_url, { body }) => {
      assert.deepEqual(JSON.parse(body), { question: '审批期限' });
      return new Promise(resolve => { respond = resolve; });
    };
    window.eval('"use strict";\n' + bundle.text);
    const question = window.document.querySelector('#question');
    const form = window.document.querySelector('#composer');
    const send = () => form.dispatchEvent(new window.Event('submit', { cancelable: true }));
    setInput(window, question, '审批期限');
    send();
    assert.match(window.document.querySelector('article [role=status]').textContent, /正在等待/);
    respond({ ok: false, json: async () => ({ message: '知识库暂时不可用，请稍后重试。' }) });
    await setImmediate();
    assert.equal(question.value, '');
    assert.equal(window.document.querySelector('article > p').textContent, '审批期限');
    assert.match(window.document.querySelector('article [role=status]').textContent, /暂时不可用/);
    setInput(window, question, '审批期限');
    send();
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
    window.fetch = async () => ({ ok: true, json: async () => ({ answer }) });
    window.eval('"use strict";\n' + bundle.text);
    const { document } = window;
    setInput(window, document.querySelector('#question'), '**原样** <b>显示</b>');
    document.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await setImmediate();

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
  window.fetch = async (_url, init) => {
    if (!init) return { ok: true, json: async () => ({ reminders: [{ code: 'R1', text: '到时提醒' }] }) };
    requests.push(JSON.parse(init.body));
    return new Response(new ReadableStream({ start(controller) { stream = controller; } }), {
      headers: { 'Content-Type': 'application/x-ndjson' },
    });
  };
  const push = async (...events) => {
    const bytes = new TextEncoder().encode(events.map(event => JSON.stringify(event) + '\n').join(''));
    for (const byte of bytes) stream.enqueue(Uint8Array.of(byte));
    await setImmediate();
  };
  try {
    window.eval(bundle.text);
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
    submit(); late.enqueue(new TextEncoder().encode('{"type":"delta","text":"迟到"}\n'));
    await push({ type: 'delta', text: '部分' }); stream.close(); await setImmediate();
    assert.deepEqual(requests[1], { question: '新问题', revises: 'one' });
    assert.doesNotMatch(document.querySelector('#messages').textContent, /迟到|原问题/);
    assert.match(document.querySelector('#messages').textContent, /部分.*连接中断/s);
  } finally { window.close(); }
});

test('流式 error 事件不白屏，原位提示错误且可继续提问', async () => {
  const dom = createChatDom();
  const { window } = dom, { document } = window;
  window.TextDecoderStream = TextDecoderStream;
  let calls = 0;
  window.fetch = async () => (++calls === 1
    ? new Response(new ReadableStream({ start(c) {
      c.enqueue(new TextEncoder().encode('{"type":"start","id":"e1"}\n{"type":"error","message":"模型暂时无法回答，请重试。"}\n'));
      c.close();
    } }), { headers: { 'Content-Type': 'application/x-ndjson' } })
    : { ok: true, json: async () => ({ answer: '恢复正常回答。' }) });
  try {
    window.eval(bundle.text);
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
