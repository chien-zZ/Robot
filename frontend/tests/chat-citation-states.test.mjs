import assert from 'node:assert/strict';
import test from 'node:test';
import {
  baseAuthResponse, json, makeHistoryRequest, runChatWorkspace, streamFrames, submitQuestion, tick,
} from './chat-action-helpers.mjs';

const id = '22222222-2222-4222-8222-222222222222';
const thread = { id: 'legacy', title: null, updatedAt: null, pinned: false, status: 'completed', requestId: id };
const origin = 'http://127.0.0.1:9090';
const first = `${origin}/?citation=${'a'.repeat(32)}:2&start=0&end=7`;
const second = `${origin}/api/chat?citation=${'b'.repeat(32)}:1`;
const answer = `**请先登记。**[1][2]\n\n资料来源\n[1] [登记表\\.md · 第 3 行](${first})\n[2] [旧手册 · 第 1 页](${second})`;
const request = overrides => makeHistoryRequest(id, thread.id, '怎么办？', { actionAvailable: false, answer, ...overrides });
const links = box => [...box.querySelectorAll('a')].map(link => link.href);

function withHistory(data, next = () => json({}, 404)) {
  return async (url, init) => {
    const base = baseAuthResponse(url, { threads: [thread] });
    if (base) return base;
    if (url.startsWith('/api/chat/history?')) return json(data);
    return next(url, init);
  };
}

test('交错历史按各自编号标记来源，保留原文、位置、复制和顺序，刷新可恢复原链接', async () => {
  const data = {
    history: [{ question: '之前的问题', reply: answer, citationStates: ['deleted', 'available'] }],
    requests: [request({ citationStates: ['available', 'updated'] })],
    order: [{ kind: 'request', id }, { kind: 'history', index: 0 }],
  };
  await runChatWorkspace(withHistory(data), {}, async ({ document, window }) => {
    const [saved, old] = document.querySelectorAll('.chat-answer');
    assert.deepEqual(links(saved), [first]);
    assert.deepEqual(links(old), [second]);
    assert.equal(saved.querySelector('strong').textContent, '请先登记。');
    assert.match(saved.textContent, /\[1\]\[2\][\s\S]*资料来源\s*\[1\] 登记表.md · 第 3 行\s*\[2\] 旧手册 · 第 1 页（已更新）/u);
    assert.match(old.textContent, /登记表.md · 第 3 行（已失效）/u);
    assert.equal(saved.innerHTML.includes(second), false);
    const copies = [];
    window.navigator.clipboard = { writeText: value => copies.push(value) };
    for (const control of document.querySelectorAll('[aria-label="复制回答"]')) control.click();
    assert.deepEqual(copies, [answer, answer]);
  });
  await runChatWorkspace(withHistory({ history: [], requests: [request()] }), {}, async ({ document }) => {
    assert.deepEqual(links(document.querySelector('.chat-answer')), [first, second]);
    assert.equal(document.querySelector('.citation-note'), null);
  });
});

test('旧资料、未知与缺失状态逐项安全降级，普通链接和代码保持原样', async () => {
  const regular = 'https://example.test/help?citation=123';
  const body = `[帮助](${regular}) 和 \`[1] [示例](${first})\`\n\n${answer}`;
  const history = [[], null, 'available', ['constructor', {}], ['restricted'], ['unavailable', 'available']]
    .map(citationStates => ({ question: '旧问题', reply: body, citationStates }));
  history.push({ question: '旧资料', reply: '正文[2][1]\n\n资料来源\n[2] 旧件\n[1] 原件', citationStates: ['restricted', 'updated'] });
  history.push({ question: '普通问题', reply: '普通回答\n\n资料来源\n[1] 说明' });
  await runChatWorkspace(withHistory({ history, requests: [] }), {}, async ({ document }) => {
    const boxes = document.querySelectorAll('.chat-answer');
    for (const box of [...boxes].slice(0, 5)) {
      assert.deepEqual(links(box), [regular]);
      assert.equal(box.querySelector('code').textContent, `[1] [示例](${first})`);
      assert.match(box.textContent, /旧手册 · 第 1 页（无法核实）/u);
      assert.equal(box.querySelectorAll('.citation-note').length, 2);
    }
    assert.match(boxes[4].textContent, /登记表.md · 第 3 行（无权查看）/u);
    assert.deepEqual(links(boxes[5]), [regular, second]);
    assert.match(boxes[6].textContent, /旧件（已更新）\s*\[1\] 原件（无权查看）/u);
    assert.equal(boxes[7].querySelector('.citation-note'), null);
  });
});

