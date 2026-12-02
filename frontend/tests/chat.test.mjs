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

test('网页对话显示等待和来源，出错保留原问题并可重试', async () => {
  const dom = new JSDOM(readFileSync(new URL('../chat.html', import.meta.url), 'utf8'), { runScripts: 'outside-only' });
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
    question.value = '审批期限';
    send();
    assert.match(window.document.querySelector('#chat-status').textContent, /正在生成/);
    respond({ ok: false, json: async () => ({ message: '知识库暂时不可用，请稍后重试。' }) });
    await setImmediate();
    assert.equal(question.value, '审批期限');
    assert.match(window.document.querySelector('#chat-error').textContent, /暂时不可用/);
    send();
    respond({ ok: true, json: async () => ({ answer: '审批需七个工作日。[1]\n[1] 手册.md' }) });
    await setImmediate();
    assert.equal(question.value, '');
    assert.match(window.document.querySelector('#messages').textContent, /手册\.md/);
  } finally { window.close(); }
});

test('网页只渲染助手 Markdown，保留来源和代码，并限制链接和图片', async () => {
  const dom = new JSDOM(readFileSync(new URL('../chat.html', import.meta.url), 'utf8'), { runScripts: 'outside-only' });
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
    document.querySelector('#question').value = '**原样** <b>显示</b>';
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
