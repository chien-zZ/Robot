import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import { PASSWORD_RULE, validPassword } from '../src/auth.js';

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
const tick = () => new Promise(resolve => setTimeout(resolve, 20));

function mountPage(t, { html, bundle, url, fetchImpl }) {
  const dom = new JSDOM(html, { url, runScripts: 'outside-only' });
  const { window } = dom;
  const navigated = [];
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.fetch = fetchImpl;
  window.__echoNavigate = href => navigated.push(href);
  window.eval('"use strict";\n' + bundle);
  t.after(() => dom.window.close());
  return { window, document: window.document, navigated };
}

test('管理端入口支持邮箱密码登录、401 报错重试、登录后进入对话，以及已登录 /admin 与退出登录', async t => {
  let loginCalls = 0;
  let logoutCalls = 0;
  let knowledgeCalls = 0;
  const { window, document, navigated } = mountPage(t, {
    html: adminHtml, bundle: adminBundle, url: 'http://127.0.0.1:8080/',
    fetchImpl: async (url, init) => {
      if (url === '/api/me') return json({ message: '请登录账号' }, 401);
      if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/', adminUrl: 'http://127.0.0.1:8080/admin' });
      if (url === '/api/login') {
        loginCalls++;
        const body = JSON.parse(init.body);
        if (loginCalls === 1) return json({ message: '邮箱或密码错误' }, 401);
        assert.deepEqual(body, { email: 'admin@example.test', password: 'admin-password-15-chars' });
        return json({ id: 'a1', email: 'admin@example.test', role: 'admin' });
      }
      if (url === '/api/knowledge/library') {
        knowledgeCalls++;
        return json({ breadcrumbs: [], folders: [], documents: [], can_write: true });
      }
      if (url === '/api/me/profile') return json({ displayName: 'admin@example.test', avatarUrl: null });
      return json({}, 404);
    },
  });
  await tick();
  assert.equal(document.querySelector('#login').hidden, false);
  assert.equal(document.querySelector('#shell').hidden, true);

  document.querySelector('#auth-email').value = 'bad-email';
  document.querySelector('#credentials').dispatchEvent(new window.Event('submit', { cancelable: true }));
  assert.match(document.querySelector('#auth-email-error').textContent, /电子邮箱/);
  assert.equal(document.querySelector('#auth-email').getAttribute('aria-invalid'), 'true');

  document.querySelector('#auth-email').value = 'admin@example.test';
  document.querySelector('#auth-password').value = 'wrong';
  document.querySelector('#credentials').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.match(document.querySelector('#login-error').textContent, /邮箱或密码错误/);

  document.querySelector('#auth-password').value = 'admin-password-15-chars';
  document.querySelector('#credentials').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.deepEqual(navigated, ['http://127.0.0.1:9090/']);
  assert.equal(document.querySelector('#shell').hidden, true);
  assert.equal(knowledgeCalls, 0);

  // Authenticated regular admin opening /admin enters console and can log out
  const consolePage = mountPage(t, {
    html: adminHtml, bundle: adminBundle, url: 'http://127.0.0.1:8080/admin',
    fetchImpl: async url => {
      if (url === '/api/me') return json({ id: 'a1', email: 'admin@example.test', role: 'admin' });
      if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/', adminUrl: 'http://127.0.0.1:8080/admin' });
      if (url === '/api/knowledge/library') return json({ breadcrumbs: [], folders: [], documents: [], can_write: true });
      if (url === '/api/me/profile') return json({ displayName: 'admin@example.test', avatarUrl: null });
      if (url === '/api/logout') {
        logoutCalls++;
        return json({ ok: true });
      }
      return json({}, 404);
    },
  });
  await tick();
  assert.equal(consolePage.window.location.pathname, '/admin');
  assert.equal(consolePage.document.querySelector('#shell').hidden, false);
  assert.equal(consolePage.document.querySelector('.chat-account-name').textContent, 'admin@example.test');

  consolePage.document.querySelector('.chat-account-trigger').click();
  await tick();
  const logoutItem = [...consolePage.document.querySelectorAll('.account-dropdown-item')].find(el => el.textContent.includes('退出登录'));
  assert.ok(logoutItem, 'admin header account menu should include 退出登录');
  logoutItem.click();
  await tick();
  assert.equal(logoutCalls, 1);
  assert.equal(consolePage.window.location.pathname, '/');
  assert.equal(consolePage.document.querySelector('#shell').hidden, true);
  assert.match(consolePage.document.querySelector('#auth-status').textContent, /已退出登录/);
});