test('只标记末尾编号来源，保留正文同形链接、代码、跨站原链接及格式化旧资料名称', async () => {
  const unrelated = 'https://example.org/?citation=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:1';
  const current = first.replace(origin, 'https://old.example.test');
  const reply = [
    `[示例](${unrelated}) 和 \`[1] 旧手册\``,
    `[1] [正文链接](${second})`,
    '',
    '资料来源',
    '[1] **旧手册** · 第 3 页',
    `[2] [现行手册](${current})`,
    `[3] [**历史资料**](${second}) · 第 2 页`,
    '[4] 补充说明',
    '[5] [外部网页](https://example.org/help)',
  ].join('\n');
  const citationStates = ['updated', 'available', 'restricted', 'deleted'];
  const history = [{ question: '如何登记？', reply, citationStates }];
  await runChatWorkspace(withHistory({ history, requests: [] }), {}, async ({ document, window }) => {
    const box = document.querySelector('.chat-answer');
    assert.deepEqual(links(box), [unrelated, second, current, 'https://example.org/help']);
    assert.equal(box.querySelector('code').textContent, '[1] 旧手册');
    assert.equal(box.firstElementChild.querySelector('.citation-note'), null);
    assert.deepEqual([...box.querySelectorAll('strong')].map(el => el.textContent), ['旧手册', '历史资料']);
    assert.equal(box.lastElementChild.textContent, [
      '资料来源',
      '[1] 旧手册 · 第 3 页（已更新）',
      '[2] 现行手册',
      '[3] 历史资料 · 第 2 页（无权查看）',
      '[4] 补充说明（已失效）',
      '[5] 外部网页',
    ].join('\n'));
    const copies = [];
    window.navigator.clipboard = { writeText: value => copies.push(value) };
    document.querySelector('[aria-label="复制回答"]').click();
    assert.deepEqual(copies, [reply]);
  });
});

for (const mode of ['resume', 'reconcile', 'replay', 'done']) {
  test(`${mode} 恢复已保存回答时仅禁用受限来源`, async () => {
    const running = request({ status: 'running', answer: null });
    const requests = mode === 'replay' ? [] : [running];
    const saved = request({ citationStates: ['restricted', 'available'] });
    const fetch = withHistory({ history: [], requests }, (url, init) => {
      if (url === '/api/chat' && init?.method === 'POST') {
        return json({ request: { ...saved, id: JSON.parse(init.body).requestId } });
      }
      if (url === `/api/chat/requests/${id}/resume`) {
        if (mode === 'resume') return json({ request: saved });
        const start = { type: 'start', id, threadId: thread.id };
        return mode === 'done' ? streamFrames(start, { type: 'done', ...saved }) : streamFrames(start);
      }
      if (url === `/api/chat/requests/${id}`) return json({ request: saved });
      return json({}, 404);
    });
    await runChatWorkspace(fetch, {}, async ({ document, window }) => {
      if (mode === 'replay') await submitQuestion(window, document, saved.question);
      assert.equal(document.querySelectorAll('.chat-answer').length, 1);
      const box = document.querySelector('.chat-answer');
      assert.deepEqual(links(box), [second]);
      assert.match(box.textContent, /登记表.md · 第 3 行（无权查看）/u);
      assert.equal(document.querySelector('.turn-retry-btn'), null);
    });
  });
}

test('重新生成未受理时恢复已保存的正文和来源状态', async () => {
  const failed = request({ status: 'interrupted', retryable: true, citationStates: ['updated', 'deleted'] });
  const fetch = withHistory({ history: [], requests: [failed] }, url =>
    url.endsWith('/retry') ? json({ message: '请稍后重试' }, 429) : json({}, 404));
  await runChatWorkspace(fetch, {}, async ({ document }) => {
    document.querySelector('.turn-retry-btn').click();
    await tick();
    const box = document.querySelector('.chat-answer');
    assert.match(box.textContent, /登记表.md · 第 3 行（已更新）/u);
    assert.match(box.textContent, /旧手册 · 第 1 页（已失效）/u);
    assert.deepEqual(links(box), []);
    assert.match(document.querySelector('#chat-error').textContent, /请稍后重试/u);
  });
});
