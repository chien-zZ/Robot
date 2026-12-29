import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';

const { outputFiles: [bundle] } = buildSync({
  entryPoints: [fileURLToPath(new URL('../src/chat.js', import.meta.url))],
  bundle: true, format: 'esm', write: false,
});
const chatHtml = readFileSync(new URL('../chat.html', import.meta.url), 'utf8');
const encoder = new TextEncoder();

export const tick = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms));

export const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { 'Content-Type': 'application/json' },
});

export function makeStream() {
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

export function streamFrames(...frames) {
  const stream = makeStream();
  stream.push(...frames);
  stream.close();
  return stream.response;
}

export function createWorkspaceDom(url = 'http://127.0.0.1:9090/') {
  const dom = new JSDOM(chatHtml, { url, runScripts: 'outside-only' });
  const { window } = dom;
  window.document.hasFocus = () => true;
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.setInterval = () => 0;
  return dom;
}

export function setField(window, el, value) {
  Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(el, value);
  el.dispatchEvent(new window.Event('input', { bubbles: true }));
}

export async function submitQuestion(window, document, text, waitMs = 30) {
  setField(window, document.querySelector('#question'), text);
  document.querySelector('#composer').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick(waitMs);
}

export async function runChatWorkspace(fetchHandler, { url = 'http://127.0.0.1:9090/', waitMs = 30, setup } = {}, fn) {
  const dom = createWorkspaceDom(url);
  const { window } = dom;
  window.fetch = fetchHandler;
  try {
    setup?.(window);
    window.eval('"use strict";\n' + bundle.text);
    await tick(waitMs);
    await fn({ window, document: window.document });
  } finally {
    window.close();
  }
}

export function baseAuthResponse(url, { threads = [] } = {}) {
  if (url === '/api/me') return json({ id: 'u1', email: 'u@example.test', role: 'user' });
  if (url === '/api/me/profile') return json({ displayName: '林晓', avatarUrl: null });
  if (url === '/api/auth/config') return json({ travelDemo: false });
  if (url === '/api/chat/threads?lifecycle=durable') return json({ threads });
  return null;
}

export function makePendingAction(overrides = {}) {
  return {
    id: '10000000-0000-4000-8000-000000000001',
    requestId: 'r-pending-1',
    status: 'pending',
    version: 2,
    taskId: 't1',
    stepId: 'step0',
    threadId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    tool: 'tool_alpha_write',
    workspace: 'ws-alpha',
    target: 'item-A17',
    impact: '在 ws-alpha 记录 item-A17 的新标签',
    expiresAt: '2026-12-21T15:10:00.000Z',
    arguments: { itemCode: 'item-A17', label: 'CaseSensitive-Tag' },
    ...overrides,
  };
}

export function makeHistoryRequest(id, threadId, question, overrides = {}) {
  return {
    id,
    threadId,
    question,
    mode: 'model',
    status: 'completed',
    createdAt: '2026-12-21T14:00:00Z',
    updatedAt: '2026-12-21T14:00:01Z',
    answer: '已保存回答。',
    error: null,
    actionAvailable: true,
    retryable: false,
    ...overrides,
  };
}
