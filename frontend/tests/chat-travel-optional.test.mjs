import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import { buildFrontend } from '../build.mjs';
import { attachTravelDemoLoader } from './chat-travel-test-loader.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const { outputFiles: [bundle] } = buildSync({
  entryPoints: [fileURLToPath(new URL('../src/chat.js', import.meta.url))],
  bundle: true, format: 'esm', write: false,
});
const chatHtml = readFileSync(new URL('../chat.html', import.meta.url), 'utf8');
const DRAFT = `TRD-${'d'.repeat(32)}`;
const TRAVEL_URL_RE = /\/api\/travel\/|\/travel(?:\/|$)/;
const OPTIONAL_FILES = [
  'src/chat-travel-demo.jsx', 'src/chat-travel.js', 'src/chat-travel.jsx',
  'src/chat-travel-approvals.jsx', 'src/chat-travel-api.js', 'src/chat-travel.css',
];
const wait = () => new Promise(r => setTimeout(r, 30)).then(() => new Promise(r => setTimeout(r, 30)));
const json = (v, status = 200) => new Response(JSON.stringify(v), {
  status, headers: { 'Content-Type': 'application/json' },
});
const ndjson = frames => new Response(new ReadableStream({
  start(ctrl) {
    ctrl.enqueue(new TextEncoder().encode(frames.map(f => `${JSON.stringify(f)}\n`).join('')));
    ctrl.close();
  },
}), { headers: { 'Content-Type': 'application/x-ndjson' } });

