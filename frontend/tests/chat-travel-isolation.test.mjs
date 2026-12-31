import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import { fetchAuthConfig } from '../src/auth.js';
import { parseDurableSnapshot, validDurableRequest } from '../src/chat-api.js';
import { createStreamController } from '../src/chat-stream-controller.js';
import { createTravelController } from '../src/chat-travel.js';
import { attachTravelDemoLoader } from './chat-travel-test-loader.mjs';

const { outputFiles: [bundle] } = buildSync({
  entryPoints: [fileURLToPath(new URL('../src/chat.js', import.meta.url))],
  bundle: true,
  format: 'esm',
  write: false,
});
const chatHtml = readFileSync(new URL('../chat.html', import.meta.url), 'utf8');
const DRAFT = `TRD-${'c'.repeat(32)}`;
const TRAVEL_URL_RE = /\/api\/travel\/|\/travel(?:\/|$)/;
const tick = () => new Promise(resolve => setTimeout(resolve, 30));
const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status,
  headers: { 'Content-Type': 'application/json' },
});
const ndjson = frames => new Response(new ReadableStream({
  start(ctrl) {
    ctrl.enqueue(new TextEncoder().encode(frames.map(frame => `${JSON.stringify(frame)}\n`).join('')));
    ctrl.close();
  },
}), { headers: { 'Content-Type': 'application/x-ndjson' } });

const mkReq = (id, overrides = {}) => ({
  id,
  threadId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  question: id,
  mode: null,
  status: 'failed',
  createdAt: '2026-12-16T09:00:00Z',
  updatedAt: '2026-12-16T09:00:01Z',
  answer: null,
  error: null,
  ...overrides,
});

function createChatDom(url = `http://127.0.0.1:9090/?approval=${DRAFT}`) {
  const dom = new JSDOM(chatHtml, { url, runScripts: 'outside-only' });
  const { window } = dom;
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.setInterval = () => 0;
  return dom;
}

function buildDisabledHistory(tid) {
  return [
    mkReq('r-old-done', { threadId: tid, status: 'completed', answer: '历史差旅回答保持可读。', retryable: false }),
    mkReq('r-disabled', {
      threadId: tid, status: 'interrupted',
      answer: '已保存回执：原差旅审批结果待核对，请保留编号。',
      error: '差旅演示关闭，原请求已中断。', retryable: false,
    }),
    mkReq('r-receipt-no-err', {
      threadId: tid, status: 'interrupted',
      answer: '已保存回执：仅状态中断无附加报错。',
      error: null, retryable: false,
    }),
    mkReq('r-no-err', { threadId: tid, status: 'failed', error: null, retryable: false }),
    mkReq('r-stale', { threadId: tid, mode: 'travel_draft', status: 'failed', error: '差旅草稿处理已中断。' }),
    mkReq('r-linked', { threadId: tid, travelRequestId: 'r-stale', status: 'failed', error: '关联任务已停止。' }),
    mkReq('r-normal-fail', { threadId: tid, status: 'failed', error: '模型暂时无法回答，请重试。' }),
  ];
}

function createDisabledFetch({ tid, citationUrl, configResponse, seenUrls }) {
  return async (url, init) => {
    seenUrls.push(url);
    if (url === '/api/me') return json({ id: 'u1', email: 'lin@example.test', role: 'user' });
    if (url === '/api/me/profile') return json({ displayName: '林晓', avatarUrl: null });
    if (url === '/api/auth/config') return configResponse();
    if (url === '/api/chat/threads?lifecycle=durable') {
      return json({
        threads: [{ id: tid, title: '制度咨询', updatedAt: '2026-12-17T09:00:00Z', pinned: false, status: 'completed', requestId: 'r-ok' }],
      });
    }
    if (url === `/api/chat/history?lifecycle=durable&threadId=${tid}`) {
      return json({ history: [], requests: buildDisabledHistory(tid) });
    }
    if (url === '/api/chat' && init?.method === 'POST') {
      const body = JSON.parse(init.body);
      return ndjson([
        { type: 'start', id: body.requestId, threadId: tid },
        { type: 'done', answer: `年假按工龄核算。[1]\n\n资料来源\n[1] [员工手册.md](${citationUrl})` },
      ]);
    }
    return json({ message: 'not found' }, 404);
  };
}

