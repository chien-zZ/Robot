import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CASES, FEATURES, HISTORY_MILESTONES } from '../src/showcase-data.js';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';

const adminBundle = buildSync({
  entryPoints: [fileURLToPath(new URL('../src/app.js', import.meta.url))],
  bundle: true, format: 'esm', write: false,
}).outputFiles[0].text;
const chatBundle = buildSync({
  entryPoints: [fileURLToPath(new URL('../src/chat.js', import.meta.url))],
  bundle: true, format: 'esm', write: false,
}).outputFiles[0].text;

const adminHtml = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const chatHtml = readFileSync(new URL('../chat.html', import.meta.url), 'utf8');
const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { 'Content-Type': 'application/json' },
});
const tick = () => new Promise(resolve => setTimeout(resolve, 25));

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function mountEntry(t, { html, bundle, url, fetchImpl }) {
  const dom = new JSDOM(html, { url, runScripts: 'outside-only' });
  const { window } = dom;
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.setInterval = () => 0;
  let blobSeq = 0;
  window.URL.createObjectURL = () => `blob:http://localhost/blob-${++blobSeq}`;
  window.URL.revokeObjectURL = () => {};
  window.fetch = fetchImpl;
  window.__echoNavigate = () => {};
  window.eval('"use strict";\n' + bundle);
  t.after(() => window.close());
  return { window, document: window.document };
}

function findBtn(document, text) {
  return [...document.querySelectorAll('button')].find(btn => btn.textContent.trim().includes(text));
}

function setField(window, el, value) {
  const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
  el.dispatchEvent(new window.Event('input', { bubbles: true }));
}

test('管理端与对话端在会话检查完成前及鉴权 503 报错时均支持打开公共展示，且保持私有接口受控', async t => {
  const entries = [
    { name: 'admin', html: adminHtml, bundle: adminBundle, url: 'http://127.0.0.1:8080/admin' },
    { name: 'chat', html: chatHtml, bundle: chatBundle, url: 'http://127.0.0.1:9090/' },
  ];
  for (const entry of entries) {
    const pendingMe = deferred();
    const privateCalls = [];
    const { document } = mountEntry(t, {
      ...entry,
      fetchImpl: async url => {
        if (url === '/api/me') return pendingMe.promise;
        if (url === '/api/auth/config') return json({});
        if (url.startsWith('/api/knowledge') || url.startsWith('/api/chat')) privateCalls.push(url);
        return json({}, 404);
      },
    });

    // Immediately before /api/me resolves, fixed header links work
    const header = document.querySelector('#site-header-root .site-header');
    assert.ok(header, `${entry.name}: persistent header renders immediately`);
    assert.equal(document.querySelector('.chat-account-trigger'), null, `${entry.name}: no account trigger while checking`);

    findBtn(document, '功能介绍').click();
    await tick();
    assert.equal(document.querySelectorAll('.feature-card').length, FEATURES.length, `${entry.name}: features open while auth pending`);
    assert.equal(document.querySelector('#tab-features .showcase-tab-count')?.textContent.trim(), String(FEATURES.length));
    assert.equal(document.querySelector('#tab-cases .showcase-tab-count')?.textContent.trim(), String(CASES.length));
    assert.equal(document.querySelector('#tab-history .showcase-tab-count')?.textContent.trim(), String(HISTORY_MILESTONES.length));
    findBtn(document, '返回登录').click();
    await tick();
    assert.equal(document.querySelector('.showcase-surface'), null);

    // Resolve /api/me with 503 auth error -> cases and 修复历史 still open and close cleanly
    pendingMe.resolve(json({ message: '会话服务暂不可用' }, 503));
    await tick();
    assert.match(document.querySelector('#login-title').textContent, /无法验证登录状态/);
    findBtn(document, '对话测试案例').click();
    await tick();
    assert.equal(document.querySelectorAll('.case-rail-item').length, CASES.length, `${entry.name}: audited cases open on auth 503 error`);
    assert.match(document.querySelector('.compare-shot').textContent, /演示截图/);
    findBtn(document, CASES.find(item => item.id === 'C2').title).click();
    await tick();
    assert.match(document.querySelector('.compare-shot img').getAttribute('src'), /^blob:/);
    document.querySelector('#tab-history').click();
    await tick();
    assert.equal(document.querySelectorAll('.history-item').length, HISTORY_MILESTONES.length, `${entry.name}: history opens on auth 503 error`);
    findBtn(document, '返回登录').click();
    await tick();
    assert.match(document.querySelector('#login-title').textContent, /无法验证登录状态/);
    assert.deepEqual(privateCalls, [], `${entry.name}: private endpoints stay gated`);
  }
});

