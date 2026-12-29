import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import {
  fetchTravelStatus, openTravelResumeStream, TRAVEL_MODE,
} from '../src/chat-travel-api.js';
import { createStreamController } from '../src/chat-stream-controller.js';
import { renderDurableHistory } from '../src/chat-transcript.js';
import { createTravelController, describeTravelStatus } from '../src/chat-travel.js';
import { attachTravelDemoLoader } from './chat-travel-test-loader.mjs';

const { outputFiles: [bundle] } = buildSync({
  entryPoints: [fileURLToPath(new URL('../src/chat.js', import.meta.url))],
  bundle: true, format: 'esm', write: false,
});
const chatHtml = readFileSync(new URL('../chat.html', import.meta.url), 'utf8');
const tick = () => new Promise(resolve => setTimeout(resolve, 30));
const json = (v, s = 200) => new Response(JSON.stringify(v), {
  status: s, headers: { 'Content-Type': 'application/json' },
});
const ndjson = frames => new Response(new ReadableStream({
  start(ctrl) {
    ctrl.enqueue(new TextEncoder().encode(frames.map(f => `${JSON.stringify(f)}\n`).join('')));
    ctrl.close();
  },
}), { headers: { 'Content-Type': 'application/x-ndjson' } });

const DRAFT = `TRD-${'b'.repeat(32)}`;
const mkSnap = (x = {}) => ({
  task_id: 't1', plan_version: 1, checkpoint_version: 2, status: 'waiting',
  waiting_reason: 'input', stop_reason: null,
  budget: { model_calls: 1, model_limit: 6, steps_used: 1, step_limit: 3 },
  steps: [], draft_number: null, draft_version: null, draft_status: null, ...x,
});

function createChatDom() {
  const dom = new JSDOM(chatHtml, { url: 'http://127.0.0.1:9090/', runScripts: 'outside-only' });
  const { window } = dom;
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.setInterval = () => 0;
  attachTravelDemoLoader(window);
  return dom;
}

function setInput(window, el, value) {
  Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(el, value);
  el.dispatchEvent(new window.Event('input', { bubbles: true }));
}