test('fetchAuthConfig enables travelDemo only on exact boolean true, and dev.mjs fallback defaults off', async () => {
  const origFetch = globalThis.fetch;
  const origLocation = globalThis.location;
  globalThis.location = new URL('http://127.0.0.1:9090/');
  try {
    const cases = [
      [() => json({ chatUrl: 'http://127.0.0.1:9090/', adminUrl: 'http://127.0.0.1:8080/admin', travelDemo: true }), true],
      [() => json({ travelDemo: false }), false],
      [() => json({}), false],
      [() => json({ travelDemo: 'true' }), false],
      [() => json({ travelDemo: 1 }), false],
      [() => json({ message: 'unavailable' }, 503), false],
      [() => json({}, 404), false],
      [() => Promise.reject(new TypeError('network down')), false],
    ];
    for (const [respond, expected] of cases) {
      globalThis.fetch = async () => respond();
      const cfg = await fetchAuthConfig();
      assert.equal(cfg.travelDemo, expected);
    }
  } finally {
    globalThis.fetch = origFetch;
    globalThis.location = origLocation;
  }
  const devSource = readFileSync(new URL('../dev.mjs', import.meta.url), 'utf8');
  const fallbackMatch = devSource.match(/path === '\/api\/auth\/config'[\s\S]*?JSON\.stringify\((\{[\s\S]*?\})\)/);
  assert.ok(fallbackMatch, 'dev.mjs should provide /api/auth/config fallback JSON');
  assert.match(fallbackMatch[1], /travelDemo:\s*false/);
});

test('disabled chat suppresses travel UI, deep links, discovery HTTP, and non-retryable history while keeping chat and citations', async () => {
  const tid = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const citationUrl = `http://127.0.0.1:9090/?citation=${'a'.repeat(32)}:1&start=0&end=12`;
  const configs = [
    () => json({ travelDemo: false }),
    () => json({}),
    () => json({ travelDemo: 'true' }),
    () => json({ message: 'config failed' }, 503),
  ];
  for (const configResponse of configs) {
    const seenUrls = [];
    const dom = createChatDom();
    const { window } = dom;
    const { document } = window;
    window.fetch = createDisabledFetch({ tid, citationUrl, configResponse, seenUrls });
    try {
      window.eval(`"use strict";\n${bundle.text}`);
      await tick();
      await tick();
      assert.equal(document.querySelector('.travel-approvals-trigger'), null);
      assert.equal(document.querySelector('.travel-task-card'), null);
      assert.equal(document.querySelector('.turn-travel-slot'), null);
      assert.match(document.querySelector('#messages').textContent, /历史差旅回答保持可读/);
      const disabledArt = document.querySelectorAll('article[data-request-id="r-disabled"]')[1];
      assert.match(disabledArt.querySelector('.chat-answer').textContent, /已保存回执：原差旅审批结果待核对/);
      assert.equal(disabledArt.querySelector('button[aria-label="复制回答"]').hidden, false);
      assert.equal(disabledArt.querySelector('[role="status"]').textContent, '差旅演示关闭，原请求已中断。');
      const receiptNoErrArt = document.querySelectorAll('article[data-request-id="r-receipt-no-err"]')[1];
      assert.match(receiptNoErrArt.querySelector('.chat-answer').textContent, /仅状态中断无附加报错/);
      assert.equal(receiptNoErrArt.querySelector('[role="status"]').textContent, '服务已重启，回答已中断。');
      assert.equal(document.querySelector('article[data-request-id="r-no-err"] .turn-note-error').textContent, '该请求未能完成。');
      const retryButtons = [...document.querySelectorAll('.turn-retry-btn[data-action="retry-request"]')];
      assert.equal(retryButtons.length, 1);
      assert.equal(retryButtons[0].closest('article').dataset.requestId, 'r-normal-fail');

      const question = document.querySelector('#question');
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(question, '年假怎么算？');
      question.dispatchEvent(new window.Event('input', { bubbles: true }));
      document.querySelector('#composer').dispatchEvent(new window.Event('submit', { cancelable: true }));
      await tick();
      await tick();
      assert.equal(document.querySelector('.chat-answer a').href, citationUrl);
      assert.deepEqual(seenUrls.filter(url => TRAVEL_URL_RE.test(url)), []);
    } finally {
      window.close();
    }
  }
});