test('查看案例并返回保留登录/注册表单草稿与焦点，且保留对话草稿与焦点', async t => {
  const { window, document } = mountEntry(t, {
    html: adminHtml, bundle: adminBundle, url: 'http://127.0.0.1:8080/',
    fetchImpl: async url => {
      if (url === '/api/me') return json({ message: '请登录账号' }, 401);
      if (url === '/api/auth/config') return json({});
      return json({}, 404);
    },
  });
  await tick();
  document.querySelector('.auth-tab[data-mode="register"]').click();
  await tick();
  const emailInput = document.querySelector('#auth-email');
  const nameInput = document.querySelector('#auth-display-name');
  emailInput.value = 'draft@example.test';
  nameInput.value = '草稿昵称';
  nameInput.focus();
  assert.equal(document.activeElement, nameInput);

  findBtn(document, '对话测试案例').click();
  await tick();
  assert.ok(document.querySelector('.case-stage'));
  findBtn(document, '返回登录').click();
  await tick();
  assert.equal(emailInput.value, 'draft@example.test');
  assert.equal(nameInput.value, '草稿昵称');
  assert.equal(document.activeElement, nameInput, 'focus should return to edited register field');

  // Signed-in chat draft + focus preservation
  const chat = mountEntry(t, {
    html: chatHtml, bundle: chatBundle, url: 'http://127.0.0.1:9090/',
    fetchImpl: async url => {
      if (url === '/api/me') return json({ id: 'u1', email: 'lin@example.test', role: 'user' });
      if (url === '/api/me/profile') return json({ displayName: '林晓', avatarUrl: null });
      if (url === '/api/auth/config') return json({});
      if (url === '/api/chat/threads') return json({ threads: [] });
      return json({}, 404);
    },
  });
  await tick();
  const q = chat.document.querySelector('#question');
  setField(chat.window, q, '未发送的报销咨询草稿');
  q.focus();
  findBtn(chat.document, '功能介绍').click();
  await tick();
  assert.ok(chat.document.querySelector('.feature-card'));
  findBtn(chat.document, '返回对话').click();
  await tick();
  assert.equal(q.value, '未发送的报销咨询草稿');
  assert.equal(chat.document.activeElement, q, 'focus should return to chat composer');
});

