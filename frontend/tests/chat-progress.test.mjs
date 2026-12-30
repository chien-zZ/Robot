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
const encoder = new TextEncoder();

function createWorkspaceDom(url = 'http://127.0.0.1:9090/') {
  const dom = new JSDOM(chatHtml, { url, runScripts: 'outside-only' });
  const { window } = dom;
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.setInterval = () => 0;
  return dom;
}

function setField(window, el, value) {
  Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(el, value);
  el.dispatchEvent(new window.Event('input', { bubbles: true }));
}

function makeStream() {
  let controller;
  const response = new Response(new ReadableStream({
    start(c) { controller = c; },
  }), { status: 200, headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8' } });
  return {
    response,
    push(...frames) {
      for (const frame of frames) controller.enqueue(encoder.encode(JSON.stringify(frame) + '\n'));
    },
    close() { controller.close(); },
    error(err) { controller.error(err); },
  };
}

test('网页对话协商 progress=1、按 ID 原位更新实时步骤、完成后自动折叠且可展开、不泄露内部字段', async () => {
  const dom = createWorkspaceDom();
  const { window } = dom, { document } = window;
  const acceptHeaders = [];
  let activeStream;
  let lastRequestId;
  const tid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  window.fetch = async (url, init) => {
    if (url === '/api/me') return json({ id: 'u1', email: 'u@example.test', role: 'user' });
    if (url === '/api/me/profile') return json({ displayName: '林晓', avatarUrl: null });
    if (url === '/api/auth/config') return json({});
    if (url === '/api/chat/threads?lifecycle=durable') return json({ threads: [] });
    if (url === '/api/chat' && init?.method === 'POST') {
      acceptHeaders.push({ url, accept: init.headers?.Accept });
      lastRequestId = JSON.parse(init.body).requestId;
      activeStream = makeStream();
      return activeStream.response;
    }
    return json({}, 404);
  };

  try {
    window.eval('"use strict";\n' + bundle.text);
    await tick();
    setField(window, document.querySelector('#question'), '查一下杭州天气并计算费用');
    document.querySelector('#composer').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();

    assert.deepEqual(acceptHeaders, [{ url: '/api/chat', accept: 'application/x-ndjson; progress=1' }]);

    activeStream.push(
      { type: 'start', id: lastRequestId, threadId: tid },
      { type: 'progress', attempt: 1, step: { id: '1.1', kind: 'generation', status: 'running', durationMs: null } },
    );
    await tick();

    const details = document.querySelector('#messages details.turn-progress');
    assert.ok(details);
    assert.equal(details.hidden, false);
    assert.equal(details.open, true);
    assert.equal(details.dataset.progressState, 'running');
    assert.match(details.querySelector('.turn-progress-title').textContent, /正在生成回答/);

    // Complete 1.1 and start local_tool + external_tool with displayLabel + extra forbidden field that must not render
    activeStream.push(
      { type: 'progress', attempt: 1, step: { id: '1.1', kind: 'generation', status: 'completed', durationMs: 420 } },
      {
        type: 'progress', attempt: 1,
        step: {
          id: '1.2', kind: 'local_tool', status: 'running', durationMs: null,
          displayHint: 'math', displayLabel: '计算数值', rawArgs: 'secret-arg',
        },
      },
    );
    await tick();
    assert.match(details.querySelector('.turn-progress-title').textContent, /正在计算数值/);
    assert.equal(details.querySelectorAll('.turn-progress-step').length, 2, 'must update 1.1 in place with zero duplicates');
    assert.doesNotMatch(details.textContent, /secret-arg/);

    activeStream.push(
      {
        type: 'progress', attempt: 1,
        step: { id: '1.2', kind: 'local_tool', status: 'completed', durationMs: 14, displayHint: 'math', displayLabel: '计算数值' },
      },
      {
        type: 'progress', attempt: 1,
        step: { id: '1.3', kind: 'external_tool', status: 'running', durationMs: null, displayHint: 'weather', displayLabel: '查询天气' },
      },
      {
        type: 'progress', attempt: 1,
        step: { id: '1.3', kind: 'external_tool', status: 'completed', durationMs: 1250, displayHint: 'weather', displayLabel: '查询天气' },
      },
      { type: 'progress', attempt: 1, step: { id: '1.4', kind: 'review', status: 'running', durationMs: null } },
    );
    await tick();
    assert.match(details.querySelector('.turn-progress-title').textContent, /正在审核回复/);
    assert.equal(details.querySelectorAll('.turn-progress-step').length, 4);

    // Finish review + done -> automatically collapses, preserves order & timings, expandable
    activeStream.push(
      { type: 'progress', attempt: 1, step: { id: '1.4', kind: 'review', status: 'completed', durationMs: 185 } },
      { type: 'done', answer: '杭州今日多云 22°C，费用合计 549 元。' },
    );
    activeStream.close();
    await tick();

    assert.equal(details.hidden, false);
    assert.equal(details.open, false, 'finished progress must automatically fold');
    assert.equal(details.dataset.progressState, 'completed');
    assert.match(details.querySelector('.turn-progress-title').textContent, /已完成处理/);
    assert.match(details.querySelector('.turn-progress-meta').textContent, /共 4 步/);

    // User expands to inspect timings and statuses
    details.open = true;
    const steps = [...details.querySelectorAll('.turn-progress-step')];
    assert.deepEqual(steps.map(s => s.dataset.stepId), ['1.1', '1.2', '1.3', '1.4']);
    assert.equal(steps[1].querySelector('.turn-progress-label').textContent, '计算数值');
    assert.equal(steps[1].querySelector('.turn-progress-time').textContent, '14 ms');
    assert.equal(steps[2].querySelector('.turn-progress-label').textContent, '查询天气');
    assert.equal(steps[2].querySelector('.turn-progress-time').textContent, '1.25 s');
    assert.equal(steps[3].querySelector('.turn-progress-label').textContent, '审核回复');
    assert.match(document.querySelector('.chat-answer').textContent, /杭州今日多云/);
  } finally { window.close(); }
});

test('断线重连续订不重复步骤，停止与重试切换新 attempt 清空旧步骤，历史记录恢复已完成与中断步骤', async () => {
  const dom = createWorkspaceDom('http://127.0.0.1:9090/#thread=t-hist');
  const { window } = dom, { document } = window;
  const tid = 't-hist';
  const runningId = '11111111-1111-4111-8111-111111111111';
  const completedId = '22222222-2222-4222-8222-222222222222';
  const legacyId = '33333333-3333-4333-8333-333333333333';
  const acceptLog = [];
  let resumeStream;
  let retryStream;

  const runningSteps = [
    { id: '1.1', kind: 'generation', status: 'completed', durationMs: 310 },
    { id: '1.2', kind: 'external_tool', status: 'completed', durationMs: 640, displayHint: 'weather', displayLabel: '查询天气' },
    { id: '1.3', kind: 'review', status: 'running', durationMs: null },
  ];

  window.fetch = async (url, init) => {
    if (url === '/api/me') return json({ id: 'u1', email: 'u@example.test', role: 'user' });
    if (url === '/api/me/profile') return json({ displayName: '林晓', avatarUrl: null });
    if (url === '/api/auth/config') return json({});
    if (url === '/api/chat/threads?lifecycle=durable') {
      return json({
        threads: [{
          id: tid, title: '天气与历史', updatedAt: '2026-12-18T10:00:00Z',
          pinned: false, status: 'running', requestId: runningId,
        }],
      });
    }
    if (url === `/api/chat/history?lifecycle=durable&threadId=${tid}`) {
      return json({
        history: [],
        requests: [
          {
            id: legacyId, threadId: tid, question: '旧快照无步骤', mode: 'model', status: 'completed',
            createdAt: '2026-12-18T09:50:00Z', updatedAt: '2026-12-18T09:50:05Z',
            answer: '旧回答正文。', error: null, progress: { attempt: null, steps: [] },
          },
          {
            id: completedId, threadId: tid, question: '上次已中断的问题', mode: 'model', status: 'interrupted',
            createdAt: '2026-12-18T09:55:00Z', updatedAt: '2026-12-18T09:55:03Z',
            answer: null, error: '服务已重启，回答已中断。', retryable: true,
            progress: {
              attempt: 1,
              steps: [
                { id: '1.1', kind: 'retrieval', status: 'completed', durationMs: 95 },
                { id: '1.2', kind: 'generation', status: 'interrupted', durationMs: null },
              ],
            },
          },
          {
            id: runningId, threadId: tid, question: '请查杭州实时天气', mode: 'model', status: 'running',
            createdAt: '2026-12-18T10:00:00Z', updatedAt: '2026-12-18T10:00:01Z',
            answer: null, error: null,
            progress: { attempt: 1, steps: runningSteps },
          },
        ],
      });
    }
    if (url === `/api/chat/requests/${runningId}/resume`) {
      acceptLog.push({ url, accept: init?.headers?.Accept });
      resumeStream = makeStream();
      return resumeStream.response;
    }
    if (url === `/api/chat/requests/${runningId}/stop`) {
      return json({
        request: {
          id: runningId, threadId: tid, question: '请查杭州实时天气', mode: 'model', status: 'cancelled',
          createdAt: '2026-12-18T10:00:00Z', updatedAt: '2026-12-18T10:00:02Z',
          answer: null, error: '已停止本次回答。', retryable: true,
          progress: {
            attempt: 1,
            steps: [
              runningSteps[0],
              runningSteps[1],
              { id: '1.3', kind: 'review', status: 'cancelled', durationMs: null },
            ],
          },
        },
        thread: {
          id: tid, title: '天气与历史', updatedAt: '2026-12-18T10:00:02Z',
          pinned: false, status: 'cancelled', requestId: runningId,
        },
        retryable: true,
      });
    }
    if (url === `/api/chat/requests/${runningId}/retry`) {
      acceptLog.push({ url, accept: init?.headers?.Accept });
      retryStream = makeStream();
      return retryStream.response;
    }
    return json({}, 404);
  };

  try {
    window.eval('"use strict";\n' + bundle.text);
    await tick();

    // 1. Legacy snapshot with empty steps keeps details hidden
    const legacyTurn = document.querySelectorAll(`article[data-request-id="${legacyId}"]`)[1];
    assert.equal(legacyTurn.querySelector('details').hidden, true);

    // 2. Interrupted history turn restores collapsed progress with interrupted badge
    const interruptedTurn = document.querySelectorAll(`article[data-request-id="${completedId}"]`)[1];
    const interruptedDetails = interruptedTurn.querySelector('details.turn-progress');
    assert.equal(interruptedDetails.hidden, false);
    assert.equal(interruptedDetails.open, false);
    assert.equal(interruptedDetails.dataset.progressState, 'interrupted');
    assert.equal(interruptedDetails.querySelectorAll('.turn-progress-step').length, 2);

    // 3. Running history turn subscribes /resume with progress=1 and re-emitted steps do NOT duplicate
    assert.equal(acceptLog[0].accept, 'application/x-ndjson; progress=1');
    const runningTurn = document.querySelectorAll(`article[data-request-id="${runningId}"]`)[1];
    const runningDetails = runningTurn.querySelector('details.turn-progress');
    assert.equal(runningDetails.open, true);
    assert.equal(runningDetails.querySelectorAll('.turn-progress-step').length, 3);

    resumeStream.push(
      { type: 'start', id: runningId, threadId: tid },
      ...runningSteps.map(step => ({ type: 'progress', attempt: 1, step })),
    );
    await tick();
    assert.equal(runningDetails.querySelectorAll('.turn-progress-step').length, 3, 'resumed snapshot frames must not duplicate steps');

    // 4. Stop -> settles to cancelled, keeps progress collapsed and expandable
    document.querySelector('.composer-stop').click();
    await tick();
    assert.equal(runningDetails.hidden, false);
    assert.equal(runningDetails.open, false);
    assert.equal(runningDetails.dataset.progressState, 'cancelled');
    assert.equal(runningDetails.querySelector('[data-step-id="1.3"]').dataset.status, 'cancelled');

    // 5. Retry -> sends progress=1, clears attempt 1 steps, shows attempt 2 steps cleanly
    const retryBtn = runningTurn.querySelector('.turn-retry-btn[data-action="retry-request"]');
    assert.ok(retryBtn);
    retryBtn.click();
    await tick();
    assert.equal(acceptLog[1].accept, 'application/x-ndjson; progress=1');

    retryStream.push(
      { type: 'start', id: runningId, threadId: tid },
      { type: 'progress', attempt: 2, step: { id: '2.1', kind: 'generation', status: 'running', durationMs: null } },
      // Stale attempt 1 frame must be ignored
      { type: 'progress', attempt: 1, step: { id: '1.9', kind: 'review', status: 'failed', durationMs: 10 } },
    );
    await tick();
    assert.equal(runningDetails.open, true);
    assert.deepEqual([...runningDetails.querySelectorAll('.turn-progress-step')].map(s => s.dataset.stepId), ['2.1']);

    retryStream.push(
      { type: 'progress', attempt: 2, step: { id: '2.1', kind: 'generation', status: 'completed', durationMs: 280 } },
      { type: 'done', answer: '杭州晴，23°C。' },
    );
    retryStream.close();
    await tick();
    assert.equal(runningDetails.open, false);
    assert.equal(runningDetails.dataset.progressState, 'completed');
    assert.match(runningTurn.querySelector('.chat-answer').textContent, /杭州晴/);
  } finally { window.close(); }
});

test('安全撤回与失败保留结构化执行步骤（自动折叠且可展开），重试失败时恢复原失败步骤', async () => {
  const dom = createWorkspaceDom();
  const { window } = dom, { document } = window;
  let activeStream;
  let lastRequestId;
  const tid = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

  window.fetch = async (url, init) => {
    if (url === '/api/me') return json({ id: 'u1', email: 'u@example.test', role: 'user' });
    if (url === '/api/me/profile') return json({ displayName: '林晓', avatarUrl: null });
    if (url === '/api/auth/config') return json({});
    if (url === '/api/chat/threads?lifecycle=durable') return json({ threads: [] });
    if (url === '/api/chat' && init?.method === 'POST') {
      lastRequestId = JSON.parse(init.body).requestId;
      activeStream = makeStream();
      return activeStream.response;
    }
    if (url === `/api/chat/requests/${lastRequestId}/retry` && init?.method === 'POST') {
      return json({ message: '模型暂不可用，请稍后重试。' }, 503);
    }
    return json({}, 404);
  };

  try {
    window.eval('"use strict";\n' + bundle.text);
    await tick();
    setField(window, document.querySelector('#question'), '查一下外部天气接口');
    document.querySelector('#composer').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();

    activeStream.push(
      { type: 'start', id: lastRequestId, threadId: tid },
      { type: 'progress', attempt: 1, step: { id: '1.1', kind: 'external_tool', status: 'completed', durationMs: 310, displayHint: 'weather', displayLabel: '查询天气' } },
      { type: 'progress', attempt: 1, step: { id: '1.2', kind: 'external_retry', status: 'revoked', durationMs: 45, displayHint: 'generic', displayLabel: '重试外部查询' } },
      { type: 'delta', text: '未审核草稿内容' },
      { type: 'replace', text: '回答未通过安全复核，已撤回。' },
      { type: 'error', status: 'failed', message: '外部工具权限已变更，请重试。' },
    );
    activeStream.close();
    await tick();

    const details = document.querySelector('#messages details.turn-progress');
    assert.ok(details);
    assert.equal(details.hidden, false, 'structured progress must remain visible on failure/revoked');
    assert.equal(details.open, false, 'structured progress must collapse automatically on terminal failure');
    assert.equal(details.dataset.progressState, 'revoked');
    assert.equal(details.querySelectorAll('.turn-progress-step').length, 2);
    assert.equal(document.querySelector('.chat-answer').textContent.trim(), '', 'unapproved draft must be discarded');

    // Retry fails with 503 -> restores previous structured progress rather than wiping it
    const retryBtn = document.querySelector('.turn-retry-btn[data-action="retry-request"]');
    assert.ok(retryBtn);
    retryBtn.click();
    await tick();
    assert.equal(details.hidden, false);
    assert.equal(details.dataset.progressState, 'revoked');
    assert.equal(details.querySelectorAll('.turn-progress-step').length, 2);
    assert.match(document.querySelector('#chat-error').textContent, /模型暂不可用/);
  } finally { window.close(); }
});

test('成功 done 时残留的 running 步骤记为 interrupted 且无耗时，并保留既有权威终态且拒绝回退为 running', async () => {
  const dom = createWorkspaceDom();
  const { window } = dom, { document } = window;
  let activeStream;
  let lastRequestId;
  const tid = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

  window.fetch = async (url, init) => {
    if (url === '/api/me') return json({ id: 'u1', email: 'u@example.test', role: 'user' });
    if (url === '/api/me/profile') return json({ displayName: '林晓', avatarUrl: null });
    if (url === '/api/auth/config') return json({});
    if (url === '/api/chat/threads?lifecycle=durable') return json({ threads: [] });
    if (url === '/api/chat' && init?.method === 'POST') {
      lastRequestId = JSON.parse(init.body).requestId;
      activeStream = makeStream();
      return activeStream.response;
    }
    return json({}, 404);
  };

  try {
    window.eval('"use strict";\n' + bundle.text);
    await tick();
    setField(window, document.querySelector('#question'), '核查一个已完成但漏发步骤终态的回答');
    document.querySelector('#composer').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();

    activeStream.push(
      { type: 'start', id: lastRequestId, threadId: tid },
      { type: 'progress', attempt: 1, step: { id: '1.1', kind: 'generation', status: 'completed', durationMs: 320 } },
      // Late out-of-order running frame for 1.1 must not overwrite completed
      { type: 'progress', attempt: 1, step: { id: '1.1', kind: 'generation', status: 'running', durationMs: null } },
      { type: 'progress', attempt: 1, step: { id: '1.2', kind: 'local_tool', status: 'failed', durationMs: 40, displayHint: 'math', displayLabel: '计算数值' } },
      { type: 'progress', attempt: 1, step: { id: '1.3', kind: 'review', status: 'running', durationMs: null } },
      { type: 'done', answer: '已生成最终答复。' },
    );
    activeStream.close();
    await tick();

    const details = document.querySelector('#messages details.turn-progress');
    assert.ok(details);
    assert.equal(details.open, false);
    const step1 = details.querySelector('[data-step-id="1.1"]');
    const step2 = details.querySelector('[data-step-id="1.2"]');
    const step3 = details.querySelector('[data-step-id="1.3"]');

    assert.equal(step1.dataset.status, 'completed');
    assert.equal(step1.querySelector('.turn-progress-time').textContent, '320 ms');
    assert.equal(step2.dataset.status, 'failed');
    assert.equal(step2.querySelector('.turn-progress-time').textContent, '40 ms');
    assert.equal(step3.dataset.status, 'interrupted', 'stale running step on done must become interrupted, never completed');
    assert.equal(step3.querySelector('.turn-progress-state').textContent, '已中断');
    assert.equal(step3.querySelector('.turn-progress-time'), null, 'interrupted stale step must have null duration');
    assert.equal(details.dataset.progressState, 'interrupted');
  } finally { window.close(); }
});

test('历史已完成快照中若残留 running 步骤，恢复时同样记为 interrupted 且无耗时，不伪造 completed', async () => {
  const dom = createWorkspaceDom('http://127.0.0.1:9090/#thread=t-stale');
  const { window } = dom, { document } = window;
  const tid = 't-stale';
  const reqId = '66666666-6666-4666-8666-666666666666';

  window.fetch = async url => {
    if (url === '/api/me') return json({ id: 'u1', email: 'u@example.test', role: 'user' });
    if (url === '/api/me/profile') return json({ displayName: '林晓', avatarUrl: null });
    if (url === '/api/auth/config') return json({});
    if (url === '/api/chat/threads?lifecycle=durable') {
      return json({
        threads: [{ id: tid, title: '历史残留校验', updatedAt: '2026-12-18T11:00:00Z', pinned: false, status: 'completed', requestId: reqId }],
      });
    }
    if (url === `/api/chat/history?lifecycle=durable&threadId=${tid}`) {
      return json({
        history: [],
        requests: [{
          id: reqId, threadId: tid, question: '测试历史快照', mode: 'model', status: 'completed',
          createdAt: '2026-12-18T11:00:00Z', updatedAt: '2026-12-18T11:00:02Z',
          answer: '历史已保存回答。', error: null,
          progress: {
            attempt: 1,
            steps: [
              { id: '1.1', kind: 'generation', status: 'completed', durationMs: 250 },
              { id: '1.2', kind: 'review', status: 'running', durationMs: 999 },
            ],
          },
        }],
      });
    }
    return json({}, 404);
  };

  try {
    window.eval('"use strict";\n' + bundle.text);
    await tick();
    const details = document.querySelector('#messages details.turn-progress');
    assert.ok(details);
    assert.equal(details.open, false);
    assert.equal(details.dataset.progressState, 'interrupted');
    assert.equal(details.querySelector('[data-step-id="1.1"]').dataset.status, 'completed');
    const step2 = details.querySelector('[data-step-id="1.2"]');
    assert.equal(step2.dataset.status, 'interrupted');
    assert.equal(step2.querySelector('.turn-progress-time'), null);
  } finally { window.close(); }
});

test('关闭最终交付审核时生成阶段核对与回答正常完成并折叠，不虚构审核步骤', async () => {
  const dom = createWorkspaceDom();
  const { window } = dom, { document } = window;
  let activeStream;
  let lastRequestId;
  const tid = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

  window.fetch = async (url, init) => {
    if (url === '/api/me') return json({ id: 'u1', email: 'u@example.test', role: 'user' });
    if (url === '/api/me/profile') return json({ displayName: '林晓', avatarUrl: null });
    if (url === '/api/auth/config') return json({});
    if (url === '/api/chat/threads?lifecycle=durable') return json({ threads: [] });
    if (url === '/api/chat' && init?.method === 'POST') {
      lastRequestId = JSON.parse(init.body).requestId;
      activeStream = makeStream();
      return activeStream.response;
    }
    return json({}, 404);
  };

  try {
    window.eval('"use strict";\n' + bundle.text);
    await tick();
    setField(window, document.querySelector('#question'), '计算 17 乘 19 并汇总');
    document.querySelector('#composer').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();

    activeStream.push(
      { type: 'start', id: lastRequestId, threadId: tid },
      { type: 'progress', attempt: 1, step: { id: '1.1', kind: 'generation', status: 'completed', durationMs: 260 } },
      {
        type: 'progress', attempt: 1,
        step: { id: '1.2', kind: 'local_tool', status: 'completed', durationMs: 12, displayHint: 'math', displayLabel: '计算数值' },
      },
      { type: 'progress', attempt: 1, step: { id: '1.3', kind: 'generation', status: 'completed', durationMs: 140 } },
      { type: 'done', answer: '结果是 323。' },
    );
    activeStream.close();
    await tick();

    const details = document.querySelector('#messages details.turn-progress');
    assert.ok(details);
    assert.equal(details.hidden, false);
    assert.equal(details.open, false);
    assert.equal(details.dataset.progressState, 'completed');
    assert.equal(details.querySelector('.turn-progress-title').textContent, '已完成处理');
    assert.equal(details.querySelector('.turn-progress-meta').textContent, '共 3 步');
    assert.equal(details.querySelector('[data-kind="review"]'), null);
    assert.deepEqual([...details.querySelectorAll('.turn-progress-step')].map(s => s.dataset.kind), ['generation', 'local_tool', 'generation']);
    assert.match(document.querySelector('.chat-answer').textContent, /结果是 323/);
  } finally { window.close(); }
});