test('disabled welcome uses general agent copy and prompts, while enabled demo preserves travel prompts', async () => {
  for (const [travelDemo, expectReimburse] of [[false, false], [true, true]]) {
    const dom = createChatDom('http://127.0.0.1:9090/');
    const { window } = dom;
    const { document } = window;
    let loaderCalls = 0;
    attachTravelDemoLoader(window, () => { loaderCalls += 1; });
    window.fetch = async url => {
      if (url === '/api/me') return json({ id: 'u1', email: 'lin@example.test', role: 'user' });
      if (url === '/api/me/profile') return json({ displayName: '林晓', avatarUrl: null });
      if (url === '/api/auth/config') return json({ travelDemo });
      if (url === '/api/chat/threads?lifecycle=durable') return json({ threads: [] });
      return json({}, 404);
    };
    try {
      window.eval(`"use strict";\n${bundle.text}`);
      await tick();
      await tick();
      const welcomeText = document.querySelector('#empty').textContent;
      if (expectReimburse) {
        assert.equal(loaderCalls, 1);
        assert.match(welcomeText, /报销标准/);
        assert.match(welcomeText, /出差住宿报销标准是什么？/);
      } else {
        assert.equal(loaderCalls, 0);
        assert.doesNotMatch(welcomeText, /报销|差旅|出差|电子客票/);
        assert.match(welcomeText, /查阅已上传资料/);
        assert.equal(document.querySelectorAll('.suggestion-chip').length, 3);
      }
    } finally {
      window.close();
    }
  }
});

function createReceiptRecoveryFetch({ tid, resumeId, seenUrls, state }) {
  const mkThread = (status, requestId, updatedAt) => ({
    id: tid, title: '中断回执恢复', updatedAt, pinned: false, status, requestId,
  });
  return async (url, init) => {
    seenUrls.push(url);
    if (url === '/api/me') return json({ id: 'u1', email: 'lin@example.test', role: 'user' });
    if (url === '/api/me/profile') return json({ displayName: '林晓', avatarUrl: null });
    if (url === '/api/auth/config') return json({ travelDemo: false });
    if (url === '/api/chat/threads?lifecycle=durable') {
      return json({ threads: [mkThread('running', resumeId, '2026-12-17T09:00:00Z')] });
    }
    if (url === `/api/chat/history?lifecycle=durable&threadId=${tid}`) {
      return json({ history: [], requests: [mkReq(resumeId, { threadId: tid, question: '恢复中的中断请求', status: 'running' })] });
    }
    if (url === `/api/chat/requests/${resumeId}/resume`) {
      return json({
        request: mkReq(resumeId, {
          threadId: tid, question: '恢复中的中断请求', status: 'interrupted',
          answer: '服务端回执：写入状态待核对，切勿重复提交。',
          error: '差旅演示关闭，原请求已中断。', retryable: false,
        }),
        thread: mkThread('interrupted', resumeId, '2026-12-17T09:01:00Z'),
        retryable: false,
      });
    }
    if (url === '/api/chat' && init?.method === 'POST') {
      state.lastPostId = JSON.parse(init.body).requestId;
      state.postCount += 1;
      return ndjson([
        { type: 'start', id: state.lastPostId, threadId: tid },
        { type: 'delta', text: '未审核流式草稿_绝不可保留' },
      ]);
    }
    if (url === `/api/chat/requests/${state.lastPostId}`) {
      const answer = state.postCount === 1 ? '服务端已存回执：编号 REC-001。' : null;
      return json({
        request: mkReq(state.lastPostId, {
          threadId: tid, status: 'interrupted', answer,
          error: state.postCount === 1 ? null : '服务已中断且无已存回答。', retryable: false,
        }),
        thread: mkThread('interrupted', state.lastPostId, '2026-12-17T09:02:00Z'),
        retryable: false,
      });
    }
    return json({}, 404);
  };
}

