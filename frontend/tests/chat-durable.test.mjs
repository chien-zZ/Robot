import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import {
  createRequestUuid, deleteThread, fetchDurableHistory, fetchDurableThreads,
  parseDurableSnapshot, pinThread, stopChatRequest, threadLabel,
} from '../src/chat-api.js';
import { defaultRequestMessage, readDurableResponse, reconcileRequest } from '../src/chat-durable.js';
import { renderDurableHistory } from '../src/chat-transcript.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function makeThread(overrides = {}) {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    title: '出差住宿报销标准',
    updatedAt: '2026-12-09T10:00:00Z',
    pinned: false,
    status: 'completed',
    requestId: '22222222-2222-4222-8222-222222222222',
    ...overrides,
  };
}

function makeRequest(overrides = {}) {
  return {
    id: '22222222-2222-4222-8222-222222222222',
    threadId: '11111111-1111-4111-8111-111111111111',
    question: '出差住宿报销标准是什么？',
    mode: null,
    status: 'completed',
    createdAt: '2026-12-09T10:00:00Z',
    updatedAt: '2026-12-09T10:00:05Z',
    answer: '一线城市每晚不超过 600 元。',
    error: null,
    ...overrides,
  };
}

test('createRequestUuid generates RFC 4122 v4 UUIDs and threadLabel applies legacy/fallback titles', () => {
  const id = createRequestUuid();
  assert.match(id, UUID_RE);
  assert.equal(threadLabel({ id: 'legacy', title: '服务器标题' }), '历史对话');
  assert.equal(threadLabel({ id: 't-1', title: '出差住宿报销标准' }), '出差住宿报销标准');
  assert.equal(threadLabel({ id: 't-2', title: null }), '新话题');
  assert.equal(threadLabel(null), '和回声对话');
});

test('durable chat API helpers validate responses and send exact contract payloads', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', body: init.body });
    if (url === '/api/chat/threads?lifecycle=durable') {
      return new Response(JSON.stringify({ threads: [makeThread()] }), { status: 200 });
    }
    if (url === '/api/chat/history?lifecycle=durable&threadId=t-1') {
      return new Response(JSON.stringify({
        history: [{ question: '旧问', reply: '旧答' }],
        requests: [makeRequest({ threadId: 't-1' })],
      }), { status: 200 });
    }
    if (url === '/api/chat/threads/t-1/pin') {
      return new Response(JSON.stringify({ thread: makeThread({ id: 't-1', pinned: true }) }), { status: 200 });
    }
    if (url === '/api/chat/threads/t-1/delete') {
      return new Response(JSON.stringify({ threadId: 't-1' }), { status: 200 });
    }
    if (url === '/api/chat/requests/r-1/stop') {
      return new Response(JSON.stringify({
        request: makeRequest({ id: 'r-1', status: 'cancelled', answer: null, error: '已停止本次回答。' }),
        thread: makeThread({ status: 'cancelled', requestId: 'r-1' }),
        retryable: true,
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ message: 'not found' }), { status: 404 });
  };
  try {
    const threads = await fetchDurableThreads();
    assert.equal(threads.length, 1);
    assert.equal(threads[0].pinned, false);
    const history = await fetchDurableHistory('t-1');
    assert.equal(history.history.length, 1);
    assert.equal(history.requests.length, 1);
    const pinned = await pinThread('t-1', true);
    assert.equal(pinned.pinned, true);
    const deletedId = await deleteThread('t-1');
    assert.equal(deletedId, 't-1');
    const stopped = await stopChatRequest('r-1');
    assert.equal(stopped.request.status, 'cancelled');
    assert.equal(stopped.retryable, true);
    assert.deepEqual(JSON.parse(calls.find(c => c.url.endsWith('/pin')).body), { pinned: true });
    assert.deepEqual(JSON.parse(calls.find(c => c.url.endsWith('/delete')).body), { confirmed: true });
    assert.equal(calls.find(c => c.url.endsWith('/stop')).body, undefined);
    assert.throws(() => parseDurableSnapshot({ request: { id: '' } }), /任务状态返回格式异常/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('readDurableResponse handles NDJSON, JSON snapshot, unexpected EOF, and start-before-detach', async () => {
  const snapshotRes = new Response(JSON.stringify({
    request: makeRequest(),
    thread: makeThread(),
    retryable: false,
  }), { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
  let seenSnapshot = null;
  const snapOutcome = await readDurableResponse(snapshotRes, { onSnapshot: snap => { seenSnapshot = snap; } });
  assert.equal(snapOutcome.outcome, 'snapshot');
  assert.equal(seenSnapshot.request.answer, '一线城市每晚不超过 600 元。');

  const encoder = new TextEncoder();
  const streamRes = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('{"type":"start","id":"req-1","threadId":"th-1"}\n'));
      controller.enqueue(encoder.encode('{"type":"delta","text":"草稿"}\n'));
      controller.close();
    },
  }), { status: 200, headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8' } });
  const events = [];
  let started = null;
  const eofOutcome = await readDurableResponse(streamRes, {
    onStart: item => { started = item; },
    onEvent: item => events.push(item),
  });
  assert.deepEqual(started, { type: 'start', id: 'req-1', threadId: 'th-1' });
  assert.deepEqual(events, [{ type: 'delta', text: '草稿' }]);
  assert.equal(eofOutcome.outcome, 'disconnected');

  const detachedRes = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('{"type":"start","id":"req-2","threadId":"th-2"}\n{"type":"delta","text":"ignored"}\n'));
      controller.close();
    },
  }), { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } });
  let detachedStart = null;
  const detachedEvents = [];
  const detachedOutcome = await readDurableResponse(detachedRes, {
    isStillCurrent: () => false,
    onStart: item => { detachedStart = item; },
    onEvent: item => detachedEvents.push(item),
  });
  assert.equal(detachedOutcome.outcome, 'detached');
  assert.equal(detachedStart.threadId, 'th-2');
  assert.deepEqual(detachedEvents, []);
});