test('注册发送验证码、自动登录跳转对话，以及自动登录失败回退登录页预填邮箱', async t => {
  let failAutoLogin = true;
  const requests = [];
  const { window, document, navigated } = mountPage(t, {
    html: adminHtml, bundle: adminBundle, url: 'http://127.0.0.1:8080/',
    fetchImpl: async (url, init) => {
      requests.push([url, init?.body ? JSON.parse(init.body) : null]);
      if (url === '/api/me') return json({ message: '请登录账号' }, 401);
      if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
      if (url === '/api/register/code') return json({ ok: true });
      if (url === '/api/register') return json({ id: 'u1', email: 'new@example.test', role: 'user' });
      if (url === '/api/login') {
        if (failAutoLogin) return json({ message: '服务暂不可用' }, 503);
        return json({ id: 'u1', email: 'new@example.test', role: 'user' });
      }
      return json({}, 404);
    },
  });
  await tick();
  assert.equal(document.querySelector('altcha-widget'), null);
  document.querySelector('.auth-tab[data-mode="register"]').click();
  await tick();
  const widget = document.querySelector('altcha-widget');
  assert.ok(widget);
  assert.equal(widget.getAttribute('challenge'), '/api/register/challenge');
  assert.equal(widget.getAttribute('language'), 'zh-cn');
  assert.match(widget.textContent, /我不是机器人/);
  assert.equal(window.$altcha.algorithms.has('PBKDF2/SHA-256'), true);
  assert.equal(window.$altcha.defaults.get('hideLogo'), true);
  assert.equal(window.$altcha.defaults.get('hideFooter'), true);
  let resetCalls = 0;
  const origReset = widget.reset.bind(widget);
  Object.defineProperty(widget, 'reset', { value: (...args) => { resetCalls++; return origReset(...args); }, configurable: true });

  document.querySelector('#auth-email').value = 'new@example.test';
  document.querySelector('#send-code').click();
  await tick();
  assert.match(document.querySelector('#auth-altcha-error').textContent, /人机验证/);
  assert.equal(requests.some(([u]) => u === '/api/register/code'), false);

  widget.dispatchEvent(new window.CustomEvent('verified', { detail: { payload: 'proof-token-1' } }));
  assert.equal(document.querySelector('#auth-altcha-error').textContent, '');
  document.querySelector('#send-code').click();
  await tick();
  assert.equal(resetCalls, 1);
  assert.ok(requests.some(([u, b]) => u === '/api/register/code' && b.email === 'new@example.test' && b.altcha === 'proof-token-1'));
  assert.match(document.querySelector('#auth-status').textContent, /验证码已发送/);
  assert.equal(document.querySelector('#send-code').disabled, true);
  assert.equal(document.querySelector('#auth-email').value, 'new@example.test');

  document.querySelector('#auth-display-name').value = '  林晓  ';
  document.querySelector('#auth-code').value = '123456';
  document.querySelector('#auth-password').value = 'short';
  document.querySelector('#auth-password-confirm').value = 'short';
  document.querySelector('#credentials').dispatchEvent(new window.Event('submit', { cancelable: true }));
  assert.equal(document.querySelector('#auth-password-error').textContent, PASSWORD_RULE);

  document.querySelector('#auth-password').value = 'Valid-Pass-2026!';
  document.querySelector('#auth-password-confirm').value = 'Valid-Pass-2026!';
  document.querySelector('#credentials').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.equal(document.querySelector('.auth-tab[data-mode="login"]').getAttribute('aria-selected'), 'true');
  assert.equal(document.querySelector('#auth-email').value, 'new@example.test');
  assert.match(document.querySelector('#login-error').textContent, /自动登录失败/);
  assert.equal(document.querySelector('#auth-password').type, 'password');

  failAutoLogin = false;
  document.querySelector('#auth-password').value = 'Valid-Pass-2026!';
  document.querySelector('#credentials').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.deepEqual(navigated, ['http://127.0.0.1:9090/']);
  const regReq = requests.find(([u]) => u === '/api/register');
  assert.ok(regReq);
  assert.deepEqual(regReq[1], { email: 'new@example.test', displayName: '林晓', code: '123456', password: 'Valid-Pass-2026!' });
});

test('/admin 对普通账号拒绝访问且不请求管理接口，对服务端故障提供重试', async t => {
  let meAttempts = 0;
  let adminApiCalls = 0;
  const { document } = mountPage(t, {
    html: adminHtml, bundle: adminBundle, url: 'http://127.0.0.1:8080/admin',
    fetchImpl: async url => {
      if (url === '/api/knowledge/library') {
        adminApiCalls++;
        return json({ breadcrumbs: [], folders: [], documents: [], can_write: true });
      }
      if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
      if (url === '/api/me') {
        meAttempts++;
        if (meAttempts === 1) return json({ message: '后台暂不可用' }, 503);
        if (meAttempts === 2) return json({ id: 'u1', email: 'member@example.test', role: 'user' });
        return json({ id: 'a1', email: 'admin@example.test', role: 'admin' });
      }
      return json({}, 404);
    },
  });
  await tick();
  assert.match(document.querySelector('#login-title').textContent, /无法验证登录状态/);
  assert.equal(adminApiCalls, 0);

  document.querySelector('#login button').click();
  await tick();
  assert.match(document.querySelector('#login-title').textContent, /无权访问管理台/);
  assert.equal(document.querySelector('#shell').hidden, true);
  assert.equal(adminApiCalls, 0);
  assert.equal(document.querySelector('#login a').href, 'http://127.0.0.1:9090/');

  const recheck = [...document.querySelectorAll('#login button')].find(b => b.textContent === '重新检查权限');
  recheck.click();
  await tick();
  assert.equal(document.querySelector('#shell').hidden, false);
  assert.equal(adminApiCalls, 1);
});

test('对话端：未登录展示登录注册并停止轮询，已登录管理员留在对话，退出后回到登录页', async t => {
  let chatPolls = 0;
  let meRole = null;
  let logoutCalls = 0;
  const { window, document } = mountPage(t, {
    html: chatHtml, bundle: chatBundle, url: 'http://127.0.0.1:9090/',
    fetchImpl: async (url, init) => {
      if (url === '/api/me') {
        return meRole ? json({ id: 'a1', email: 'admin@example.test', role: meRole }) : json({ message: '请登录账号' }, 401);
      }
      if (url === '/api/auth/config') return json({});
      if (url === '/api/login') {
        meRole = 'user';
        return json({ id: 'u1', email: 'member@example.test', role: 'user' });
      }
      if (url === '/api/logout') {
        logoutCalls++;
        meRole = null;
        return json({ ok: true });
      }
      if (url === '/api/chat' && !init) {
        chatPolls++;
        return json({ reminders: [] });
      }
      if (url === '/api/chat/threads') return json({ threads: [] });
      if (url === '/api/me/profile') return json({ displayName: null, avatarUrl: null });
      return json({}, 404);
    },
  });
  await tick();
  assert.equal(document.querySelector('#login').hidden, false);
  assert.equal(document.querySelector('main.chat').hidden, true);
  assert.equal(chatPolls, 0);

  document.querySelector('#auth-email').value = 'member@example.test';
  document.querySelector('#auth-password').value = 'member-password-15';
  document.querySelector('#credentials').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick();
  assert.equal(document.querySelector('#login').hidden, true);
  assert.equal(document.querySelector('main.chat').hidden, false);
  assert.equal(document.querySelector('.chat-account-name').textContent, 'member@example.test');

  document.querySelector('.chat-account-trigger').click();
  await tick();
  const logoutItem = [...document.querySelectorAll('.account-dropdown-item')].find(el => el.textContent.includes('退出登录'));
  assert.ok(logoutItem, 'account menu should include 退出登录');
  logoutItem.click();
  await tick();
  assert.equal(logoutCalls, 1);
  assert.equal(document.querySelector('#login').hidden, false);
  assert.equal(document.querySelector('main.chat').hidden, true);

  // Authenticated admin visiting chat origin stays in chat
  meRole = 'admin';
  const adminChat = mountPage(t, {
    html: chatHtml, bundle: chatBundle, url: 'http://127.0.0.1:9090/',
    fetchImpl: async url => {
      if (url === '/api/me') return json({ id: 'a1', email: 'admin@example.test', role: 'admin' });
      if (url === '/api/auth/config') return json({ adminUrl: 'http://127.0.0.1:8080/admin' });
      if (url === '/api/chat/threads') return json({ threads: [] });
      if (url === '/api/me/profile') return json({ displayName: null, avatarUrl: null });
      return json({}, 404);
    },
  });
  await tick();
  assert.equal(adminChat.document.querySelector('main.chat').hidden, false);
  assert.deepEqual(adminChat.navigated, []);
});

