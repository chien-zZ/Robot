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
  };
}

test('中间工具失败后恢复成功：折叠摘要保持中性，展开保留各步骤安全原因与耗时，正文保持干净', async () => {
  const dom = createWorkspaceDom();
  const { window } = dom, { document } = window;
  let activeStream;
  let lastRequestId;
  const tid = '10101010-1010-4010-8010-101010101010';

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
    setField(window, document.querySelector('#question'), '查杭州天气并计算 268*0.85');
    document.querySelector('#composer').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();

    activeStream.push(
      { type: 'start', id: lastRequestId, threadId: tid },
      { type: 'progress', attempt: 1, step: { id: '1.1', kind: 'generation', status: 'completed', durationMs: 310 } },
      {
        type: 'progress', attempt: 1,
        step: {
          id: '1.2', kind: 'external_tool', status: 'failed', durationMs: 1500,
          displayHint: 'location', displayLabel: '查询地点',
          failureReason: 'timeout', failureLabel: '查询超时',
        },
      },
      {
        type: 'progress', attempt: 1,
        step: {
          id: '1.3', kind: 'external_tool', status: 'failed', durationMs: 420,
          displayHint: 'location', displayLabel: '查询地点',
          failureReason: 'no_data', failureLabel: '未找到可用数据',
        },
      },
    );
    await tick();

    const details = document.querySelector('#messages details.turn-progress');
    assert.ok(details);
    assert.equal(details.open, true);
    assert.equal(details.dataset.progressState, 'running', 'mid-turn tool failure must not flash red summary');

    activeStream.push(
      {
        type: 'progress', attempt: 1,
        step: { id: '1.4', kind: 'external_tool', status: 'completed', durationMs: 680, displayHint: 'weather', displayLabel: '查询天气' },
      },
      {
        type: 'progress', attempt: 1,
        step: { id: '1.5', kind: 'local_tool', status: 'completed', durationMs: 18, displayHint: 'math', displayLabel: '计算数值' },
      },
      { type: 'progress', attempt: 1, step: { id: '1.6', kind: 'review', status: 'completed', durationMs: 190 } },
      { type: 'done', answer: '杭州今日多云 22°C；268 × 0.85 = 227.80 元。' },
    );
    activeStream.close();
    await tick();

    const turn = document.querySelectorAll(`article[data-request-id="${lastRequestId}"]`)[1];
    assert.equal(details.open, false);
    assert.equal(details.dataset.progressState, 'completed');
    assert.equal(details.querySelector('.turn-progress-title').textContent, '已完成处理');
    assert.equal(details.querySelector('.turn-progress-meta').textContent, '共 6 步');
    assert.equal(turn.querySelector('.chat-answer').textContent.trim(), '杭州今日多云 22°C；268 × 0.85 = 227.80 元。');
    assert.equal(turn.querySelector('small').textContent, '');

    const step2 = details.querySelector('[data-step-id="1.2"]');
    const step3 = details.querySelector('[data-step-id="1.3"]');
    const step4 = details.querySelector('[data-step-id="1.4"]');
    assert.equal(step2.dataset.status, 'failed');
    assert.equal(step2.dataset.failureReason, 'timeout');
    assert.equal(step2.querySelector('.turn-progress-reason').textContent, '查询超时');
    assert.equal(step2.querySelector('.turn-progress-time').textContent, '1.50 s');
    assert.equal(step3.dataset.failureReason, 'no_data');
    assert.equal(step3.querySelector('.turn-progress-reason').textContent, '未找到可用数据');
    assert.equal(step3.querySelector('.turn-progress-time').textContent, '420 ms');
    assert.equal(step4.querySelector('.turn-progress-reason'), null);
  } finally { window.close(); }
});