test('reconcileRequest and defaultRequestMessage classify 200/404/401/network and terminal statuses', async () => {
  const found = await reconcileRequest('r1', { fetchStatus: async () => ({ request: makeRequest(), thread: makeThread(), retryable: false }) });
  assert.equal(found.kind, 'found');
  const notFound = await reconcileRequest('r2', { fetchStatus: async () => { throw Object.assign(Error('未找到请求。'), { status: 404 }); } });
  assert.equal(notFound.kind, 'not_found');
  const unauth = await reconcileRequest('r3', { fetchStatus: async () => { throw Object.assign(Error('请登录'), { status: 401 }); } });
  assert.equal(unauth.kind, 'unauthorized');
  const netErr = await reconcileRequest('r4', { fetchStatus: async () => { throw Object.assign(Error('网络中断'), { kind: 'network' }); } });
  assert.equal(netErr.kind, 'error');

  assert.match(defaultRequestMessage('interrupted', null), /服务已重启/);
  assert.match(defaultRequestMessage('cancelled', null), /已停止/);
  assert.equal(defaultRequestMessage('failed', '审核未通过：涉及敏感信息'), '审核未通过：涉及敏感信息');
  assert.match(defaultRequestMessage('completed', null), /记忆规则/);
});

test('frontend/dev.mjs allows all durable chat routes and still blocks admin-only API routes', () => {
  const source = readFileSync(new URL('../dev.mjs', import.meta.url), 'utf8');
  const match = source.match(/const chatApiPaths = new Set\(\[([\s\S]*?)\]\);\s*const chatApiPatterns = \[([\s\S]*?)\];/);
  assert.ok(match, 'dev.mjs should define chatApiPaths and chatApiPatterns');
  const paths = [...match[1].matchAll(/'([^']+)'/g)].map(m => m[1]);
  const patterns = [...match[2].matchAll(/\/(.+)\//g)].map(m => new RegExp(m[1]));
  const allowed = p => paths.includes(p) || patterns.some(re => re.test(p));

  const id = '22222222-2222-4222-8222-222222222222';
  for (const okPath of [
    '/api/chat', '/api/chat/history', '/api/chat/threads',
    `/api/chat/requests/${id}`,
    `/api/chat/requests/${id}/resume`,
    `/api/chat/requests/${id}/retry`,
    `/api/chat/requests/${id}/stop`,
    `/api/chat/threads/${id}/pin`,
    `/api/chat/threads/${id}/delete`,
    '/api/chat/threads/legacy/pin',
    '/api/chat/threads/legacy/delete',
    '/api/me/profile', '/api/me/avatar', '/api/me/password',
  ]) {
    assert.equal(allowed(okPath), true, `dev.mjs should allow ${okPath}`);
  }
  for (const blockedPath of [
    '/api/admin/users', '/api/bots', '/api/model', '/api/traces', '/api/smtp',
    '/api/knowledge/library', `/api/chat/requests/${id}/unknown`, `/api/chat/threads/${id}/archive`,
  ]) {
    assert.equal(allowed(blockedPath), false, `dev.mjs must block ${blockedPath}`);
  }
});

test('fetchDurableHistory and renderDurableHistory honor optional order entries with backward-compatible fallback', async () => {
  const originalFetch = globalThis.fetch;
  const reqA = makeRequest({ id: 'req-a', question: '持久问题 A', answer: '持久回答 A' });
  const reqB = makeRequest({ id: 'req-b', question: '持久问题 B', answer: '持久回答 B' });
  const hist0 = { question: '旧协议 0', reply: '旧回答 0' };
  const hist1 = { question: '旧协议 1', reply: '旧回答 1' };
  globalThis.fetch = async url => {
    if (url.includes('threadId=ordered')) {
      return new Response(JSON.stringify({
        history: [hist0, hist1],
        requests: [reqA, reqB],
        order: [
          { kind: 'history', index: 0 },
          { kind: 'request', id: 'req-a' },
          { kind: 'history', index: 1 },
          { kind: 'request', id: 'req-b' },
        ],
      }), { status: 200 });
    }
    if (url.includes('threadId=bad-order')) {
      return new Response(JSON.stringify({
        history: [hist0],
        requests: [reqA],
        order: [{ kind: 'history', index: 5 }],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ history: [hist0], requests: [reqA] }), { status: 200 });
  };
  const dom = new JSDOM('<div id="m"></div>');
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    const ordered = await fetchDurableHistory('ordered');
    assert.equal(ordered.order.length, 4);
    const box = dom.window.document.querySelector('#m');
    renderDurableHistory(box, ordered, {});
    const questions = [...box.querySelectorAll('article > p')].map(el => el.textContent);
    assert.deepEqual(questions, ['旧协议 0', '持久问题 A', '旧协议 1', '持久问题 B']);

    box.innerHTML = '';
    const fallback = await fetchDurableHistory('legacy');
    assert.equal(fallback.order, null);
    renderDurableHistory(box, fallback, {});
    assert.deepEqual([...box.querySelectorAll('article > p')].map(el => el.textContent), ['旧协议 0', '持久问题 A']);

    await assert.rejects(() => fetchDurableHistory('bad-order'), /历史对话返回格式异常/);
  } finally {
    globalThis.document = prevDoc;
    globalThis.fetch = originalFetch;
    dom.window.close();
  }
});

test('chat-sidebar.css avoids deep Ant internal selectors and relies on public classNames and ARIA attributes', () => {
  const css = readFileSync(new URL('../src/chat-sidebar.css', import.meta.url), 'utf8');
  assert.doesNotMatch(css, /\.ant-[a-z-]+/i, 'chat-sidebar.css must not use deep .ant-* internal selectors');
});