test('对话端注册页挂载 ALTCHA、失败时清空并重置一次性凭证且保留表单输入', async t => {
  let codeAttempt = 0;
  const sentProofs = [];
  const { window, document } = mountPage(t, {
    html: chatHtml, bundle: chatBundle, url: 'http://127.0.0.1:9090/',
    fetchImpl: async (url, init) => {
      if (url === '/api/me') return json({ message: '请登录账号' }, 401);
      if (url === '/api/auth/config') return json({});
      if (url === '/api/register/code') {
        codeAttempt++;
        sentProofs.push(JSON.parse(init.body));
        if (codeAttempt === 1) return json({ message: '请重新完成人机验证', field: 'altcha' }, 422);
        if (codeAttempt === 2) return json({ message: '暂时无法发送验证码，请稍后重试' }, 503);
        return json({ ok: true });
      }
      return json({}, 404);
    },
  });
  await tick();
  assert.equal(document.querySelector('altcha-widget'), null);
  document.querySelector('.auth-tab[data-mode="register"]').click();
  await tick();
  const widget = document.querySelector('altcha-widget');
  assert.ok(widget);
  assert.equal(widget.getAttribute('challenge'), '/api/register/challenge');
  assert.match(widget.textContent, /我不是机器人/);
  let resets = 0;
  const origReset = widget.reset.bind(widget);
  Object.defineProperty(widget, 'reset', { value: (...args) => { resets++; return origReset(...args); }, configurable: true });

  document.querySelector('#auth-email').value = 'chat-user@example.test';
  document.querySelector('#auth-code').value = '654321';
  document.querySelector('#auth-password').value = 'keep-my-password-15';

  widget.dispatchEvent(new window.CustomEvent('verified', { detail: { payload: 'stale-proof' } }));
  widget.dispatchEvent(new window.CustomEvent('expired'));
  assert.equal(resets, 1);
  assert.match(document.querySelector('#auth-altcha-error').textContent, /已过期/);
  document.querySelector('#send-code').click();
  await tick();
  assert.equal(sentProofs.length, 0);
  assert.match(document.querySelector('#auth-altcha-error').textContent, /人机验证/);

  widget.dispatchEvent(new window.CustomEvent('verified', { detail: { payload: 'proof-422' } }));
  document.querySelector('#send-code').click();
  await tick();
  assert.equal(resets, 2);
  assert.match(document.querySelector('#auth-altcha-error').textContent, /请重新完成人机验证/);
  assert.equal(document.querySelector('#auth-email').value, 'chat-user@example.test');
  assert.equal(document.querySelector('#auth-code').value, '654321');
  assert.equal(document.querySelector('#auth-password').value, 'keep-my-password-15');

  // Reusing consumed proof without re-verifying must be blocked locally
  document.querySelector('#send-code').click();
  await tick();
  assert.equal(sentProofs.length, 1);

  widget.dispatchEvent(new window.CustomEvent('verified', { detail: { payload: 'proof-503' } }));
  document.querySelector('#send-code').click();
  await tick();
  assert.equal(resets, 3);
  assert.match(document.querySelector('#auth-code-error').textContent, /暂时无法发送验证码/);
  assert.equal(document.querySelector('#auth-email').value, 'chat-user@example.test');

  widget.dispatchEvent(new window.CustomEvent('verified', { detail: { payload: 'proof-ok' } }));
  document.querySelector('#send-code').click();
  await tick();
  assert.equal(resets, 4);
  assert.deepEqual(sentProofs.map(p => p.altcha), ['proof-422', 'proof-503', 'proof-ok']);
  assert.equal(document.querySelector('#send-code').disabled, true);
});