test('interrupted resume and disconnect recovery preserve server-saved receipts and discard unreviewed streaming drafts', async () => {
  const tid = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const resumeId = '55555555-5555-4555-8555-555555555555';
  const seenUrls = [];
  const state = { postCount: 0, lastPostId: null };
  const dom = createChatDom('http://127.0.0.1:9090/');
  const { window } = dom;
  const { document } = window;
  window.fetch = createReceiptRecoveryFetch({ tid, resumeId, seenUrls, state });

  try {
    window.eval(`"use strict";\n${bundle.text}`);
    await tick();
    await tick();
    const resumeArt = document.querySelectorAll(`article[data-request-id="${resumeId}"]`)[1];
    assert.match(resumeArt.querySelector('.chat-answer').textContent, /服务端回执：写入状态待核对/);
    assert.equal(resumeArt.querySelector('button[aria-label="复制回答"]').hidden, false);
    assert.equal(resumeArt.querySelector('[role="status"]').textContent, '差旅演示关闭，原请求已中断。');
    assert.equal(document.querySelectorAll('.turn-retry-btn').length, 0);

    const submitText = async text => {
      const q = document.querySelector('#question');
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(q, text);
      q.dispatchEvent(new window.Event('input', { bubbles: true }));
      document.querySelector('#composer').dispatchEvent(new window.Event('submit', { cancelable: true }));
      await tick();
      await tick();
    };

    await submitText('断线后返回服务端回执');
    const rec1Art = document.querySelectorAll(`article[data-request-id="${state.lastPostId}"]`)[1];
    assert.match(rec1Art.querySelector('.chat-answer').textContent, /服务端已存回执：编号 REC-001/);
    assert.doesNotMatch(rec1Art.textContent, /未审核流式草稿_绝不可保留/);
    assert.equal(rec1Art.querySelector('[role="status"]').textContent, '服务已重启，回答已中断。');

    await submitText('断线后无已存回答');
    const rec2Art = document.querySelectorAll(`article[data-request-id="${state.lastPostId}"]`)[1];
    assert.equal(rec2Art.querySelector('.chat-answer').textContent.trim(), '');
    assert.doesNotMatch(rec2Art.textContent, /未审核流式草稿_绝不可保留/);
    assert.equal(rec2Art.querySelector('button[aria-label="复制回答"]').hidden, true);
    assert.equal(document.querySelectorAll('.turn-retry-btn').length, 0);
    assert.deepEqual(seenUrls.filter(url => TRAVEL_URL_RE.test(url)), []);
  } finally {
    window.close();
  }
});

function createStaleRetryFetch(baseReq, seenUrls, state) {
  return async (url, init) => {
    seenUrls.push(url);
    if (url === '/api/chat' && init?.method === 'POST') {
      state.lastId = JSON.parse(init.body).requestId;
      state.submitCount += 1;
      return state.submitCount === 1
        ? ndjson([{ type: 'start', id: state.lastId, threadId: 't-1' }])
        : ndjson([{ type: 'start', id: state.lastId, threadId: 't-1' }, { type: 'error', status: 'failed', message: '首次失败' }]);
    }
    if (url === `/api/chat/requests/${state.lastId}`) {
      return json({
        request: { ...baseReq, id: state.lastId },
        thread: { id: 't-1', title: '测试', updatedAt: baseReq.updatedAt, pinned: false, status: 'interrupted', requestId: state.lastId },
        retryable: false,
      });
    }
    if (url === `/api/chat/requests/${state.lastId}/retry`) return json({ message: '差旅演示关闭，无法重试此请求。' }, 409);
    return json({}, 404);
  };
}

