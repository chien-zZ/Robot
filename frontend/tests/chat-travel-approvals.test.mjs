import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import { attachTravelDemoLoader } from './chat-travel-test-loader.mjs';

const { outputFiles: [bundle] } = buildSync({
  entryPoints: [fileURLToPath(new URL('../src/chat.js', import.meta.url))],
  bundle: true, format: 'esm', write: false,
});
const chatHtml = readFileSync(new URL('../chat.html', import.meta.url), 'utf8');
const wait = () => new Promise(r => setTimeout(r, 30)).then(() => new Promise(r => setTimeout(r, 30)));
const json = (v, s = 200) => new Response(JSON.stringify(v), { status: s, headers: { 'Content-Type': 'application/json' } });
const D1 = `TRD-${'1'.repeat(32)}`;
const D2 = `TRD-${'2'.repeat(32)}`;
const detailOf = (x = {}) => ({
  draft_number: D1, draft_version: 2, checkpoint_version: 5, status: 'confirmed', digest: 'a'.repeat(64),
  receipt_type: 'boarding_pass', checklist: ['登机牌遗失说明', '航空电子行程单'], read_only: false, ticket_number: null,
  citations: [{
    document_id: 'd1', filename: '差旅制度.md', ordinal: 4, folder_path: '财务', section_path: '五章',
    text: '登机牌遗失须提交电子行程单。', page: null, line_start: null, line_end: null,
  }],
  ...x,
});

function createApprovalsFetch(mode, calls) {
  const base = {
    '/api/me': { id: 'u1', email: 'approver@example.test', role: 'user' },
    '/api/me/profile': { displayName: '王审', avatarUrl: null },
    '/api/auth/config': { travelDemo: true }, '/api/chat/threads?lifecycle=durable': { threads: [] },
  };
  const err = (msg, status) => json({ message: msg }, status);
  return async url => {
    calls.push(url);
    if (base[url]) return json(base[url]);
    if (url === '/api/travel/approvals?limit=20') {
      if (mode.list === '503') return err('审批服务暂不可用', 503);
      if (mode.list === '403') return err('无权查看审批列表', 403);
      return json(mode.list === 'empty'
        ? { items: [], next_cursor: null }
        : { items: [{ draft_number: D1, receipt_type: 'boarding_pass', draft_version: 2, checkpoint_version: 5 }], next_cursor: D1 });
    }
    if (url === `/api/travel/approvals?limit=20&cursor=${D1}`) {
      return mode.page2 === '503' ? err('下一页加载失败', 503)
        : json({ items: [{ draft_number: D2, receipt_type: 'hotel_invoice', draft_version: 1, checkpoint_version: 3 }], next_cursor: null });
    }
    if (url === `/api/travel/approvals/${D1}`) {
      if (mode.detail === '503') return err('详情服务暂不可用', 503);
      if (mode.detail === '404') return err('草稿授权已撤销', 404);
      if (mode.detail === '403') return err('无权查看详情', 403);
      if (mode.detail === '401') return err('请登录账号', 401);
      return json(mode.detail === 'delivered' ? detailOf({ status: 'delivered', read_only: true, ticket_number: 'TKT-009' }) : detailOf());
    }
    return json({}, 404);
  };
}