test('注册昵称支持 Unicode 码点校验与服务端 422 恢复，并启用官方 hideLogo 选项', async t => {
  const submitted = [];
  let rejectServerOnce = true;
  const { window, document } = mountEntry(t, {
    html: chatHtml, bundle: chatBundle, url: 'http://127.0.0.1:9090/',
    fetchImpl: async (url, init) => {
      if (url === '/api/me') return json({ message: '请登录账号' }, 401);
      if (url === '/api/auth/config') return json({});
      if (url === '/api/register') {
        submitted.push(JSON.parse(init.body));
        if (rejectServerOnce) {
          rejectServerOnce = false;
          return json({ message: '显示名称包含受限字符', field: 'displayName' }, 422);
        }
        return json({ id: 'u9', email: 'nick@example.test', role: 'user' });
      }
      if (url === '/api/login') return json({ id: 'u9', email: 'nick@example.test', role: 'user' });
      if (url === '/api/me/profile') return json({ displayName: '🌟'.repeat(60), avatarUrl: null });
      if (url === '/api/chat/threads') return json({ threads: [] });
      return json({}, 404);
    },
  });
  await tick();
  document.querySelector('.auth-tab[data-mode="register"]').click();
  await tick();
  assert.equal(window.$altcha.defaults.get('hideLogo'), true);
  assert.equal(window.$altcha.defaults.get('hideFooter'), true);

  document.querySelector('#auth-email').value = 'nick@example.test';
  document.querySelector('#auth-code').value = '123456';
  document.querySelector('#auth-password').value = 'Valid-Pass-2026!';
  document.querySelector('#auth-password-confirm').value = 'Valid-Pass-2026!';

  // Blank displayName blocked locally
  document.querySelector('#auth-display-name').value = '   ';
  document.querySelector('#credentials').dispatchEvent(new window.Event('submit', { cancelable: true }));
  assert.match(document.querySelector('#auth-display-name-error').textContent, /请输入昵称/);
  assert.equal(submitted.length, 0);

  // 61 Unicode code points blocked locally
  document.querySelector('#auth-display-name').value = '🌟'.repeat(61);
  document.querySelector('#credentials').dispatchEvent(new window.Event('submit', { cancelable: true }));
  assert.match(document.querySelector('#auth-display-name-error').textContent, /1–60 个字符/);
  assert.equal(submitted.length, 0);

  // Control character blocked locally
  document.querySelector('#auth-display-name').value = '测试\u0007昵称';
  document.querySelector('#credentials').dispatchEvent(new window.Event('submit', { cancelable: true }));
  assert.match(document.querySelector('#auth-display-name-error').textContent, /控制字符/);
  assert.equal(submitted.length, 0);

  // Exactly 60 emoji code points (120 UTF-16 code units) with surrounding whitespace passes local check
  const sixtyEmoji = '🌟'.repeat(60);
  document.querySelector('#auth-display-name').value = `  ${sixtyEmoji}  `;
  document.querySelector('#credentials').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].displayName, sixtyEmoji);
  // First submit got server 422 field=displayName -> preserves form & shows field error
  assert.equal(document.querySelector('#auth-display-name-error').textContent, '显示名称包含受限字符');
  assert.equal(document.querySelector('#auth-email').value, 'nick@example.test');
  assert.equal(document.querySelector('#auth-code').value, '123456');

  // Second submit succeeds and auto-logs in
  document.querySelector('#credentials').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.equal(document.querySelector('#login').hidden, true);
  assert.equal(document.querySelector('.chat-account-name').textContent, sixtyEmoji);
});