test('disabled recovery, snapshot parsing, stale 409 retry, and travel controller enforce retryable false with zero travel calls', async () => {
  const baseReq = mkReq('r-rec', { threadId: 't-1', status: 'interrupted', error: '差旅演示关闭，原请求已中断。', retryable: false });
  assert.equal(validDurableRequest(baseReq), true);
  assert.equal(validDurableRequest({ ...baseReq, retryable: 'no' }), false);
  assert.equal(parseDurableSnapshot({ request: baseReq }).retryable, false);
  assert.equal(parseDurableSnapshot({ request: baseReq, retryable: true }).retryable, false);

  const dom = new JSDOM('<div id="m"></div>');
  const [origDoc, origFetch] = [globalThis.document, globalThis.fetch];
  globalThis.document = dom.window.document;
  const messages = document.querySelector('#m');
  const ui = { input: '', busy: false, historyState: 'idle', activeThreadId: 't-1', threads: [], travelTasks: [], travelDemo: false, error: '' };
  const actionsByKey = new Map();
  const seenUrls = [];
  const state = { submitCount: 0, lastId: null };
  globalThis.fetch = createStaleRetryFetch(baseReq, seenUrls, state);

  try {
    const noop = () => {};
    const base = {
      getEpoch: () => 1, getThreadEpoch: () => 1, getAccount: () => ({ id: 'u1' }),
      getUiState: () => ui, onPatch: patch => Object.assign(ui, patch), onLeave: noop,
    };
    const travel = createTravelController({ ...base, onRefreshThreads: noop });
    const stream = createStreamController({
      ...base, messages, onWriteHash: noop, onRefreshThreads: noop, onReloadHistory: noop,
      onEnsurePoll: noop, onFocusQuestion: noop,
      onTurnActionChange: (turn, action) => (action ? actionsByKey.set(turn.key, action) : actionsByKey.delete(turn.key)),
      removeTurnAction: turn => actionsByKey.delete(turn.key),
      onTravelSettled: (turn, opts) => (opts?.confirmed ? travel.syncTurn(turn) : travel.discoverTurn(turn)),
      onTravelLinked: id => travel.refreshTask(id),
    });

    await stream.submit('断线恢复测试');
    await tick();
    assert.equal(actionsByKey.size, 0);
    assert.match(messages.textContent, /差旅演示关闭，原请求已中断/);

    await stream.submit('普通失败后服务端关闭重试');
    await tick();
    assert.equal(actionsByKey.size, 1);
    await [...actionsByKey.values()][0].onClick();
    await tick();
    assert.equal(actionsByKey.size, 0);

    for (const call of [
      () => travel.discoverTurn({ id: state.lastId }),
      () => travel.syncTurn({ id: state.lastId }),
      () => travel.refreshTask(state.lastId),
      () => travel.loadStatus(state.lastId),
      () => travel.loadDraft(state.lastId),
    ]) {
      assert.equal(await call(), null);
    }
    assert.deepEqual(seenUrls.filter(url => TRAVEL_URL_RE.test(url)), []);
  } finally {
    globalThis.document = origDoc;
    globalThis.fetch = origFetch;
    dom.window.close();
  }
});