test('assigned approver inbox supports pagination, grounded detail reuse, and all error/auth states without role inference', async () => {
  const calls = [];
  const mode = { list: '503', page2: '503', detail: '503' };
  const { window } = new JSDOM(chatHtml, { url: 'http://127.0.0.1:9090/', runScripts: 'outside-only' });
  const { document } = window;
  function Noop() { return { observe() {}, unobserve() {}, disconnect() {} }; }
  Object.assign(window, {
    ResizeObserver: Noop, IntersectionObserver: Noop, setInterval: () => 0, fetch: createApprovalsFetch(mode, calls),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  attachTravelDemoLoader(window);
  const $ = sel => document.querySelector(sel);
  const step = async (sel, rx) => {
    $(sel).click();
    await wait();
    if (rx) assert.match($('.travel-approvals-pane').textContent, rx);
  };
  try {
    window.eval(`"use strict";\n${bundle.text}`);
    await wait();
    assert.ok($('.travel-approvals-trigger'));
    assert.equal($('#question').placeholder, '输入你的问题…');
    await step('.travel-approvals-trigger', /审批服务暂不可用/);
    mode.list = 'empty';
    await step('.travel-approvals-retry-btn', /暂无待审批草稿/);
    mode.list = 'ok';
    await step('.travel-approvals-refresh-btn');
    await step('.travel-approvals-more-btn', /下一页加载失败/);
    assert.equal(document.querySelectorAll('.travel-approval-row').length, 1);
    mode.page2 = 'ok';
    await step('.travel-approvals-retry-btn');
    assert.equal(document.querySelectorAll('.travel-approval-row').length, 2);
    assert.equal($('.travel-approvals-more-btn'), null);
    await step(`.travel-approval-row[data-draft-number="${D1}"] .travel-approval-open-btn`, /详情服务暂不可用/);
    mode.detail = 'ok';
    await step('.travel-approval-detail-retry-btn', new RegExp(D1));
    assert.match($('.travel-citation-text').textContent, /登机牌遗失须提交电子行程单/);
    mode.detail = 'delivered';
    await step('.travel-approval-detail-refresh-btn', /TKT-009/);
    mode.detail = '404';
    await step('.travel-approval-detail-refresh-btn');
    assert.equal($('.travel-approval-detail-retry-btn'), null);
    mode.detail = '403';
    await step('.travel-approval-detail-refresh-btn');
    assert.equal($('.travel-approval-detail-refresh-btn'), null);
    mode.list = '403';
    await step('.travel-approval-back-btn');
    assert.equal(document.querySelectorAll('.travel-approval-row').length, 0);
    assert.equal($('.travel-approvals-retry-btn'), null);
    mode.list = 'ok';
    mode.detail = '401';
    await step('.travel-approvals-trigger');
    await step(`.travel-approval-row[data-draft-number="${D1}"] .travel-approval-open-btn`);
    assert.equal($('#login').hidden, false);
    assert.ok(calls.includes(`/api/travel/approvals?limit=20&cursor=${D1}`));
  } finally {
    window.close();
  }
});

function mountChat(url, fetchImpl) {
  const { window } = new JSDOM(chatHtml, { url, runScripts: 'outside-only' });
  const { document } = window;
  function Noop() { return { observe() {}, unobserve() {}, disconnect() {} }; }
  Object.assign(window, {
    ResizeObserver: Noop, IntersectionObserver: Noop, setInterval: () => 0, fetch: fetchImpl,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  attachTravelDemoLoader(window);
  const $ = sel => document.querySelector(sel);
  const step = async (sel, rx) => {
    $(sel).click();
    await wait();
    if (rx) assert.match($('.travel-approvals-pane').textContent, rx);
  };
  window.eval(`"use strict";\n${bundle.text}`);
  return { window, document, $, step };
}

test('explicit approval handles duplicate clicks, lost-response replay, 202 freeze + reload by number, 200 delivery, and stale/auth conflicts', async () => {
  const posts = [];
  let detailData = detailOf();
  let approveMode = 'slow_network';
  let releaseSlow = null;
  const fetchImpl = async (url, init = {}) => {
    if (url === '/api/me') return json({ id: 'u1', email: 'approver@example.test', role: 'user' });
    if (url === '/api/me/profile') return json({ displayName: '王审', avatarUrl: null });
    if (url === '/api/auth/config') return json({ travelDemo: true });
    if (url === '/api/chat/threads?lifecycle=durable') return json({ threads: [] });
    if (url === '/api/travel/approvals?limit=20') {
      return json(detailData.status === 'confirmed'
        ? {
          items: [{
            draft_number: D1, receipt_type: 'boarding_pass',
            draft_version: detailData.draft_version, checkpoint_version: detailData.checkpoint_version,
          }],
          next_cursor: null,
        }
        : { items: [], next_cursor: null });
    }
    if (url === `/api/travel/approvals/${D1}`) return json(detailData);
    if (url === `/api/travel/approvals/${D1}/approve` && init.method === 'POST') {
      posts.push(JSON.parse(init.body));
      if (approveMode === 'slow_network') {
        await new Promise(r => { releaseSlow = r; });
        throw TypeError('connection dropped');
      }
      if (approveMode === '202') {
        detailData = detailOf({ status: 'pending', read_only: true, checkpoint_version: 6, ticket_number: null });
        return json(detailData, 202);
      }
      if (approveMode === '409_stale') {
        detailData = detailOf({ draft_version: 3, checkpoint_version: 7, digest: 'b'.repeat(64) });
        return json({ message: '差旅草稿已有变化，请刷新后重试。', code: 'TRAVEL_REVIEW_STALE' }, 409);
      }
      if (approveMode === '200') {
        detailData = detailOf({
          draft_version: 3, checkpoint_version: 8, digest: 'b'.repeat(64),
          status: 'delivered', read_only: true, ticket_number: 'TKT-2026-088',
        });
        return json(detailData, 200);
      }
      if (approveMode === '404') return json({ message: '未找到差旅草稿。' }, 404);
      if (approveMode === '403') return json({ message: '跨源或无权审批。' }, 403);
      if (approveMode === '401') return json({ message: '请登录账号' }, 401);
    }
    return json({}, 404);
  };

  let app = mountChat('http://127.0.0.1:9090/', fetchImpl);
  try {
    await wait();
    await app.step('.travel-approvals-trigger');
    await app.step(`.travel-approval-row[data-draft-number="${D1}"] .travel-approval-open-btn`, /批准并提交工单/);
    assert.equal(posts.length, 0);

    // Duplicate click sends only 1 POST; lost response preserves exact eventId without auto-retry
    const btn = app.$('.travel-approval-approve-btn');
    btn.click();
    btn.click();
    await wait();
    assert.equal(posts.length, 1);
    assert.deepEqual(Object.keys(posts[0]).sort(), ['digest', 'draftVersion', 'eventId', 'expectedCheckpointVersion']);
    releaseSlow();
    await wait();
    assert.equal(posts.length, 1);
    assert.match(app.$('.travel-approval-action-error').textContent, /连接中断或响应未确认/);
    assert.equal(app.$('.travel-approval-approve-btn').textContent.trim(), '重放本次审批');

    // Explicit replay reuses exact eventId -> 202 pending freeze hides write action
    approveMode = '202';
    await app.step('.travel-approval-approve-btn', /审批已冻结，不会自动重试/);
    assert.equal(posts.length, 2);
    assert.equal(posts[1].eventId, posts[0].eventId);
    assert.equal(app.$('.travel-approval-approve-btn'), null);
    const savedUrl = app.window.location.href;
    assert.match(savedUrl, new RegExp(`approval=${D1}`));
    app.window.close();

    // Reload on frozen pending URL performs read-only GET by number, zero automatic POST
    app = mountChat(savedUrl, fetchImpl);
    await wait();
    assert.equal(posts.length, 2);
    assert.match(app.$('.travel-approvals-pane').textContent, /审批已冻结，不会自动重试/);
    assert.equal(app.$('.travel-approval-approve-btn'), null);

    // Stale 409 refreshes to v3, clears old event, then explicit approve delivers 200 ticket
    detailData = detailOf();
    await app.step('.travel-approval-detail-refresh-btn', /批准并提交工单/);
    approveMode = '409_stale';
    await app.step('.travel-approval-approve-btn', /差旅草稿已有变化/);
    assert.match(app.$('.travel-approvals-pane').textContent, /v3/);
    approveMode = '200';
    await app.step('.travel-approval-approve-btn', /TKT-2026-088/);
    assert.equal(posts.at(-1).draftVersion, 3);
    assert.equal(posts.at(-1).digest, 'b'.repeat(64));
    assert.notEqual(posts.at(-1).eventId, posts.at(-2).eventId);
    assert.equal(app.$('.travel-approval-approve-btn'), null);

    // Authority loss: 404, 403, 401
    for (const [m, check] of [
      ['404', () => assert.equal(app.$('.travel-approval-approve-btn'), null)],
      ['403', () => assert.equal(app.$('.travel-approval-detail-refresh-btn'), null)],
      ['401', () => assert.equal(app.$('#login').hidden, false)],
    ]) {
      detailData = detailOf();
      await app.step('.travel-approvals-trigger');
      await app.step(`.travel-approval-row[data-draft-number="${D1}"] .travel-approval-open-btn`);
      approveMode = m;
      await app.step('.travel-approval-approve-btn');
      check();
    }
  } finally {
    app.window.close();
  }
});
