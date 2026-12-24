import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';

export const PASS_CODE = 'RP-12345678-90ABCDEF-12345678-90ABCDEF';
export const PASS_CODE_LOWER = 'rp1234567890abcdef1234567890abcdef';
export const adminHtml = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
export const chatHtml = readFileSync(new URL('../chat.html', import.meta.url), 'utf8');

let cachedAdminBundle = null;
let cachedChatBundle = null;

export function getAdminBundle() {
  if (!cachedAdminBundle) {
    cachedAdminBundle = buildSync({
      entryPoints: [fileURLToPath(new URL('../src/app.js', import.meta.url))],
      bundle: true, format: 'esm', write: false,
    }).outputFiles[0].text;
  }
  return cachedAdminBundle;
}

export function getChatBundle() {
  if (!cachedChatBundle) {
    cachedChatBundle = buildSync({
      entryPoints: [fileURLToPath(new URL('../src/chat.js', import.meta.url))],
      bundle: true, format: 'esm', write: false,
    }).outputFiles[0].text;
  }
  return cachedChatBundle;
}

export const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8' },
});

export const tick = (ms = 25) => new Promise(resolve => setTimeout(resolve, ms));

export function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

export function stubDialogs(document) {
  for (const dialog of document.querySelectorAll('dialog')) {
    if (dialog.showModal) continue;
    dialog.showModal = () => dialog.setAttribute('open', '');
    dialog.close = () => {
      if (!dialog.hasAttribute('open')) return;
      dialog.removeAttribute('open');
      dialog.dispatchEvent(new document.defaultView.Event('close'));
    };
  }
}

export function mountEntry(t, { html, bundle, url, fetchImpl, disableIntervals = true }) {
  const dom = new JSDOM(html, { url, runScripts: 'outside-only' });
  const { window } = dom;
  const navigated = [];
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  if (disableIntervals) window.setInterval = () => 0;
  window.fetch = fetchImpl;
  window.__echoNavigate = href => navigated.push(href);
  window.eval('"use strict";\n' + bundle);
  t.after(() => dom.window.close());
  return { window, document: window.document, navigated };
}

export function setTextInput(window, el, value) {
  const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
  el.dispatchEvent(new window.Event('input', { bubbles: true }));
}

export function makePass(overrides = {}) {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    name: '林面试',
    note: '二面演示',
    role: 'user',
    activation: 'first_login',
    revision: 1,
    maskedCode: 'RP-••••-…-CDEF',
    status: 'active',
    hours: 24,
    createdAt: '2026-12-20T08:00:00Z',
    activationDeadline: '2026-12-27T08:00:00Z',
    activatedAt: '2026-12-20T09:00:00Z',
    expiresAt: '2026-12-21T09:00:00Z',
    revokedAt: null,
    deletedAt: null,
    issuerEmail: 'admin@example.test',
    ...overrides,
  };
}

export function makeDetail(pass, overrides = {}) {
  return {
    pass,
    events: [
      {
        id: 'ev-2', kind: 'login', occurredAt: '2026-12-20T09:05:00Z',
        actorEmail: null, sessionId: 'sess-1', detail: {}, device: 'Chrome/130', ip: '127.0.0.1',
      },
      {
        id: 'ev-1', kind: 'issued', occurredAt: '2026-12-20T08:00:00Z',
        actorEmail: 'admin@example.test', sessionId: null, detail: { activation: 'first_login', hours: 24 }, device: null, ip: null,
      },
    ],
    nextOffset: null,
    sessions: {
      total: 2, active: 1,
      lastLoginAt: '2026-12-20T09:05:00Z', lastActiveAt: '2026-12-20T09:15:00Z', lastExitAt: '2026-12-20T09:02:00Z',
    },
    usage: {
      chat: { threads: 2, requests: 5, completed: 4, tracedAttempts: 5 },
      modelAttempts: 6,
      localToolDispatches: 3,
      externalToolAttempts: 0,
      tokens: {
        input_tokens: { total: 1200, measured: 6 },
        output_tokens: { total: 450, measured: 6 },
        total_tokens: { total: 1650, measured: 6 },
      },
      estimatedCostCny: { min: 0.012, max: 0.018, measured: 6 },
      knowledge: { retrieval: 2, validation: 2 },
    },
    ...overrides,
  };
}