test('travel client contract, dev proxy allowlist, and CSS hygiene', async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = async url => {
    if (url === '/api/chat/requests/r1/travel') return json(mkSnap());
    if (url === '/api/chat/requests/r1/travel/resume') return json({ request: { id: 'r1' } });
    return json({}, 404);
  };
  try {
    const snap = await fetchTravelStatus('r1');
    const res = await openTravelResumeStream('r1', {
      eventId: 'e1', expectedCheckpointVersion: 2, receiptType: 'hotel_invoice',
    });
    assert.deepEqual([snap.waiting_reason, res.status], ['input', 200]);
  } finally {
    globalThis.fetch = orig;
  }
  const [, rawP, rawRe] = readFileSync(new URL('../dev.mjs', import.meta.url), 'utf8')
    .match(/const chatApiPaths = new Set\(\[([\s\S]*?)\]\);\s*const chatApiPatterns = \[([\s\S]*?)\];/);
  const ok = p => [...rawP.matchAll(/'([^']+)'/g)].some(m => m[1] === p)
    || [...rawRe.matchAll(/\/(.+)\//g)].some(m => new RegExp(m[1]).test(p));
  assert.equal(ok('/api/chat/requests/r1/travel'), true);
  assert.equal(ok('/api/chat/requests/r1/travel/resume'), true);
  assert.equal(ok('/api/chat/requests/r1/travel/draft'), true);
  assert.equal(ok('/api/chat/requests/r1/travel/draft/confirm'), true);
  assert.equal(ok('/api/chat/requests/r1/travel/draft/withdraw'), true);
  assert.equal(ok('/api/chat/requests/r1/travel/draft/revise'), true);
  assert.equal(ok('/api/travel/approvals'), true);
  assert.equal(ok(`/api/travel/approvals/${DRAFT}`), true);
  assert.equal(ok(`/api/travel/approvals/${DRAFT}/approve`), true);
  assert.equal(ok(`/api/travel/approvals/${DRAFT}/other`), false);
  assert.equal(ok('/api/chat/requests/r1/travel/unknown'), false);
  assert.doesNotMatch(readFileSync(new URL('../src/chat-travel.css', import.meta.url), 'utf8'), /\.ant-[a-z-]+/i);
});

test('natural language conversation omits mode, discovers travel starts, refreshes via travelRequestId, and restores on reload', async () => {
  const tid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const posted = [];
  let travelReqId = null;
  let receiptReqId = null;
  let snap = mkSnap();
  const requests = [];

  const mockFetch = async (url, init) => {
    if (url === '/api/me') return json({ id: 'u1', email: 'lin@example.test', role: 'user' });
    if (url === '/api/me/profile') return json({ displayName: '林晓', avatarUrl: null });
    if (url === '/api/auth/config') return json({ travelDemo: true });
    if (url === '/api/chat/threads?lifecycle=durable') {
      return json({
        threads: requests.length
          ? [{ id: tid, title: '差旅咨询', updatedAt: '2026-12-16T09:00:00Z', pinned: false, status: 'completed', requestId: requests.at(-1).id }]
          : [],
      });
    }
    if (url === `/api/chat/history?lifecycle=durable&threadId=${tid}`) {
      return json({ history: [], requests });
    }
    if (url === '/api/chat' && init?.method === 'POST') {
      const body = JSON.parse(init.body);
      posted.push(body);
      const now = '2026-12-16T09:00:01Z';
      if (posted.length === 1) {
        requests.push({
          id: body.requestId, threadId: tid, question: body.question, mode: null,
          status: 'completed', createdAt: now, updatedAt: now, answer: '遗失发票须附情况说明。', error: null,
        });
        return ndjson([{ type: 'start', id: body.requestId, threadId: tid }, { type: 'done', answer: '遗失发票须附情况说明。' }]);
      }
      if (posted.length === 2) {
        travelReqId = body.requestId;
        requests.push({
          id: travelReqId, threadId: tid, question: body.question, mode: TRAVEL_MODE,
          status: 'completed', createdAt: now, updatedAt: now, answer: '请说明遗失的是车船票、登机牌还是住宿发票。', error: null,
        });
        return ndjson([
          { type: 'start', id: travelReqId, threadId: tid },
          { type: 'done', answer: '请说明遗失的是车船票、登机牌还是住宿发票。' },
        ]);
      }
      receiptReqId = body.requestId;
      snap = mkSnap({
        checkpoint_version: 3, waiting_reason: 'confirmation', draft_number: DRAFT,
        draft_version: 1, draft_status: 'draft',
        budget: { model_calls: 2, model_limit: 6, steps_used: 3, step_limit: 3 },
      });
      requests.push({
        id: receiptReqId, threadId: tid, question: body.question, mode: null, travelRequestId: travelReqId,
        status: 'completed', createdAt: now, updatedAt: now, answer: `差旅补办草稿 ${DRAFT} 已准备。`, error: null,
      });
      return ndjson([
        { type: 'start', id: receiptReqId, threadId: tid },
        { type: 'done', answer: `差旅补办草稿 ${DRAFT} 已准备。`, travelRequestId: travelReqId },
      ]);
    }
    if (travelReqId && url === `/api/chat/requests/${travelReqId}/travel`) return json(snap);
    return json({ message: '未找到差旅任务' }, 404);
  };

  const dom = createChatDom();
  const { window } = dom, { document } = window;
  window.fetch = mockFetch;
  try {
    window.eval('"use strict";\n' + bundle.text);
    await tick();
    assert.equal(document.querySelector('.composer-mode-switch'), null, 'mode selector must be removed');
    assert.doesNotMatch(document.body.textContent, /普通对话|差旅报销/);
    assert.equal(document.querySelector('#question').placeholder, '输入你的问题…');

    const submitText = async text => {
      setInput(window, document.querySelector('#question'), text);
      document.querySelector('#composer').dispatchEvent(new window.Event('submit', { cancelable: true }));
      await tick();
      await tick();
    };

    await submitText('酒店发票遗失了，按什么规定报销？');
    assert.equal(Object.hasOwn(posted[0], 'mode'), false);
    assert.equal(document.querySelectorAll('.travel-task-card').length, 0);

    await submitText('好的，帮我办理一下');
    assert.equal(Object.hasOwn(posted[1], 'mode'), false);
    assert.equal(document.querySelectorAll('.travel-task-card').length, 1);
    assert.equal(document.querySelector('.travel-task-card').dataset.travelRequest, travelReqId);
    assert.match(document.querySelector('.travel-status-pill').textContent, /待补充凭证/);

    await submitText('遗失的是住宿发票。');
    assert.equal(Object.hasOwn(posted[2], 'mode'), false);
    assert.equal(document.querySelectorAll('.travel-task-card').length, 1, 'continuation refreshes original card in place');
    assert.match(document.querySelector('.travel-status-pill').textContent, /待员工确认/);
    assert.match(document.querySelector('.travel-task-meta').textContent, new RegExp(DRAFT));
    assert.equal(document.querySelector('.travel-resume-box'), null);
  } finally {
    window.close();
  }

  const reloaded = createChatDom();
  reloaded.window.fetch = mockFetch;
  try {
    reloaded.window.eval('"use strict";\n' + bundle.text);
    await tick();
    await tick();
    const cards = reloaded.window.document.querySelectorAll('.travel-task-card');
    assert.equal(cards.length, 1);
    assert.equal(cards[0].dataset.travelRequest, travelReqId);
    assert.match(cards[0].textContent, /待员工确认/);
    assert.match(cards[0].textContent, new RegExp(DRAFT));
  } finally {
    reloaded.window.close();
  }
});

function createTravelReplayFixture() {
  const ui = { input: '', busy: false, historyState: 'idle', activeThreadId: null, threads: [], travelTasks: [], travelDemo: true, error: '' };
  const chatPosts = [], resumePosts = [];
  const actionsByKey = new Map();
  const status = { code: 200 };
  let resumeN = 0, cur = mkSnap();
  let firstTravelId = null;

  const fetch = async (url, init) => {
    if (url === '/api/chat') {
      const b = JSON.parse(init.body);
      chatPosts.push(b);
      if (chatPosts.length === 1) {
        firstTravelId = b.requestId;
        const req = {
          id: firstTravelId, threadId: 't1', question: b.question, mode: TRAVEL_MODE, status: 'completed',
          createdAt: '2026-12-16T09:00:00Z', updatedAt: '2026-12-16T09:00:01Z', error: null,
          answer: `请说明遗失票据。[1]\n\n资料来源\n[1] [票据说明](https://chat.example.test/?citation=${'b'.repeat(32)}:1)`,
          citationStates: ['restricted'],
        };
        return json({
          request: req,
          thread: {
            id: 't1', title: '报销', updatedAt: req.updatedAt,
            pinned: false, status: 'completed', requestId: firstTravelId,
          },
        });
      }
      if (chatPosts.length === 2) {
        cur = mkSnap({ checkpoint_version: 2, status: 'waiting', waiting_reason: 'input' });
        const req = {
          id: b.requestId, threadId: 't1', question: b.question, mode: null, travelRequestId: firstTravelId,
          status: 'failed', createdAt: '2026-12-16T09:01:00Z', updatedAt: '2026-12-16T09:01:01Z', answer: null, error: '额度已用完',
        };
        return json({
          request: req,
          thread: {
            id: 't1', title: '报销', updatedAt: req.updatedAt,
            pinned: false, status: 'failed', requestId: b.requestId,
          },
          retryable: false,
        });
      }
      return ndjson([
        { type: 'start', id: b.requestId, threadId: 't1' },
        { type: 'error', message: '差旅执行失败', status: 'failed' },
      ]);
    }
    if (url === `/api/chat/requests/${firstTravelId}/travel`) {
      if (status.code === 503) return json({ message: '服务暂不可用' }, 503);
      if (status.code === 403) return json({ message: '无权查看' }, 403);
      return json(cur);
    }
    if (url.endsWith('/travel')) {
      return json(mkSnap({ status: 'failed', waiting_reason: null, stop_reason: 'budget_exhausted' }));
    }
    if (url.endsWith('/travel/resume')) {
      resumePosts.push(JSON.parse(init.body));
      if (++resumeN === 1) throw new TypeError('drop');
      cur = mkSnap({ checkpoint_version: 3, waiting_reason: 'confirmation', draft_number: DRAFT, draft_version: 1, draft_status: 'draft' });
      return ndjson([
        { type: 'start', id: firstTravelId, threadId: 't1' },
        { type: 'done', answer: `草稿 ${DRAFT} 已准备。` },
      ]);
    }
    return json({}, 404);
  };
  return { ui, chatPosts, resumePosts, actionsByKey, fetch, status };
}

test('snapshot travelRequestId, failed natural discovery, explicit resume replay, and card error states', async () => {
  const dom = new JSDOM('<div id="m"></div>');
  const [origDoc, origFetch] = [globalThis.document, globalThis.fetch];
  globalThis.document = dom.window.document;
  const messages = document.querySelector('#m');
  const { ui, chatPosts, resumePosts, actionsByKey, fetch, status } = createTravelReplayFixture();
  globalThis.fetch = fetch;
  try {
    const noop = () => {};
    const base = {
      getEpoch: () => 1, getThreadEpoch: () => 1, getAccount: () => ({ id: 'u1' }),
      getUiState: () => ui, onPatch: p => Object.assign(ui, p), onLeave: noop,
    };
    const travel = createTravelController({ ...base, onRefreshThreads: noop });
    const stream = createStreamController({
      ...base, messages, onWriteHash: noop, onRefreshThreads: noop, onReloadHistory: noop,
      onEnsurePoll: noop, onFocusQuestion: noop,
      onTurnActionChange: (t, a) => (a ? actionsByKey.set(t.key, a) : actionsByKey.delete(t.key)),
      removeTurnAction: t => actionsByKey.delete(t.key),
      onTravelSettled: (t, o) => (o?.confirmed ? travel.syncTurn(t) : travel.discoverTurn(t)),
      onTravelLinked: id => travel.refreshTask(id),
    });

    await stream.submit('帮我办理报销，票据弄丢了。');
    await tick();
    const firstTravelId = chatPosts[0].requestId;
    assert.equal(Object.hasOwn(chatPosts[0], 'mode'), false);
    assert.equal(ui.travelTasks[0].requestId, firstTravelId);

    // Continuation snapshot with travelRequestId refreshes original task & has no generic retry
    await stream.submit('遗失的是住宿发票');
    await tick();
    assert.equal(Object.hasOwn(chatPosts[1], 'mode'), false);
    assert.equal(actionsByKey.size, 0, 'linked continuation failure must not offer generic retry');

    // Explicit card resume with disconnect replay keeps identical eventId
    travel.selectReceipt(firstTravelId, 'hotel_invoice');
    await travel.submitResume(firstTravelId);
    assert.match(ui.travelTasks[0].resumeError, /沿用同一事件编号/);
    assert.match(messages.querySelector('.chat-answer').textContent, /票据说明（无权查看）/u);
    assert.equal(messages.querySelector('.chat-answer a'), null);
    await travel.submitResume(firstTravelId);
    assert.equal(messages.querySelector('.citation-note'), null);
    assert.deepEqual(
      [resumePosts[1].eventId, ui.travelTasks[0].snapshot.waiting_reason, ui.travelTasks[0].snapshot.draft_number],
      [resumePosts[0].eventId, 'confirmation', DRAFT],
    );

    // Natural failed NDJSON start discovers /travel and clears generic retry button
    await stream.submit('再帮我办一笔差旅报销');
    await tick();
    assert.equal(ui.travelTasks.length, 2);
    assert.equal(actionsByKey.size, 0, 'discovered failed travel task must clear generic retry');
    assert.match(describeTravelStatus(ui.travelTasks[1].snapshot).summary, /执行额度已用完/);

    // History reload handles failed travel task and reconciliation copy
    const actions = [];
    const { travelTurns } = renderDurableHistory(messages, {
      requests: [{
        id: 'r-fail', threadId: 't1', question: '旧单', mode: TRAVEL_MODE, status: 'failed',
        createdAt: '2026-12-16T09:00:00Z', updatedAt: '2026-12-16T09:00:01Z', answer: null, error: '中断',
      }, {
        id: 'r-link', threadId: 't1', question: '补充', mode: null, travelRequestId: 'r-fail', status: 'failed',
        createdAt: '2026-12-16T09:02:00Z', updatedAt: '2026-12-16T09:02:01Z', answer: null, error: '额度用完',
      }],
    }, { onActionChange: (_t, a) => a && actions.push(a), onRetry: noop, travelDemo: true });
    assert.deepEqual([travelTurns.length, actions.length, describeTravelStatus(mkSnap({ waiting_reason: 'reconciliation' })).label], [1, 0, '结果待核对']);

    status.code = 503;
    await travel.loadStatus(firstTravelId);
    assert.match(ui.travelTasks[0].error, /服务暂不可用/);
    status.code = 403;
    await travel.loadStatus(firstTravelId);
    assert.deepEqual([ui.travelTasks[0].state, ui.travelTasks[0].snapshot], ['forbidden', null]);
  } finally {
    globalThis.document = origDoc;
    globalThis.fetch = origFetch;
    dom.window.close();
  }
});

test('employee grounded draft review, confirm/withdraw replay, stale 409, denied/503, and pending read-only', async () => {
  const tid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const rid = '11111111-1111-4111-8111-111111111111';
  const digest = 'd'.repeat(64);
  const mkDraft = (x = {}) => ({
    draft_number: DRAFT, draft_version: 1, checkpoint_version: 3, status: 'draft', digest,
    receipt_type: 'hotel_invoice', checklist: ['书面情况说明', '住宿发票复印件'],
    citations: [{
      document_id: 'doc1', filename: '差旅制度.md', ordinal: 2, folder_path: '财务制度', section_path: '第三章 票据遗失',
      text: '住宿费发票遗失的，须提供书面情况说明和发票复印件。', page: null, line_start: null, line_end: null,
    }],
    read_only: false, ticket_number: null, ...x,
  });
  let snap = mkSnap({ checkpoint_version: 3, waiting_reason: 'confirmation', draft_number: DRAFT, draft_version: 1, draft_status: 'draft' });
  let draft = mkDraft();
  let draftMode = 'ok';
  let confirmCalls = 0;
  let withdrawCalls = 0;
  const muts = [];
  const wait = async () => { await tick(); await tick(); };
  const dom = createChatDom();
  const { window } = dom, { document } = window;
  window.fetch = async (url, init) => {
    if (url === '/api/me') return json({ id: 'u1', email: 'lin@example.test', role: 'user' });
    if (url === '/api/me/profile') return json({ displayName: '林晓', avatarUrl: null });
    if (url === '/api/auth/config') return json({ travelDemo: true });
    if (url === '/api/chat/threads?lifecycle=durable') {
      return json({ threads: [{ id: tid, title: '差旅草稿', updatedAt: '2026-12-16T09:00:00Z', pinned: false, status: 'completed', requestId: rid }] });
    }
    if (url === `/api/chat/history?lifecycle=durable&threadId=${tid}`) {
      return json({
        history: [],
        requests: [{
          id: rid, threadId: tid, question: '帮我办理报销', mode: TRAVEL_MODE, status: 'completed',
          createdAt: '2026-12-16T09:00:00Z', updatedAt: '2026-12-16T09:00:01Z', answer: '草稿已准备。', error: null,
        }],
      });
    }
    if (url === `/api/chat/requests/${rid}/travel`) return json(snap);
    if (url === `/api/chat/requests/${rid}/travel/draft`) {
      if (draftMode === '503') return json({ message: '草稿服务暂不可用' }, 503);
      if (draftMode === '403') return json({ message: '无权查看草稿' }, 403);
      return json(draft);
    }
    if (url === `/api/chat/requests/${rid}/travel/draft/confirm`) {
      muts.push({ action: 'confirm', body: JSON.parse(init.body) });
      if (++confirmCalls === 1) throw new TypeError('network drop');
      draft = mkDraft({ checkpoint_version: 4, status: 'confirmed' });
      snap = mkSnap({ checkpoint_version: 4, waiting_reason: 'approval', draft_number: DRAFT, draft_version: 1, draft_status: 'confirmed' });
      return json(draft);
    }
    if (url === `/api/chat/requests/${rid}/travel/draft/withdraw`) {
      muts.push({ action: 'withdraw', body: JSON.parse(init.body) });
      if (++withdrawCalls === 1) {
        draft = mkDraft({ checkpoint_version: 5, status: 'confirmed' });
        snap = mkSnap({ checkpoint_version: 5, waiting_reason: 'approval', draft_number: DRAFT, draft_version: 1, draft_status: 'confirmed' });
        return json({ message: '草稿版本已更新，请重试。', code: 'TRAVEL_REVIEW_STALE' }, 409);
      }
      draft = mkDraft({ checkpoint_version: 6, status: 'draft' });
      snap = mkSnap({ checkpoint_version: 6, waiting_reason: 'confirmation', draft_number: DRAFT, draft_version: 1, draft_status: 'draft' });
      return json(draft);
    }
    return json({}, 404);
  };
  try {
    window.eval('"use strict";\n' + bundle.text);
    await wait();
    assert.equal(muts.length, 0);
    assert.match(document.querySelector('.travel-draft-panel').textContent, /书面情况说明/);
    assert.match(document.querySelector('.travel-citation-text').textContent, /住宿费发票遗失的/);
    assert.equal(document.querySelector('.travel-citation-list a'), null);
    document.querySelector('.travel-draft-confirm-btn').click();
    await wait();
    assert.match(document.querySelector('.travel-draft-panel .travel-task-error').textContent, /沿用同一事件编号/);
    document.querySelector('.travel-draft-confirm-btn').click();
    await wait();
    assert.equal(muts[1].body.eventId, muts[0].body.eventId);
    assert.deepEqual([muts[1].body.expectedCheckpointVersion, muts[1].body.draftVersion, muts[1].body.digest], [3, 1, digest]);
    document.querySelector('.travel-draft-withdraw-btn').click();
    await wait();
    assert.match(document.querySelector('.travel-draft-panel .travel-task-error').textContent, /草稿版本已更新/);
    document.querySelector('.travel-draft-withdraw-btn').click();
    await wait();
    assert.notEqual(muts[3].body.eventId, muts[2].body.eventId);
    assert.equal(muts[3].body.expectedCheckpointVersion, 5);
    assert.ok(document.querySelector('.travel-draft-confirm-btn'));
    draft = mkDraft({ checkpoint_version: 7, status: 'pending', read_only: true });
    snap = mkSnap({ checkpoint_version: 7, waiting_reason: 'reconciliation', draft_number: DRAFT, draft_version: 1, draft_status: 'pending' });
    document.querySelector('.travel-refresh-btn').click();
    await wait();
    assert.equal(document.querySelector('.travel-draft-confirm-btn'), null);
    assert.equal(document.querySelector('.travel-draft-withdraw-btn'), null);
    assert.match(document.querySelector('.travel-draft-readonly').textContent, /待核对/);
    draftMode = '503';
    document.querySelector('.travel-refresh-btn').click();
    await wait();
    assert.ok(document.querySelector('.travel-draft-retry-btn'));
    draftMode = '403';
    document.querySelector('.travel-draft-retry-btn').click();
    await wait();
    assert.equal(document.querySelector('.travel-draft-retry-btn'), null);
    assert.equal(document.querySelector('.travel-checklist'), null);
    assert.match(document.querySelector('.travel-draft-panel').textContent, /无权查看草稿/);
  } finally {
    window.close();
  }
});

test('employee draft revise enforces editable allowance, Ant Radio.Group, unchanged failures, replay, and explicit reconfirm', async () => {
  const tid = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const rid = '22222222-2222-4222-8222-222222222222';
  const d1 = '1'.repeat(64);
  const d2 = '2'.repeat(64);
  const mkDraft = (x = {}) => ({
    draft_number: DRAFT, draft_version: 1, checkpoint_version: 3, status: 'draft', digest: d1,
    receipt_type: 'hotel_invoice', checklist: ['住宿说明'], citations: [{
      document_id: 'doc1', filename: '差旅制度.md', ordinal: 1, folder_path: '财务',
      section_path: '住宿', text: '住宿发票遗失须提交说明。', page: null, line_start: null, line_end: null,
    }],
    read_only: false, ticket_number: null, ...x,
  });
  let snap = mkSnap({ checkpoint_version: 3, waiting_reason: 'confirmation', draft_number: DRAFT, draft_version: 1, draft_status: 'draft' });
  let draft = mkDraft();
  let reviseStep = 0;
  const posts = [];
  const wait = async () => { await tick(); await tick(); };
  const dom = createChatDom();
  const { window } = dom, { document } = window;
  window.fetch = async (url, init) => {
    if (url === '/api/me') return json({ id: 'u1', email: 'lin@example.test', role: 'user' });
    if (url === '/api/me/profile') return json({ displayName: '林晓', avatarUrl: null });
    if (url === '/api/auth/config') return json({ travelDemo: true });
    if (url === '/api/chat/threads?lifecycle=durable') {
      return json({ threads: [{ id: tid, title: '差旅更正', updatedAt: '2026-12-16T09:00:00Z', pinned: false, status: 'completed', requestId: rid }] });
    }
    if (url === `/api/chat/history?lifecycle=durable&threadId=${tid}`) {
      return json({
        history: [],
        requests: [{
          id: rid, threadId: tid, question: '帮我办理报销', mode: TRAVEL_MODE, status: 'completed',
          createdAt: '2026-12-16T09:00:00Z', updatedAt: '2026-12-16T09:00:01Z', answer: '草稿已准备。', error: null,
        }],
      });
    }
    if (url === `/api/chat/requests/${rid}/travel`) return json(snap);
    if (url === `/api/chat/requests/${rid}/travel/draft`) return json(draft);
    if (url === `/api/chat/requests/${rid}/travel/draft/revise`) {
      posts.push({ action: 'revise', body: JSON.parse(init.body) });
      reviseStep += 1;
      if (reviseStep === 1) return json({ message: '当前可读制度未提供此凭证的补办依据。', code: 'TRAVEL_REVISION_EVIDENCE' }, 409);
      if (reviseStep === 2) return json({ message: '当前账号无权更正草稿。' }, 403);
      if (reviseStep === 3) return json({ message: '草稿已变更，请刷新。', code: 'TRAVEL_REVIEW_STALE' }, 409);
      if (reviseStep === 4) throw new TypeError('drop');
      if (reviseStep === 5) {
        draft = mkDraft({
          draft_version: 2, checkpoint_version: 4, digest: d2, receipt_type: 'boarding_pass',
          checklist: ['登机牌遗失说明', '航空电子行程单'],
          citations: [{
            document_id: 'doc2', filename: '差旅制度.md', ordinal: 4, folder_path: '财务',
            section_path: '机票', text: '登机牌遗失须附行程单与情况说明。', page: null, line_start: null, line_end: null,
          }],
        });
        snap = mkSnap({ checkpoint_version: 4, waiting_reason: 'confirmation', draft_number: DRAFT, draft_version: 2, draft_status: 'draft' });
        return json(draft);
      }
      return json({ message: '差旅草稿的更正机会或执行时间已用完。', code: 'TRAVEL_REVISION_BUDGET' }, 409);
    }
    if (url === `/api/chat/requests/${rid}/travel/draft/confirm`) {
      posts.push({ action: 'confirm', body: JSON.parse(init.body) });
      draft = { ...draft, checkpoint_version: draft.checkpoint_version + 1, status: 'confirmed' };
      snap = { ...snap, checkpoint_version: draft.checkpoint_version, waiting_reason: 'approval', draft_status: 'confirmed' };
      return json(draft);
    }
    return json({}, 404);
  };
  try {
    window.eval('"use strict";\n' + bundle.text);
    await wait();
    assert.ok(document.querySelector('.travel-draft-revise .ant-radio-group'), 'revise must use Ant Radio.Group');
    assert.match(document.querySelector('.travel-draft-revise').textContent, /仅可更正 1 次/);
    const selectOpt = val => document.querySelector(`.travel-draft-revise input[value="${val}"]`).click();
    assert.equal(document.querySelector('.travel-draft-revise input[value="hotel_invoice"]').disabled, true);
    selectOpt('boarding_pass');
    await wait();
    // 1) EVIDENCE 409 keeps v1 unchanged; 2) 403 denied keeps v1 unchanged; 3) STALE 409 refreshes
    for (const pattern of [/未提供此凭证/, /无权更正/, /草稿已变更/]) {
      document.querySelector('.travel-draft-revise-btn').click();
      await wait();
      assert.match(document.querySelector('.travel-draft-panel .travel-task-error').textContent, pattern);
      assert.match(document.querySelector('.travel-draft-meta-inline').textContent, /住宿发票 · v1/);
    }
    // 4) Network drop preserves eventId -> 5) explicit replay applies v2 and requires explicit confirm
    document.querySelector('.travel-draft-revise-btn').click();
    await wait();
    assert.match(document.querySelector('.travel-draft-revise-btn').textContent, /重试更正/);
    document.querySelector('.travel-draft-revise-btn').click();
    await wait();
    assert.equal(posts[4].body.eventId, posts[3].body.eventId);
    assert.deepEqual(
      [posts[4].body.expectedCheckpointVersion, posts[4].body.draftVersion, posts[4].body.digest, posts[4].body.receiptType],
      [3, 1, d1, 'boarding_pass'],
    );
    assert.match(document.querySelector('.travel-draft-meta-inline').textContent, /登机牌 · v2/);
    assert.match(document.querySelector('.travel-revision-notice').textContent, /v1 → v2/);
    assert.equal(document.querySelector('.travel-draft-revise-btn'), null, 'one-attempt allowance used');
    assert.equal(posts.filter(p => p.action === 'confirm').length, 0, 'must not auto-confirm after revise');
    document.querySelector('.travel-draft-confirm-btn').click();
    await wait();
    assert.deepEqual(
      [posts.at(-1).action, posts.at(-1).body.draftVersion, posts.at(-1).body.expectedCheckpointVersion, posts.at(-1).body.digest],
      ['confirm', 2, 4, d2],
    );
    // 6) Separate budget-exhausted case keeps v1 unchanged & confirmable
    draft = mkDraft();
    snap = mkSnap({ checkpoint_version: 3, waiting_reason: 'confirmation', draft_number: DRAFT, draft_version: 1, draft_status: 'draft' });
    document.querySelector('.travel-refresh-btn').click();
    await wait();
    selectOpt('fare_ticket');
    await wait();
    document.querySelector('.travel-draft-revise-btn').click();
    await wait();
    assert.match(document.querySelector('.travel-revise-hint').textContent, /已用完/);
    assert.equal(document.querySelector('.travel-draft-revise-btn'), null);
    assert.match(document.querySelector('.travel-draft-meta-inline').textContent, /住宿发票 · v1/);
    assert.ok(document.querySelector('.travel-draft-confirm-btn'));
  } finally {
    window.close();
  }
});
