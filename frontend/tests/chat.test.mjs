import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { JSDOM } from 'jsdom';

test('网页对话显示等待和来源，出错保留原问题并可重试', async () => {
  const dom = new JSDOM(readFileSync(new URL('../chat.html', import.meta.url), 'utf8'), { runScripts: 'outside-only' });
  const { window } = dom;
  try {
    let respond;
    window.fetch = (_url, { body }) => {
      assert.deepEqual(JSON.parse(body), { question: '审批期限', mode: 'knowledge' });
      return new Promise(resolve => { respond = resolve; });
    };
    window.eval(readFileSync(new URL('../src/chat.js', import.meta.url), 'utf8'));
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