function applyPassMutation(state, id, action, body) {
  const target = state.passes.find(p => p.id === id);
  if (action === 'reveal') {
    return json({ code: PASS_CODE, shareText: `请在登录页手动输入临时通行证 ${PASS_CODE}。` });
  }
  if (action === 'extend' && state.failStaleOnce) {
    state.failStaleOnce = false;
    target.revision += 1;
    return json({ message: '通行证状态已变化，请刷新后重试。', code: 'TEMPORARY_ACCESS_STALE' }, 409);
  }
  if (action === 'extend') {
    target.hours += body.hours;
    target.revision += 1;
    target.expiresAt = '2026-12-22T15:00:00Z';
  } else if (action === 'reactivate') {
    target.status = 'active';
    target.hours = body.hours;
    target.revision += 1;
    target.expiresAt = '2026-12-23T10:00:00Z';
  } else if (action === 'revoke') {
    target.status = 'revoked';
    target.revision += 1;
  } else if (action === 'reissue') {
    target.status = 'active';
    target.maskedCode = 'RP-••••-…-NEW1';
    target.revision += 1;
  } else if (action === 'delete') {
    state.passes = state.passes.filter(p => p.id !== id);
    return json({ pass: { ...target, status: 'deleted' } });
  }
  return json({ pass: { ...target } });
}

export function createAdminPassApiMock(initialPasses) {
  const state = { passes: [...initialPasses], calls: [], failStaleOnce: true };
  const fetchImpl = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    state.calls.push([init?.method || 'GET', url, body]);
    if (url === '/api/me') return json({ id: 'a1', email: 'admin@example.test', role: 'admin' });
    if (url === '/api/auth/config') {
      return json({
        adminUrl: 'http://127.0.0.1:8080/admin?leak=1#frag',
        chatUrl: 'http://127.0.0.1:9090/?from=admin#hash',
      });
    }
    if (url === '/api/me/profile') return json({ displayName: '正式管理员', avatarUrl: null });
    if (url.startsWith('/api/admin/passes?')) {
      const u = new URL(url, 'http://localhost');
      const q = (u.searchParams.get('q') || '').toLowerCase();
      const role = u.searchParams.get('role') || '';
      const status = u.searchParams.get('status') || '';
      const filtered = state.passes.filter(p => (
        (!q || p.name.toLowerCase().includes(q) || p.maskedCode.toLowerCase().includes(q))
        && (!role || p.role === role) && (!status || p.status === status)
      ));
      return json({ passes: filtered, nextOffset: null });
    }
    if (url === '/api/admin/passes' && init?.method === 'POST') {
      const created = makePass({
        id: '33333333-3333-4333-8333-333333333333',
        name: body.name, note: body.note || '', role: body.role, hours: body.hours,
        activation: body.activation, status: body.activation === 'immediate' ? 'active' : 'pending',
        maskedCode: 'RP-••••-…-ABCD',
        activatedAt: body.activation === 'immediate' ? '2026-12-21T10:00:00Z' : null,
        expiresAt: body.activation === 'immediate' ? '2026-12-22T10:00:00Z' : null,
      });
      state.passes = [created, ...state.passes];
      return json({ pass: created });
    }
    const actionMatch = /^\/api\/admin\/passes\/([^/]+)\/(reveal|extend|reactivate|revoke|reissue|delete)$/.exec(url);
    if (actionMatch && init?.method === 'POST') {
      return applyPassMutation(state, actionMatch[1], actionMatch[2], body);
    }
    const detailMatch = /^\/api\/admin\/passes\/([^/?]+)/.exec(url);
    if (detailMatch) {
      const found = state.passes.find(p => p.id === detailMatch[1]);
      return found ? json(makeDetail(found)) : json({ message: '未找到通行证。' }, 404);
    }
    return json({ message: 'unexpected ' + url }, 404);
  };
  return { state, fetchImpl };
}