test('管理端已登录顶栏支持公共展示、个人资料/头像/改密操作，且切换账号无上一身份残影', async t => {
  let currentUser = { id: 'a1', email: 'admin-a@example.test', role: 'admin' };
  let profileA = { displayName: '管理员甲', avatarUrl: '/api/me/avatar?v=1' };
  let resolveSlowProfileB;
  let profileGets = 0;
  const profilePosts = [];
  const { window, document } = mountEntry(t, {
    html: adminHtml, bundle: adminBundle, url: 'http://127.0.0.1:8080/admin',
    fetchImpl: async (url, init) => {
      if (url === '/api/me') return currentUser ? json(currentUser) : json({ message: '请登录账号' }, 401);
      if (url === '/api/auth/config') return json({ adminUrl: 'http://127.0.0.1:8080/admin' });
      if (url === '/api/knowledge/library') return json({ breadcrumbs: [], folders: [], documents: [], can_write: true });
      if (url === '/api/me/profile' && (!init || !init.method || init.method === 'GET')) {
        profileGets += 1;
        if (currentUser?.id === 'a1') return json(profileA);
        return new Promise(resolve => { resolveSlowProfileB = resolve; });
      }
      if (url === '/api/me/profile' && init?.method === 'POST') {
        const body = JSON.parse(init.body);
        profilePosts.push(body);
        profileA = { ...profileA, displayName: body.displayName };
        return json(profileA);
      }
      if (url === '/api/me/password' && init?.method === 'POST') {
        currentUser = null;
        return json({ ok: true });
      }
      if (url === '/api/logout') {
        currentUser = null;
        return json({ ok: true });
      }
      if (url === '/api/login' && init?.method === 'POST') {
        const { email } = JSON.parse(init.body);
        currentUser = { id: 'a2', email, role: 'admin' };
        return json(currentUser);
      }
      return json({}, 404);
    },
  });
  await tick();
  assert.equal(document.querySelector('#shell').hidden, false);
  assert.equal(document.querySelector('.chat-account-name').textContent, '管理员甲');
  assert.equal(document.querySelector('.chat-account-avatar img').getAttribute('src'), '/api/me/avatar?v=1');

  // Signed-in admin showcase opens and returns to 管理台
  findBtn(document, '功能介绍').click();
  await tick();
  assert.equal(document.querySelectorAll('.feature-card').length, FEATURES.length);
  findBtn(document, '返回管理台').click();
  await tick();
  assert.equal(document.querySelector('.showcase-surface'), null);

  // Edit displayName on admin
  document.querySelector('.chat-account-trigger').click();
  await tick();
  [...document.querySelectorAll('.account-dropdown-item')].find(el => el.textContent.includes('个人资料')).click();
  await tick();
  setField(window, document.querySelector('#profile-display-name'), '陈明');
  document.querySelector('.account-modal-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await tick();
  assert.deepEqual(profilePosts, [{ displayName: '陈明' }]);
  assert.equal(document.querySelector('.chat-account-name').textContent, '陈明');

  // Change password -> returns to login with prefilled email and clears account header immediately
  document.querySelector('.chat-account-trigger').click();
  await tick();
  [...document.querySelectorAll('.account-dropdown-item')].find(el => el.textContent.includes('修改密码')).click();
  await tick();
  setField(window, document.querySelector('#account-current-password'), 'old-pass-123!');
  setField(window, document.querySelector('#account-new-password'), 'NewAdmin-2026!');
  setField(window, document.querySelector('#account-confirm-password'), 'NewAdmin-2026!');
  document.querySelector('.account-modal-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await tick();
  assert.equal(document.querySelector('#login').hidden, false);
  assert.equal(document.querySelector('.chat-account-trigger'), null, 'account header cleared immediately on logout/pw change');
  assert.equal(document.querySelector('#auth-email').value, 'admin-a@example.test');

  // Sign in as legacy unnamed admin B while /api/me/profile is pending -> must NEVER flash A's name or avatar
  document.querySelector('#auth-email').value = 'legacy-admin@example.test';
  document.querySelector('#auth-password').value = 'legacy-pw-123!';
  document.querySelector('#credentials').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.equal(document.querySelector('.chat-account-name').textContent, 'legacy-admin@example.test');
  assert.equal(document.querySelector('.chat-account-avatar img'), null, 'must not retain previous user avatar');

  // Resolve B's profile as legacy unnamed (backend returns email)
  assert.ok(profileGets >= 2);
  resolveSlowProfileB(json({ displayName: 'legacy-admin@example.test', avatarUrl: null }));
  await tick();
  assert.equal(document.querySelector('.chat-account-name').textContent, 'legacy-admin@example.test');
});

test('公开展示可逐项跳转并核对对话、图片和时间，不对访客显示内部编号', async t => {
  const { document } = mountEntry(t, {
    html: chatHtml,
    bundle: chatBundle,
    url: 'http://127.0.0.1:9090/',
    fetchImpl: async () => json({}, 401),
  });
  const checkLabels = () => {
    const surface = document.querySelector('.showcase-surface');
    assert.doesNotMatch(surface.textContent, /\bC\d+\b/);
    for (const el of surface.querySelectorAll('[aria-label], [alt]')) {
      assert.doesNotMatch(el.getAttribute('aria-label') || el.alt, /\bC\d+\b/);
    }
  };
  findBtn(document, '功能介绍').click();
  await tick();
  checkLabels();
  for (const item of CASES.slice(0, 4)) {
    const index = FEATURES.findIndex(feature => feature.jumpCaseId === item.id);
    document.querySelectorAll('.feature-card')[index].querySelector('.showcase-inline-link').click();
    await tick();
    const detail = document.querySelector('.case-stage');
    assert.equal(detail.querySelector('h3').textContent, item.title);
    assert.match(detail.textContent, /预期表现.*实际表现.*追问：.*示例回复：.*演示截图/s);
    assert.equal(detail.querySelector('img').alt, item.evidenceSheet.media.caption);
    checkLabels();
    document.querySelector('#tab-features').click();
    await tick();
  }
  document.querySelector('#tab-history').click();
  await tick();
  checkLabels();
  const dates = [...document.querySelectorAll('.history-date')].map(time => time.dateTime);
  assert.equal(dates[0], '2026-12-30T12:44+08:00');
  assert.ok(dates.includes('2026-12-27T10:01:02+08:00'));
  assert.ok(dates.includes('2026-12-28'));
  assert.deepEqual(dates, [...dates].sort().reverse());
});