test('开发服务放行 /api/register/challenge 并提供同源 /altcha-worker.js', () => {
  const devSource = readFileSync(new URL('../dev.mjs', import.meta.url), 'utf8');
  assert.match(devSource, /['"]\/api\/register\/challenge['"]/);
  assert.match(devSource, /['"]\/altcha-worker\.js['"]/);
});

test('注册密码校验覆盖长度边界、三类字符必选及禁止空白、中文、全角与表情', () => {
  assert.equal(PASSWORD_RULE, '密码须为 8–20 位，包含英文字母、数字和英文标点，不能含空格。');
  assert.doesNotMatch(PASSWORD_RULE, /ASCII/i);
  for (const password of [
    'abcdef1!', 'ABCDEF1@', 'A1!~_+?=', 'Pass#2026!_~', 'Console-Admin-2026!A', 'a9`[]\\;:',
  ]) {
    assert.equal(validPassword(password), true, password);
  }
  for (const password of [
    null, undefined, 12345678, '', 'Abcde1!', 'Console-Admin-2026!AB',
    'abcdefg8', 'ABCDEFG8', 'Abcdef12',
    'Abcdefgh!', 'Abcdefgh', '12345678!', '12345678', '!@#$%^&*',
    'Abcdef1! ', 'Abc def1!', 'Abcdef1!\t', 'Abcdef1!\n', 'Abcdef1!\r',
    'Abcdef1!\0', 'Abcdef1!\x7f', 'Abcdef1!\ud800',
    'ébcdef1!', 'Abcdef1！', 'Abcdef1１', '密码Abc12!', 'Abcdef1!💡',
  ]) {
    assert.equal(validPassword(password), false, JSON.stringify(password));
  }
});

test('管理端与对话端注册页展示通俗中文提示、双密码确认、实时清错且不向接口提交确认字段', async t => {
  const cases = [
    { name: 'admin', html: adminHtml, bundle: adminBundle, url: 'http://127.0.0.1:8080/', validPass: 'Console-Admin-2026!A' },
    { name: 'chat', html: chatHtml, bundle: chatBundle, url: 'http://127.0.0.1:9090/', validPass: 'Member8!' },
  ];
  for (const entry of cases) {
    const registered = [];
    const { window, document } = mountPage(t, {
      html: entry.html, bundle: entry.bundle, url: entry.url,
      fetchImpl: async (url, init) => {
        if (url === '/api/me') return json({ message: '请登录账号' }, 401);
        if (url === '/api/auth/config') return json({});
        if (url === '/api/register') {
          registered.push(JSON.parse(init.body));
          return json({ id: 'u1', email: 'policy@example.test', role: 'user' });
        }
        if (url === '/api/login') return json({ id: 'u1', email: 'policy@example.test', role: 'user' });
        if (url === '/api/chat/history') return json({ history: [] });
        if (url === '/api/chat') return json({ reminders: [] });
        return json({}, 404);
      },
    });
    await tick();
    assert.equal(document.querySelector('#auth-password').placeholder, '请输入密码', entry.name);
    assert.equal(document.querySelector('#auth-password').autocomplete, 'current-password', entry.name);
    assert.equal(document.querySelector('#auth-password-hint').hidden, true, entry.name);
    assert.equal(document.querySelector('#auth-password-confirm').closest('.login-field').hidden, true, entry.name);

    document.querySelector('.auth-tab[data-mode="register"]').click();
    await tick();
    const passwordInput = document.querySelector('#auth-password');
    const confirmInput = document.querySelector('#auth-password-confirm');
    const hint = document.querySelector('#auth-password-hint');
    const errorEl = document.querySelector('#auth-password-error');
    const confirmErrorEl = document.querySelector('#auth-password-confirm-error');
    assert.equal(document.querySelector('#auth-password-label').textContent, '设置密码', entry.name);
    assert.equal(document.querySelector('#auth-password-confirm-label').textContent, '再次输入密码', entry.name);
    assert.equal(confirmInput.closest('.login-field').hidden, false, entry.name);
    assert.equal(passwordInput.autocomplete, 'new-password', entry.name);
    assert.equal(confirmInput.autocomplete, 'new-password', entry.name);
    assert.equal(hint.hidden, false, entry.name);
    assert.doesNotMatch(document.querySelector('#login').textContent, /ASCII/i, entry.name);
    assert.match(hint.textContent, /8–20 位.*英文字母.*数字.*英文标点.*空格/);
    assert.equal(passwordInput.placeholder, '8–20 位，含字母、数字和英文标点', entry.name);
    assert.equal(confirmInput.placeholder, '请再次输入密码', entry.name);

    document.querySelector('#auth-email').value = 'policy@example.test';
    document.querySelector('#auth-display-name').value = '政策测试员';
    document.querySelector('#auth-code').value = '246810';

    // Empty password and empty confirmation feedback
    passwordInput.value = '';
    confirmInput.value = '';
    document.querySelector('#credentials').dispatchEvent(new window.Event('submit', { cancelable: true }));
    assert.equal(errorEl.textContent, '请设置密码', entry.name);
    assert.equal(confirmErrorEl.textContent, '请再次输入密码', entry.name);
    assert.equal(passwordInput.getAttribute('aria-invalid'), 'true');
    assert.equal(confirmInput.getAttribute('aria-invalid'), 'true');

    // Invalid composition cases (including missing English punctuation)
    for (const invalidPass of ['abcdef7', 'abcdefg8', 'Console-Admin-2026!AB', 'Abcdefgh!', '12345678!', 'Abcdef1! ', '密码Abc12!', 'Abcdef1！', 'Abcdef1!💡']) {
      passwordInput.value = invalidPass;
      confirmInput.value = invalidPass;
      document.querySelector('#credentials').dispatchEvent(new window.Event('submit', { cancelable: true }));
      assert.equal(errorEl.textContent, PASSWORD_RULE, `${entry.name}: ${JSON.stringify(invalidPass)}`);
      assert.equal(passwordInput.getAttribute('aria-invalid'), 'true');
      assert.equal(confirmErrorEl.textContent, '', `${entry.name}: ${JSON.stringify(invalidPass)}`);
      assert.equal(document.querySelector('#auth-email').value, 'policy@example.test');
      assert.equal(document.querySelector('#auth-code').value, '246810');
    }

    // Valid primary password with empty confirmation
    passwordInput.value = entry.validPass;
    confirmInput.value = '';
    document.querySelector('#credentials').dispatchEvent(new window.Event('submit', { cancelable: true }));
    assert.equal(errorEl.textContent, '', entry.name);
    assert.equal(confirmErrorEl.textContent, '请再次输入密码', entry.name);

    // Mismatch confirmation (exact equality, no trim)
    confirmInput.value = entry.validPass + ' ';
    document.querySelector('#credentials').dispatchEvent(new window.Event('submit', { cancelable: true }));
    assert.equal(confirmErrorEl.textContent, '两次输入的密码不一致', entry.name);
    assert.equal(confirmInput.getAttribute('aria-invalid'), 'true');

    // Editing primary password clears stale mismatch error on confirmation field
    passwordInput.value = entry.validPass;
    passwordInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    assert.equal(confirmErrorEl.textContent, '', entry.name);
    assert.equal(confirmInput.getAttribute('aria-invalid'), 'false');

    // Trigger mismatch again, then clear by editing confirmation field
    confirmInput.value = 'Different8!';
    document.querySelector('#credentials').dispatchEvent(new window.Event('submit', { cancelable: true }));
    assert.equal(confirmErrorEl.textContent, '两次输入的密码不一致', entry.name);
    confirmInput.value = entry.validPass;
    confirmInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    assert.equal(confirmErrorEl.textContent, '', entry.name);
    assert.equal(confirmInput.getAttribute('aria-invalid'), 'false');
    assert.equal(registered.length, 0, entry.name);

    // Exact match submits strictly { email, displayName, code, password }
    document.querySelector('#credentials').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    assert.deepEqual(registered, [{ email: 'policy@example.test', displayName: '政策测试员', code: '246810', password: entry.validPass }]);
    assert.deepEqual(Object.keys(registered[0]).sort(), ['code', 'displayName', 'email', 'password']);
  }
});

test('管理端与对话端密码显隐切换相互独立、键盘可达不提交表单，切换模式自动重置为隐藏', async t => {
  const entries = [
    { name: 'admin', html: adminHtml, bundle: adminBundle, url: 'http://127.0.0.1:8080/' },
    { name: 'chat', html: chatHtml, bundle: chatBundle, url: 'http://127.0.0.1:9090/' },
  ];
  for (const entry of entries) {
    let submitRequests = 0;
    const { window, document } = mountPage(t, {
      html: entry.html, bundle: entry.bundle, url: entry.url,
      fetchImpl: async url => {
        if (url === '/api/me') return json({ message: '请登录账号' }, 401);
        if (url === '/api/auth/config') return json({});
        if (url === '/api/login' || url === '/api/register') {
          submitRequests++;
          return json({ ok: true });
        }
        return json({}, 404);
      },
    });
    await tick();

    // Login password visibility toggle
    const loginPw = document.querySelector('#auth-password');
    const loginToggle = document.querySelector('#auth-password-toggle');
    assert.equal(loginPw.type, 'password', entry.name);
    assert.equal(loginToggle.type, 'button', entry.name);
    assert.equal(loginToggle.getAttribute('aria-controls'), 'auth-password', entry.name);
    assert.equal(loginToggle.getAttribute('aria-pressed'), 'false', entry.name);
    assert.equal(loginToggle.getAttribute('aria-label'), '显示密码', entry.name);

    loginToggle.click();
    assert.equal(loginPw.type, 'text', entry.name);
    assert.equal(loginToggle.getAttribute('aria-pressed'), 'true', entry.name);
    assert.equal(loginToggle.getAttribute('aria-label'), '隐藏密码', entry.name);
    assert.equal(submitRequests, 0, entry.name);

    // Switching from login -> register resets to masked
    document.querySelector('.auth-tab[data-mode="register"]').click();
    await tick();
    const regPw = document.querySelector('#auth-password');
    const regPwToggle = document.querySelector('#auth-password-toggle');
    const regConfirm = document.querySelector('#auth-password-confirm');
    const regConfirmToggle = document.querySelector('#auth-password-confirm-toggle');
    assert.equal(regPw.type, 'password', entry.name);
    assert.equal(regConfirm.type, 'password', entry.name);
    assert.equal(regPwToggle.type, 'button', entry.name);
    assert.equal(regConfirmToggle.type, 'button', entry.name);
    assert.equal(regPwToggle.getAttribute('aria-pressed'), 'false', entry.name);
    assert.equal(regConfirmToggle.getAttribute('aria-pressed'), 'false', entry.name);
    assert.equal(regPwToggle.getAttribute('aria-label'), '显示设置的密码', entry.name);
    assert.equal(regConfirmToggle.getAttribute('aria-label'), '显示再次输入的密码', entry.name);

    // Toggle primary password only: confirm stays masked
    regPwToggle.click();
    assert.equal(regPw.type, 'text', entry.name);
    assert.equal(regPwToggle.getAttribute('aria-pressed'), 'true', entry.name);
    assert.equal(regConfirm.type, 'password', entry.name);
    assert.equal(regConfirmToggle.getAttribute('aria-pressed'), 'false', entry.name);

    // Toggle confirm password only: both visible, then re-mask primary independently
    regConfirmToggle.click();
    assert.equal(regPw.type, 'text', entry.name);
    assert.equal(regConfirm.type, 'text', entry.name);
    assert.equal(regConfirmToggle.getAttribute('aria-pressed'), 'true', entry.name);
    regPwToggle.click();
    assert.equal(regPw.type, 'password', entry.name);
    assert.equal(regConfirm.type, 'text', entry.name);
    assert.equal(submitRequests, 0, entry.name);

    // Switching register -> login via keyboard ArrowLeft resets visibility to masked
    const regTab = document.querySelector('.auth-tab[data-mode="register"]');
    regTab.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
    await tick();
    assert.equal(document.querySelector('#auth-password').type, 'password', entry.name);
    assert.equal(document.querySelector('#auth-password-toggle').getAttribute('aria-pressed'), 'false', entry.name);
    assert.equal(document.querySelector('#auth-password-confirm').type, 'password', entry.name);
    assert.equal(submitRequests, 0, entry.name);
  }
});

test('管理端与对话端登录兼容旧版历史密码（超长、短密、含空白与非 ASCII），仅拒绝空密码', async t => {
  const legacyCases = [
    { html: adminHtml, bundle: adminBundle, url: 'http://127.0.0.1:8080/', role: 'admin', password: 'correct horse battery staple' },
    { html: adminHtml, bundle: adminBundle, url: 'http://127.0.0.1:8080/', role: 'admin', password: 'oldpw' },
    { html: chatHtml, bundle: chatBundle, url: 'http://127.0.0.1:9090/', role: 'user', password: '旧版密码 测试' },
  ];
  for (const item of legacyCases) {
    const logins = [];
    const { window, document } = mountPage(t, {
      html: item.html, bundle: item.bundle, url: item.url,
      fetchImpl: async (url, init) => {
        if (url === '/api/me') return json({ message: '请登录账号' }, 401);
        if (url === '/api/auth/config') return json({});
        if (url === '/api/login') {
          logins.push(JSON.parse(init.body));
          return json({ id: 'legacy-1', email: 'legacy@example.test', role: item.role });
        }
        if (url === '/api/knowledge/library') return json({ breadcrumbs: [], folders: [], documents: [], can_write: true });
        if (url === '/api/chat/history') return json({ history: [] });
        if (url === '/api/chat') return json({ reminders: [] });
        return json({}, 404);
      },
    });
    await tick();
    document.querySelector('#auth-email').value = 'legacy@example.test';
    document.querySelector('#auth-password').value = '';
    document.querySelector('#credentials').dispatchEvent(new window.Event('submit', { cancelable: true }));
    assert.equal(document.querySelector('#auth-password-error').textContent, '请输入密码');
    assert.equal(logins.length, 0);

    document.querySelector('#auth-password').value = item.password;
    document.querySelector('#credentials').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    assert.deepEqual(logins, [{ email: 'legacy@example.test', password: item.password }]);
  }
});

test('管理端与对话端在登录或 /api/me 返回 mustChangePassword 时立即阻断受保护内容并完成强制改密', async t => {
  // 1) Admin login returns mustChangePassword: true -> zero protected requests before password change
  const adminSeen = [];
  const adminPwdPosts = [];
  let failCurrentOnce = true;
  const admin = mountPage(t, {
    html: adminHtml, bundle: adminBundle, url: 'http://127.0.0.1:8080/',
    fetchImpl: async (url, init) => {
      adminSeen.push(url);
      if (url === '/api/me') return json({ message: '请登录账号' }, 401);
      if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
      if (url === '/api/login') {
        return json({ id: 'u1', email: 'reset-user@example.test', role: 'user', mustChangePassword: true });
      }
      if (url === '/api/me/password' && init?.method === 'POST') {
        const body = JSON.parse(init.body);
        adminPwdPosts.push(body);
        if (failCurrentOnce) {
          failCurrentOnce = false;
          return json({ message: '当前密码错误。', field: 'currentPassword' }, 422);
        }
        return json({ ok: true });
      }
      return json({ message: 'should not call ' + url }, 500);
    },
  });
  await tick();
  admin.document.querySelector('#auth-email').value = 'reset-user@example.test';
  admin.document.querySelector('#auth-password').value = 'TempPass-2026!';
  admin.document.querySelector('#credentials').dispatchEvent(new admin.window.Event('submit', { cancelable: true }));
  await tick();
  assert.equal(admin.document.querySelector('#shell').hidden, true);
  assert.deepEqual(admin.navigated, []);
  assert.match(admin.document.querySelector('#login-title').textContent, /请先更改临时密码/);
  assert.equal(adminSeen.some(u => u.includes('/api/knowledge') || u.includes('/api/me/profile') || u.includes('/api/admin/users')), false);

  // Same as temporary password is rejected locally
  admin.document.querySelector('#auth-temp-password').value = 'TempPass-2026!';
  admin.document.querySelector('#auth-new-password').value = 'TempPass-2026!';
  admin.document.querySelector('#auth-confirm-password').value = 'TempPass-2026!';
  admin.document.querySelector('#credentials').dispatchEvent(new admin.window.Event('submit', { cancelable: true }));
  assert.match(admin.document.querySelector('#auth-new-password-error').textContent, /不能与临时密码相同/);
  assert.equal(adminPwdPosts.length, 0);

  // Server 422 field error maps to currentPassword, then retry succeeds -> returns to login prefilled
  admin.document.querySelector('#auth-new-password').value = 'BrandNew-2026!';
  admin.document.querySelector('#auth-confirm-password').value = 'BrandNew-2026!';
  admin.document.querySelector('#credentials').dispatchEvent(new admin.window.Event('submit', { cancelable: true }));
  await tick();
  assert.match(admin.document.querySelector('#auth-temp-password-error').textContent, /当前密码错误/);

  admin.document.querySelector('#credentials').dispatchEvent(new admin.window.Event('submit', { cancelable: true }));
  await tick();
  assert.deepEqual(adminPwdPosts.at(-1), { currentPassword: 'TempPass-2026!', newPassword: 'BrandNew-2026!' });
  assert.match(admin.document.querySelector('#login-title').textContent, /登录回声/);
  assert.equal(admin.document.querySelector('#auth-email').value, 'reset-user@example.test');
  assert.match(admin.document.querySelector('#auth-status').textContent, /请使用新密码重新登录/);

  // 2) Chat /api/me returns mustChangePassword: true -> zero protected chat/profile requests + logout works
  const chatSeen = [];
  let chatLogoutCalls = 0;
  const chat = mountPage(t, {
    html: chatHtml, bundle: chatBundle, url: 'http://127.0.0.1:9090/',
    fetchImpl: async url => {
      chatSeen.push(url);
      if (url === '/api/me') return json({ id: 'u2', email: 'chat-temp@example.test', role: 'user', mustChangePassword: true });
      if (url === '/api/auth/config') return json({ adminUrl: 'http://127.0.0.1:8080/admin' });
      if (url === '/api/logout') {
        chatLogoutCalls += 1;
        return json({ ok: true });
      }
      return json({ message: 'should not call ' + url }, 500);
    },
  });
  await tick();
  assert.equal(chat.document.querySelector('main.chat').hidden, true);
  assert.match(chat.document.querySelector('#login-title').textContent, /请先更改临时密码/);
  assert.equal(chatSeen.some(u => u.includes('/api/chat') || u.includes('/api/me/profile')), false);
  chat.document.querySelector('#auth-password-logout').click();
  await tick();
  assert.equal(chatLogoutCalls, 1);
  assert.match(chat.document.querySelector('#login-title').textContent, /登录回声/);
  assert.match(chat.document.querySelector('#auth-status').textContent, /已退出登录/);
});

test('管理端与对话端发送验证码成功后保留绿色已验证态（含冷却结束后），重发须重新验证且绝不复用凭证', async t => {
  const entries = [
    { name: 'admin', html: adminHtml, bundle: adminBundle, url: 'http://127.0.0.1:8080/' },
    { name: 'chat', html: chatHtml, bundle: chatBundle, url: 'http://127.0.0.1:9090/' },
  ];
  for (const entry of entries) {
    const codeRequests = [];
    const registerRequests = [];
    let failFirstRegister = true;
    const { window, document } = mountPage(t, {
      html: entry.html, bundle: entry.bundle, url: entry.url,
      fetchImpl: async (url, init) => {
        if (url === '/api/me') return json({ message: '请登录账号' }, 401);
        if (url === '/api/auth/config') return json({});
        if (url === '/api/register/code') {
          codeRequests.push(JSON.parse(init.body));
          return json({ ok: true });
        }
        if (url === '/api/register') {
          registerRequests.push(JSON.parse(init.body));
          if (failFirstRegister) {
            failFirstRegister = false;
            return json({ message: '验证码错误' }, 422);
          }
          return json({ id: 'u1', email: 'keep@example.test', role: 'user' });
        }
        if (url === '/api/login') return json({ id: 'u1', email: 'keep@example.test', role: 'user' });
        if (url === '/api/chat/threads') return json({ threads: [] });
        if (url === '/api/me/profile') return json({ displayName: 'keep', avatarUrl: null });
        return json({}, 404);
      },
    });
    let fakeNow = Date.now();
    const intervals = new Map();
    let nextTimerId = 1;
    window.Date.now = () => fakeNow;
    window.setInterval = fn => {
      const id = nextTimerId++;
      intervals.set(id, fn);
      return id;
    };
    window.clearInterval = id => { intervals.delete(id); };

    await tick();
    document.querySelector('.auth-tab[data-mode="register"]').click();
    await tick();
    const widget = document.querySelector('altcha-widget');
    const emailInput = document.querySelector('#auth-email');
    const sendBtn = document.querySelector('#send-code');

    emailInput.value = 'keep@example.test';
    widget.dispatchEvent(new window.CustomEvent('verified', { detail: { payload: 'proof-initial' } }));
    sendBtn.click();
    await tick();

    // Green 已验证 completion stays visible and one-time proof is cleared
    assert.equal(codeRequests.length, 1, entry.name);
    assert.deepEqual(codeRequests[0], { email: 'keep@example.test', altcha: 'proof-initial' });
    assert.equal(widget.getAttribute('data-code-sent'), 'true', entry.name);
    assert.equal(widget.getState(), 'verified', entry.name);
    assert.match(widget.textContent, /已验证/, entry.name);
    assert.equal(widget.querySelector('input[type="checkbox"]').checked, true, entry.name);
    assert.equal(widget.querySelector('input[type="hidden"]')?.value || '', '', entry.name);
    assert.equal(sendBtn.disabled, true, entry.name);

    // Late expired event or accidental click must not wipe completion state
    widget.dispatchEvent(new window.CustomEvent('expired'));
    widget.querySelector('input[type="checkbox"]').click();
    await tick();
    assert.equal(widget.getAttribute('data-code-sent'), 'true', entry.name);
    assert.equal(widget.getState(), 'verified', entry.name);
    assert.equal(document.querySelector('#auth-altcha-error').textContent, '', entry.name);

    // Failed registration attempt keeps verified completion visible while correcting code
    document.querySelector('#auth-display-name').value = '林晓';
    document.querySelector('#auth-code').value = '000000';
    document.querySelector('#auth-password').value = 'Valid-Pass-2026!';
    document.querySelector('#auth-password-confirm').value = 'Valid-Pass-2026!';
    document.querySelector('#credentials').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    assert.match(document.querySelector('#auth-code-error').textContent, /验证码错误/, entry.name);
    assert.equal(widget.getAttribute('data-code-sent'), 'true', entry.name);
    assert.equal(widget.getState(), 'verified', entry.name);

    // Cooldown expires -> button becomes 重新发送, green 已验证 MUST remain visible
    fakeNow += 61000;
    for (const fn of [...intervals.values()]) fn();
    await tick();
    assert.equal(sendBtn.disabled, false, entry.name);
    assert.equal(sendBtn.textContent, '重新发送', entry.name);
    assert.equal(widget.getAttribute('data-code-sent'), 'true', entry.name);
    assert.equal(widget.getState(), 'verified', entry.name);
    assert.match(widget.textContent, /已验证/, entry.name);

    // Initiating resend resets verification and refuses to reuse consumed proof
    sendBtn.click();
    await tick();
    assert.equal(codeRequests.length, 1, entry.name);
    assert.equal(widget.getAttribute('data-code-sent'), null, entry.name);
    assert.equal(widget.getState(), 'unverified', entry.name);
    assert.match(widget.textContent, /我不是机器人/, entry.name);
    assert.match(document.querySelector('#auth-altcha-error').textContent, /重新完成人机验证/, entry.name);

    // Clicking resend again without fresh verification stays blocked locally
    sendBtn.click();
    await tick();
    assert.equal(codeRequests.length, 1, entry.name);

    // Fresh verification allows resend with brand-new proof and restores green 已验证
    widget.dispatchEvent(new window.CustomEvent('verified', { detail: { payload: 'proof-resend' } }));
    assert.equal(document.querySelector('#auth-altcha-error').textContent, '', entry.name);
    sendBtn.click();
    await tick();
    assert.equal(codeRequests.length, 2, entry.name);
    assert.deepEqual(codeRequests[1], { email: 'keep@example.test', altcha: 'proof-resend' });
    assert.equal(widget.getAttribute('data-code-sent'), 'true', entry.name);
    assert.equal(widget.getState(), 'verified', entry.name);
    assert.match(widget.textContent, /已验证/, entry.name);

    // Registration succeeds normally after cooldown/resend without altering backend contract
    document.querySelector('#auth-code').value = '123456';
    document.querySelector('#credentials').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    assert.equal(registerRequests.length, 2, entry.name);
    assert.deepEqual(registerRequests[1], {
      email: 'keep@example.test', displayName: '林晓', code: '123456', password: 'Valid-Pass-2026!',
    });
  }
});

test('管理端与对话端修改邮箱或遇到过期响应时不显示虚假已验证，且须重新完成人机验证', async t => {
  const entries = [
    { name: 'admin', html: adminHtml, bundle: adminBundle, url: 'http://127.0.0.1:8080/' },
    { name: 'chat', html: chatHtml, bundle: chatBundle, url: 'http://127.0.0.1:9090/' },
  ];
  for (const entry of entries) {
    const codeRequests = [];
    let releaseDeferred = null;
    let mode = 'ok';
    const { window, document } = mountPage(t, {
      html: entry.html, bundle: entry.bundle, url: entry.url,
      fetchImpl: async (url, init) => {
        if (url === '/api/me') return json({ message: '请登录账号' }, 401);
        if (url === '/api/auth/config') return json({});
        if (url === '/api/register/code') {
          codeRequests.push(JSON.parse(init.body));
          if (mode === 'deferred') {
            return new Promise(resolve => { releaseDeferred = () => resolve(json({ ok: true })); });
          }
          if (mode === 'fail') return json({ message: '发信失败' }, 503);
          return json({ ok: true });
        }
        return json({}, 404);
      },
    });
    await tick();
    document.querySelector('.auth-tab[data-mode="register"]').click();
    await tick();
    const widget = document.querySelector('altcha-widget');
    const emailInput = document.querySelector('#auth-email');
    const sendBtn = document.querySelector('#send-code');

    // 1) Successful send -> changing email immediately clears 已验证, status, and cooldown
    emailInput.value = 'first@example.test';
    widget.dispatchEvent(new window.CustomEvent('verified', { detail: { payload: 'proof-a' } }));
    sendBtn.click();
    await tick();
    assert.equal(widget.getAttribute('data-code-sent'), 'true', entry.name);
    assert.equal(sendBtn.disabled, true, entry.name);

    emailInput.value = 'second@example.test';
    emailInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    await tick();
    assert.equal(widget.getAttribute('data-code-sent'), null, entry.name);
    assert.equal(widget.getState(), 'unverified', entry.name);
    assert.match(widget.textContent, /我不是机器人/, entry.name);
    assert.equal(document.querySelector('#auth-status').textContent, '', entry.name);
    assert.equal(sendBtn.disabled, false, entry.name);
    assert.equal(sendBtn.textContent, '发送验证码', entry.name);

    // Sending without fresh verification is blocked locally even if reverted back to first email
    sendBtn.click();
    await tick();
    assert.equal(codeRequests.length, 1, entry.name);
    assert.match(document.querySelector('#auth-altcha-error').textContent, /人机验证/, entry.name);
    emailInput.value = 'first@example.test';
    emailInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    sendBtn.click();
    await tick();
    assert.equal(codeRequests.length, 1, entry.name);

    // 2) Failed send never displays green 已验证 completion
    mode = 'fail';
    widget.dispatchEvent(new window.CustomEvent('verified', { detail: { payload: 'proof-fail' } }));
    sendBtn.click();
    await tick();
    assert.equal(codeRequests.length, 2, entry.name);
    assert.equal(widget.getAttribute('data-code-sent'), null, entry.name);
    assert.equal(widget.getState(), 'unverified', entry.name);
    assert.match(document.querySelector('#auth-code-error').textContent, /发信失败/, entry.name);

    // 3) Stale in-flight success after email change must not show false 已验证 or cooldown
    mode = 'deferred';
    emailInput.value = 'inflight@example.test';
    widget.dispatchEvent(new window.CustomEvent('verified', { detail: { payload: 'proof-stale' } }));
    sendBtn.click();
    await tick();
    assert.equal(sendBtn.disabled, true, entry.name);
    assert.equal(sendBtn.textContent, '发送中…', entry.name);

    emailInput.value = 'newer@example.test';
    emailInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    await tick();
    assert.equal(sendBtn.disabled, false, entry.name);
    assert.equal(sendBtn.textContent, '发送验证码', entry.name);
    assert.equal(widget.getState(), 'unverified', entry.name);

    releaseDeferred();
    await tick();
    assert.equal(widget.getAttribute('data-code-sent'), null, entry.name);
    assert.equal(widget.getState(), 'unverified', entry.name);
    assert.equal(document.querySelector('#auth-status').textContent, '', entry.name);
    assert.equal(sendBtn.disabled, false, entry.name);
    assert.equal(sendBtn.textContent, '发送验证码', entry.name);

    // 4) Stale in-flight success after switching tabs must be ignored
    emailInput.value = 'tab@example.test';
    widget.dispatchEvent(new window.CustomEvent('verified', { detail: { payload: 'proof-tab' } }));
    sendBtn.click();
    await tick();
    document.querySelector('.auth-tab[data-mode="login"]').click();
    await tick();
    releaseDeferred();
    await tick();
    assert.equal(document.querySelector('#auth-status').textContent, '', entry.name);
    assert.equal(document.querySelector('.auth-tab[data-mode="login"]').getAttribute('aria-selected'), 'true', entry.name);
  }
});