test('持久历史与续订恢复保留安全失败原因且不重复步骤，部分结果保持原文与中性摘要，失败回合保留失败摘要与重试', async () => {
  const dom = createWorkspaceDom('http://127.0.0.1:9090/#thread=t-outcomes');
  const { window } = dom, { document } = window;
  const tid = 't-outcomes';
  const partialId = '20202020-2020-4020-8020-202020202020';
  const failedId = '30303030-3030-4030-8030-303030303030';
  const runningId = '40404040-4040-4040-8040-404040404040';
  let resumeStream;

  const runningSteps = [
    { id: '1.1', kind: 'generation', status: 'completed', durationMs: 200 },
    {
      id: '1.2', kind: 'external_tool', status: 'failed', durationMs: 1200,
      displayHint: 'location', displayLabel: '查询地点',
      failureReason: 'timeout', failureLabel: '查询超时',
    },
    { id: '1.3', kind: 'external_tool', status: 'running', durationMs: null, displayHint: 'weather', displayLabel: '查询天气' },
  ];

  window.fetch = async (url, init) => {
    if (url === '/api/me') return json({ id: 'u1', email: 'u@example.test', role: 'user' });
    if (url === '/api/me/profile') return json({ displayName: '林晓', avatarUrl: null });
    if (url === '/api/auth/config') return json({});
    if (url === '/api/chat/threads?lifecycle=durable') {
      return json({
        threads: [{
          id: tid, title: '工具结果验证', updatedAt: '2026-12-18T11:20:00Z',
          pinned: false, status: 'running', requestId: runningId,
        }],
      });
    }
    if (url === `/api/chat/history?lifecycle=durable&threadId=${tid}`) {
      return json({
        history: [],
        requests: [
          {
            id: partialId, threadId: tid, question: '算一下 120*3 并查成都天气', mode: 'model', status: 'completed',
            createdAt: '2026-12-18T11:00:00Z', updatedAt: '2026-12-18T11:00:04Z',
            answer: '120 × 3 = 360。成都实时天气暂时无法核实。', error: null,
            progress: {
              attempt: 1,
              steps: [
                { id: '1.1', kind: 'local_tool', status: 'completed', durationMs: 12, displayHint: 'math', displayLabel: '计算数值' },
                {
                  id: '1.2', kind: 'external_tool', status: 'failed', durationMs: 950,
                  displayHint: 'weather', displayLabel: '查询天气',
                  failureReason: 'unavailable', failureLabel: '暂时无法查询',
                },
                { id: '1.3', kind: 'review', status: 'completed', durationMs: 140 },
              ],
            },
          },
          {
            id: failedId, threadId: tid, question: '查一下无法访问的外部接口', mode: 'model', status: 'failed',
            createdAt: '2026-12-18T11:05:00Z', updatedAt: '2026-12-18T11:05:03Z',
            answer: null, error: '当前无法完成查询，请稍后重试。', retryable: true,
            progress: {
              attempt: 1,
              steps: [
                {
                  id: '1.1', kind: 'local_tool', status: 'failed', durationMs: 15,
                  displayHint: 'math', displayLabel: '计算数值',
                  failureReason: 'invalid_arguments', failureLabel: '参数无效',
                },
                {
                  id: '1.2', kind: 'search', status: 'failed', durationMs: 880,
                  displayHint: 'web_search', displayLabel: '搜索网页',
                  failureReason: 'unavailable', failureLabel: '暂时无法查询',
                },
              ],
            },
          },
          {
            id: runningId, threadId: tid, question: '续订中恢复天气', mode: 'model', status: 'running',
            createdAt: '2026-12-18T11:10:00Z', updatedAt: '2026-12-18T11:10:01Z',
            answer: null, error: null,
            progress: { attempt: 1, steps: runningSteps },
          },
        ],
      });
    }
    if (url === `/api/chat/requests/${runningId}/resume`) {
      resumeStream = makeStream();
      return resumeStream.response;
    }
    if (url === `/api/chat/requests/${failedId}/retry` && init?.method === 'POST') {
      return json({ message: '服务暂不可用，请稍后重试。' }, 503);
    }
    return json({}, 404);
  };

  try {
    window.eval('"use strict";\n' + bundle.text);
    await tick();

    // 1. Partial completed turn in durable history
    const partialTurn = document.querySelectorAll(`article[data-request-id="${partialId}"]`)[1];
    const partialDetails = partialTurn.querySelector('details.turn-progress');
    assert.equal(partialDetails.open, false);
    assert.equal(partialDetails.dataset.progressState, 'completed');
    assert.equal(partialDetails.querySelector('.turn-progress-title').textContent, '已完成处理');
    assert.equal(partialTurn.querySelector('.chat-answer').textContent.trim(), '120 × 3 = 360。成都实时天气暂时无法核实。');
    assert.equal(partialTurn.querySelector('small').textContent, '');
    assert.equal(partialDetails.querySelector('[data-step-id="1.2"] .turn-progress-reason').textContent, '暂时无法查询');

    // 2. Failed turn preserves failed summary, safe reasons, and restores them if retry fails
    const failedTurn = document.querySelectorAll(`article[data-request-id="${failedId}"]`)[1];
    const failedDetails = failedTurn.querySelector('details.turn-progress');
    assert.equal(failedDetails.open, false);
    assert.equal(failedDetails.dataset.progressState, 'failed');
    assert.equal(failedDetails.querySelector('.turn-progress-title').textContent, '执行过程（含失败步骤）');
    assert.equal(failedDetails.querySelector('[data-step-id="1.1"] .turn-progress-reason').textContent, '参数无效');
    assert.equal(failedDetails.querySelector('[data-step-id="1.2"] .turn-progress-reason').textContent, '暂时无法查询');

    // 3. Running turn resumes, replays failed step without duplicating steps or notes, then completes cleanly
    const runningTurn = document.querySelectorAll(`article[data-request-id="${runningId}"]`)[1];
    const runningDetails = runningTurn.querySelector('details.turn-progress');
    resumeStream.push(
      { type: 'start', id: runningId, threadId: tid },
      ...runningSteps.map(step => ({ type: 'progress', attempt: 1, step })),
      {
        type: 'progress',
        attempt: 1,
        step: {
          id: '1.3', kind: 'external_tool', status: 'completed', durationMs: 530,
          displayHint: 'weather', displayLabel: '查询天气',
        },
      },
      { type: 'done', answer: '杭州晴，24°C。' },
    );
    resumeStream.close();
    await tick();

    assert.equal(runningDetails.open, false);
    assert.equal(runningDetails.dataset.progressState, 'completed');
    assert.equal(runningDetails.querySelectorAll('.turn-progress-step').length, 3);
    assert.equal(runningDetails.querySelector('[data-step-id="1.2"] .turn-progress-reason').textContent, '查询超时');
    assert.equal(runningTurn.querySelector('.chat-answer').textContent.trim(), '杭州晴，24°C。');
    assert.equal(runningTurn.querySelector('small').textContent, '');

    // Retry failed turn with 503 -> restores failed summary + safe reasons intact
    failedTurn.querySelector('.turn-retry-btn[data-action="retry-request"]').click();
    await tick();
    assert.equal(failedDetails.dataset.progressState, 'failed');
    assert.equal(failedDetails.querySelector('[data-step-id="1.1"] .turn-progress-reason').textContent, '参数无效');
    assert.equal(failedDetails.querySelector('[data-step-id="1.2"] .turn-progress-reason').textContent, '暂时无法查询');
  } finally { window.close(); }
});