async function runLoginTransition({ initialCfg, loginCfg, role = 'user', openAdminMenu = false }) {
  const dom = createChatDom('http://127.0.0.1:9090/');
  const { window } = dom;
  const { document } = window;
  const navigated = [];
  const seenUrls = [];
  let cfgReads = 0;
  let loaderCalls = 0;
  attachTravelDemoLoader(window, () => { loaderCalls += 1; });
  window.__echoNavigate = href => navigated.push(href);
  window.fetch = async url => {
    seenUrls.push(url);
    if (url === '/api/me') return json({ message: '请登录账号' }, 401);
    if (url === '/api/auth/config') return (++cfgReads === 1 ? initialCfg() : loginCfg());
    if (url === '/api/login') return json({ id: 'u1', email: `${role}@example.test`, role });
    if (url === '/api/me/profile') return json({ displayName: '林晓', avatarUrl: null });
    if (url === '/api/chat/threads?lifecycle=durable') return json({ threads: [] });
    return json({}, 404);
  };
  try {
    window.eval(`"use strict";\n${bundle.text}`);
    await tick();
    document.querySelector('#auth-email').value = `${role}@example.test`;
    document.querySelector('#auth-password').value = 'Pass1!word';
    document.querySelector('#credentials').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    await tick();
    const initialNavigated = [...navigated];
    if (openAdminMenu) {
      document.querySelector('.chat-account-trigger')?.click();
      await tick();
      const adminItem = [...document.querySelectorAll('.account-dropdown-item')].find(el => el.textContent.includes('管理后台'));
      adminItem?.click();
      await tick();
    }
    return {
      cfgReads,
      loaderCalls,
      hasApprovals: Boolean(document.querySelector('.travel-approvals-trigger')),
      navigated: initialNavigated,
      menuNavigated: navigated.slice(initialNavigated.length),
      travelCalls: seenUrls.filter(url => TRAVEL_URL_RE.test(url)),
    };
  } finally {
    window.close();
  }
}

test('login refreshes travelDemo on state transitions, fails closed with safe nav, and avoids duplicate fresh reads', async () => {
  const nav = { chatUrl: 'http://127.0.0.1:9090/', adminUrl: 'http://127.0.0.1:8080/admin' };
  const turnedOff = await runLoginTransition({
    initialCfg: () => json({ ...nav, travelDemo: true }),
    loginCfg: () => json({ ...nav, travelDemo: false }),
  });
  assert.deepEqual([turnedOff.cfgReads, turnedOff.loaderCalls, turnedOff.hasApprovals, turnedOff.travelCalls], [2, 0, false, []]);

  const turnedOn = await runLoginTransition({
    initialCfg: () => json({ ...nav, travelDemo: false }),
    loginCfg: () => json({ ...nav, travelDemo: true }),
  });
  assert.deepEqual([turnedOn.cfgReads, turnedOn.loaderCalls, turnedOn.hasApprovals], [2, 1, true]);

  const failedUser = await runLoginTransition({
    initialCfg: () => json({ ...nav, travelDemo: true }),
    loginCfg: () => json({ message: 'unavailable' }, 503),
  });
  assert.deepEqual([failedUser.cfgReads, failedUser.loaderCalls, failedUser.hasApprovals, failedUser.travelCalls], [2, 0, false, []]);

  const failedAdmin = await runLoginTransition({
    initialCfg: () => json({ ...nav, travelDemo: true }),
    loginCfg: () => json({ message: 'unavailable' }, 503),
    role: 'admin',
    openAdminMenu: true,
  });
  assert.deepEqual(
    [failedAdmin.cfgReads, failedAdmin.loaderCalls, failedAdmin.hasApprovals, failedAdmin.travelCalls, failedAdmin.navigated, failedAdmin.menuNavigated],
    [2, 0, false, [], [], [nav.adminUrl]],
  );

  let freshCfgReads = 0;
  const dom = createChatDom('http://127.0.0.1:9090/');
  dom.window.fetch = async url => {
    if (url === '/api/me') return json({ id: 'u1', email: 'lin@example.test', role: 'user' });
    if (url === '/api/auth/config') {
      freshCfgReads += 1;
      return json({ ...nav, travelDemo: false });
    }
    if (url === '/api/me/profile') return json({ displayName: '林晓', avatarUrl: null });
    if (url === '/api/chat/threads?lifecycle=durable') return json({ threads: [] });
    return json({}, 404);
  };
  try {
    dom.window.eval(`"use strict";\n${bundle.text}`);
    await tick();
    await tick();
    assert.equal(freshCfgReads, 1);
  } finally {
    dom.window.close();
  }
});