function createChatDom(url = `http://127.0.0.1:9090/?approval=${DRAFT}`) {
  const dom = new JSDOM(chatHtml, { url, runScripts: 'outside-only' });
  const noop = class { observe() {} unobserve() {} disconnect() {} };
  Object.assign(dom.window, {
    ResizeObserver: noop, IntersectionObserver: noop, setInterval: () => 0,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  return dom;
}

function baseResponse(url, { signedIn = true, travelDemo = true, threads = [] }) {
  if (url === '/api/me') return signedIn ? json({ id: 'u1', email: 'lin@example.test', role: 'user' }) : json({ message: '请登录' }, 401);
  if (url === '/api/me/profile') return json({ displayName: '林晓', avatarUrl: null });
  if (url === '/api/auth/config') return json({ travelDemo });
  if (url === '/api/chat/threads?lifecycle=durable') return json({ threads });
  return null;
}

test('default dist/chat.js and dist/chat.css exclude travel-specific UI modules and styles', () => {
  const distJs = readFileSync(join(ROOT, 'dist/chat.js'), 'utf8');
  const distCss = readFileSync(join(ROOT, 'dist/chat.css'), 'utf8');
  const forbidden = [
    'TravelTaskPortals', 'TravelApprovalsWidget', 'fetchTravelStatus',
    '出差住宿报销标准', '差旅审批', '/api/travel/approvals', 'travel-task-card',
  ];
  for (const token of forbidden) assert.equal(distJs.includes(token), false, `dist/chat.js must not contain ${token}`);
  assert.doesNotMatch(distCss, /\.travel-|\.turn-travel-slot/);
  assert.match(readFileSync(join(ROOT, 'dist/chat-travel-demo.js'), 'utf8'), /echo\.chat\.travelHost/);
  assert.match(readFileSync(join(ROOT, 'dist/chat-travel.css'), 'utf8'), /\.travel-task-card/);
});

test('frontend build succeeds cleanly when optional travel source modules and CSS are absent', async () => {
  const distRoot = join(ROOT, 'dist');
  mkdirSync(distRoot, { recursive: true });
  const stage = mkdtempSync(join(distRoot, '.f1b-absent-'));
  try {
    for (const f of ['index.html', 'chat.html', 'card-preview.html']) cpSync(join(ROOT, f), join(stage, f));
    cpSync(join(ROOT, 'src'), join(stage, 'src'), { recursive: true });
    for (const rel of OPTIONAL_FILES) rmSync(join(stage, rel), { force: true });
    mkdirSync(join(stage, 'dist'), { recursive: true });
    writeFileSync(join(stage, 'dist/chat-travel-demo.js'), '// stale');
    writeFileSync(join(stage, 'dist/chat-travel.css'), '/* stale */');

    await buildFrontend({ rootDir: stage, outdir: 'dist', nodePaths: [join(ROOT, 'node_modules')] });
    const built = ['chat.js', 'chat.css', 'chat-travel-demo.js', 'chat-travel.css'].map(f => existsSync(join(stage, 'dist', f)));
    assert.deepEqual(built, [true, true, false, false]);
    assert.doesNotMatch(readFileSync(join(stage, 'dist/chat.js'), 'utf8'), /TravelApprovalsWidget|出差住宿报销标准/);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
});

test('absent optional travel module falls back cleanly even when server advertises travelDemo true', async () => {
  const tid = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  const citeUrl = `http://127.0.0.1:9090/?citation=${'a'.repeat(32)}:1&start=0&end=12`;
  const threads = [{ id: tid, title: '制度咨询', updatedAt: '2026-12-22T09:00:00Z', pinned: false, status: 'completed', requestId: 'r-ok' }];
  const seenUrls = [];
  let loaderCalls = 0;
  const { window } = createChatDom();
  const { document } = window;
  window.__echoLoadTravelDemo = async () => { loaderCalls += 1; throw Error('404 Not Found'); };
  window.fetch = async (url, init) => {
    seenUrls.push(url);
    const base = baseResponse(url, { threads });
    if (base) return base;
    if (url === `/api/chat/history?lifecycle=durable&threadId=${tid}`) {
      const ts = { createdAt: '2026-12-22T09:00:00Z', updatedAt: '2026-12-22T09:00:01Z' };
      return json({
        history: [],
        requests: [
          { ...ts, id: 'r-receipt', threadId: tid, question: '旧差旅', mode: 'travel_draft', status: 'interrupted',
            answer: '已保存回执：原差旅草稿状态待核对。', error: '原任务已暂停。', retryable: false },
          { ...ts, id: 'r-fail', threadId: tid, question: '普通失败', mode: null, status: 'failed', answer: null, error: '模型暂不可用。' },
        ],
      });
    }
    if (url === '/api/chat' && init?.method === 'POST') {
      return ndjson([
        { type: 'start', id: JSON.parse(init.body).requestId, threadId: tid },
        { type: 'done', answer: `加班调休按制度执行。[1]\n\n资料来源\n[1] [考勤制度.md](${citeUrl})` },
      ]);
    }
    return json({}, 404);
  };
  try {
    window.eval(`"use strict";\n${bundle.text}`);
    await wait();
    assert.deepEqual([
      loaderCalls, document.querySelector('link[data-travel-demo-style]'),
      document.querySelector('.travel-approvals-trigger'), document.querySelector('.travel-task-card'),
      document.querySelector('.turn-travel-slot'), document.querySelector('#chat-error').textContent,
    ], [1, null, null, null, null, '']);
    const receiptArt = document.querySelectorAll('article[data-request-id="r-receipt"]')[1];
    assert.match(receiptArt.querySelector('.chat-answer').textContent, /已保存回执：原差旅草稿状态待核对/);
    assert.equal(receiptArt.querySelector('button[aria-label="复制回答"]').hidden, false);
    const retryIds = [...document.querySelectorAll('.turn-retry-btn[data-action="retry-request"]')]
      .map(b => b.closest('article').dataset.requestId);
    assert.deepEqual(retryIds, ['r-fail']);

    const q = document.querySelector('#question');
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(q, '加班调休怎么算？');
    q.dispatchEvent(new window.Event('input', { bubbles: true }));
    document.querySelector('#composer').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await wait();
    assert.equal(document.querySelector('.chat-answer a').href, citeUrl);
    assert.deepEqual(seenUrls.filter(url => TRAVEL_URL_RE.test(url)), []);
  } finally {
    window.close();
  }
});

test('travel demo stylesheet attaches only when enabled and cleans up on logout to default mode', async () => {
  const state = { travelDemo: true, signedIn: true };
  let loaderCalls = 0;
  const { window } = createChatDom('http://127.0.0.1:9090/');
  const { document } = window;
  attachTravelDemoLoader(window, () => { loaderCalls += 1; });
  window.fetch = async url => {
    const base = baseResponse(url, state);
    if (base) return base;
    if (url === '/api/logout') { state.signedIn = false; state.travelDemo = false; return json({ ok: true }); }
    if (url === '/api/login') { state.signedIn = true; return json({ id: 'u1', email: 'lin@example.test', role: 'user' }); }
    return json({}, 404);
  };
  try {
    window.eval(`"use strict";\n${bundle.text}`);
    await wait();
    assert.equal(document.querySelector('link[data-travel-demo-style]')?.getAttribute('href'), '/chat-travel.css');
    assert.ok(document.querySelector('.travel-approvals-trigger'));

    document.querySelector('.site-account-trigger').click();
    await wait();
    [...document.querySelectorAll('[role="menuitem"]')].find(el => el.textContent.includes('退出登录')).click();
    await wait();
    assert.equal(document.querySelector('link[data-travel-demo-style]'), null);

    document.querySelector('#auth-email').value = 'lin@example.test';
    document.querySelector('#auth-password').value = 'Pass1!word';
    document.querySelector('#credentials').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await wait();
    assert.deepEqual(
      [loaderCalls, document.querySelector('link[data-travel-demo-style]'), document.querySelector('.travel-approvals-trigger')],
      [1, null, null],
    );
    assert.doesNotMatch(document.querySelector('#empty').textContent, /报销|差旅|出差|电子客票/);
  } finally {
    window.close();
  }
});