test('服务端安全中文标签为权威来源（含未来新标签），旧步骤与恶意/未配对标签安全降级，兼容旧版文字 step 帧', async () => {
  const dom = createWorkspaceDom('http://127.0.0.1:9090/#thread=t-safe');
  const { window } = dom, { document } = window;
  const tid = 't-safe';
  const reqId = '50505050-5050-4050-8050-505050505050';
  let legacyStream;
  let legacyReqId;

  window.fetch = async (url, init) => {
    if (url === '/api/me') return json({ id: 'u1', email: 'u@example.test', role: 'user' });
    if (url === '/api/me/profile') return json({ displayName: '林晓', avatarUrl: null });
    if (url === '/api/auth/config') return json({});
    if (url === '/api/chat/threads?lifecycle=durable') {
      return json({
        threads: [{
          id: tid, title: '兼容与安全', updatedAt: '2026-12-18T11:30:00Z',
          pinned: false, status: 'completed', requestId: reqId,
        }],
      });
    }
    if (url === `/api/chat/history?lifecycle=durable&threadId=${tid}`) {
      return json({
        history: [],
        requests: [{
          id: reqId, threadId: tid, question: '检查旧步骤、未来新标签与异常标签', mode: 'model', status: 'completed',
          createdAt: '2026-12-18T11:30:00Z', updatedAt: '2026-12-18T11:30:03Z',
          answer: '安全回答正文。', error: null,
          progress: {
            attempt: 1,
            steps: [
              // Old failed step without failureReason/failureLabel/displayHint
              { id: '1.1', kind: 'local_tool', status: 'failed', durationMs: 35 },
              // Valid codes paired with malicious/raw diagnostic labels -> safe generic fallback
              {
                id: '1.2', kind: 'external_tool', status: 'failed', durationMs: 600,
                displayHint: 'location', displayLabel: '<script>evil()</script>',
                failureReason: 'timeout', failureLabel: 'Error: ETIMEDOUT 10.0.0.1',
                rawDiagnostics: 'stack-secret',
              },
              // Unknown/raw labels & unpaired fields -> safe generic fallback
              {
                id: '1.3', kind: 'external_tool', status: 'failed', durationMs: 410,
                displayHint: 'secret_internal_tool', displayLabel: 'drop_table(token=abc)',
                failureReason: 'db_crash', failureLabel: 'PG::ConnectionBad raw stack',
              },
              // Completed step with bogus failureReason must ignore it
              {
                id: '1.4', kind: 'external_tool', status: 'completed', durationMs: 220,
                displayHint: 'weather', displayLabel: '查询天气',
                failureReason: 'timeout', failureLabel: '查询超时',
              },
              // Non-tool step with failureReason must ignore it
              {
                id: '1.5', kind: 'review', status: 'failed', durationMs: 90,
                failureReason: 'unavailable', failureLabel: '暂时无法查询',
              },
              // Future backend-authored safe Chinese labels with properly formed paired hint/reason
              {
                id: '1.6', kind: 'external_tool', status: 'failed', durationMs: 310,
                displayHint: 'flight_status', displayLabel: '查询航班动态',
                failureReason: 'rate_limited', failureLabel: '请求过于频繁',
              },
              // Unpaired safe-looking labels without hint/reason must fall back safely
              {
                id: '1.7', kind: 'external_tool', status: 'failed', durationMs: 180,
                displayLabel: '未配对标签',
                failureLabel: '查询超时',
              },
            ],
          },
        }],
      });
    }
    if (url === '/api/chat' && init?.method === 'POST') {
      legacyReqId = JSON.parse(init.body).requestId;
      legacyStream = makeStream();
      return legacyStream.response;
    }
    return json({}, 404);
  };

  try {
    window.eval('"use strict";\n' + bundle.text);
    await tick();

    const turn = document.querySelectorAll(`article[data-request-id="${reqId}"]`)[1];
    const details = turn.querySelector('details.turn-progress');
    assert.equal(details.dataset.progressState, 'completed');
    assert.doesNotMatch(details.textContent, /evil|ETIMEDOUT|10\.0\.0\.1|drop_table|PG::ConnectionBad|token=abc|stack-secret/);

    const s1 = details.querySelector('[data-step-id="1.1"]');
    assert.equal(s1.querySelector('.turn-progress-label').textContent, '使用本地工具');
    assert.equal(s1.querySelector('.turn-progress-reason'), null);

    const s2 = details.querySelector('[data-step-id="1.2"]');
    assert.equal(s2.querySelector('.turn-progress-label').textContent, '查询外部工具');
    assert.equal(s2.querySelector('.turn-progress-reason'), null);

    const s3 = details.querySelector('[data-step-id="1.3"]');
    assert.equal(s3.querySelector('.turn-progress-label').textContent, '查询外部工具');
    assert.equal(s3.querySelector('.turn-progress-reason'), null);

    const s4 = details.querySelector('[data-step-id="1.4"]');
    assert.equal(s4.querySelector('.turn-progress-label').textContent, '查询天气');
    assert.equal(s4.querySelector('.turn-progress-reason'), null);

    const s5 = details.querySelector('[data-step-id="1.5"]');
    assert.equal(s5.querySelector('.turn-progress-label').textContent, '审核回复');
    assert.equal(s5.querySelector('.turn-progress-reason'), null);

    const s6 = details.querySelector('[data-step-id="1.6"]');
    assert.equal(s6.querySelector('.turn-progress-label').textContent, '查询航班动态');
    assert.equal(s6.dataset.failureReason, 'rate_limited');
    assert.equal(s6.querySelector('.turn-progress-reason').textContent, '请求过于频繁');

    const s7 = details.querySelector('[data-step-id="1.7"]');
    assert.equal(s7.querySelector('.turn-progress-label').textContent, '查询外部工具');
    assert.equal(s7.querySelector('.turn-progress-reason'), null);

    // Legacy text step frame still works
    setField(window, document.querySelector('#question'), '旧协议步骤测试');
    document.querySelector('#composer').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    legacyStream.push(
      { type: 'start', id: legacyReqId, threadId: tid },
      { type: 'step', text: '正在检索知识库…' },
      { type: 'done', answer: '旧帧兼容回答。' },
    );
    legacyStream.close();
    await tick();

    const legacyTurn = document.querySelectorAll(`article[data-request-id="${legacyReqId}"]`)[1];
    assert.match(legacyTurn.querySelector('details summary').textContent, /查看过程 · 1 步/);
    assert.equal(legacyTurn.querySelector('.chat-answer').textContent.trim(), '旧帧兼容回答。');
  } finally { window.close(); }
});
