import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import { ECHO_LOGO_URL } from '../bundle-options.mjs';
import { AUTO_CYCLE_MS, computeAutoTilt, computeCardOpticalState, normalizePointer } from '../src/holo-math.js';

const ROOT = new URL('../', import.meta.url);
const readRel = rel => readFileSync(new URL(rel, ROOT), 'utf8');
const previewHtml = readRel('card-preview.html');
const adminHtml = readRel('index.html');
const chatHtml = readRel('chat.html');
const bundleEntry = rel => buildSync({
  entryPoints: [fileURLToPath(new URL(rel, ROOT))],
  bundle: true,
  format: 'esm',
  write: false,
  external: [ECHO_LOGO_URL],
}).outputFiles[0].text;
const previewBundle = bundleEntry('src/card-preview.js');
const adminBundle = bundleEntry('src/app.js');
const chatBundle = bundleEntry('src/chat.js');

const tick = () => new Promise(resolve => setTimeout(resolve, 25));
const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status,
  headers: { 'Content-Type': 'application/json' },
});

function mountPreview(t, { reducedMotion = false } = {}) {
  const dom = new JSDOM(previewHtml, {
    url: 'http://127.0.0.1:5173/card-preview',
    runScripts: 'outside-only',
  });
  const { window } = dom;
  const fetchCalls = [];
  window.fetch = (...args) => {
    fetchCalls.push(args);
    return Promise.reject(new Error('Preview must not issue network requests'));
  };
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.matchMedia = query => ({
    matches: query.includes('prefers-reduced-motion') ? reducedMotion : false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  });
  window.eval('"use strict";\n' + previewBundle);
  t.after(() => window.close());
  return { window, fetchCalls };
}

test('光学计算提供反向景深视差、光栅双态自动与倾斜切换、彩虹反光与减少动效回退', () => {
  assert.deepEqual(normalizePointer(150, 50, { left: 50, top: 0, width: 200, height: 100 }), { nx: 0, ny: 0 });
  assert.deepEqual(normalizePointer(250, 100, { left: 50, top: 0, width: 200, height: 100 }), { nx: 1, ny: 1 });

  const autoStart = computeCardOpticalState(computeAutoTilt(0));
  const autoHalf = computeCardOpticalState(computeAutoTilt(AUTO_CYCLE_MS / 2));
  assert.equal(autoStart.lenticularState, 'A');
  assert.equal(autoHalf.lenticularState, 'B');

  const stateA = computeCardOpticalState({ nx: -0.5, ny: -0.2, flipped: false });
  assert.equal(stateA.lenticularState, 'A');
  assert.equal(stateA.lenticularMix, 0);
  assert.ok(stateA.bgX > 0 && stateA.subjX < 0 && stateA.fgX < stateA.subjX, 'foreground & subject oppose background');

  const mid = computeCardOpticalState({ nx: 0.1, ny: 0, flipped: false });
  assert.ok(mid.lenticularMix > 0 && mid.lenticularMix < 1, 'mid-tilt blends lenticular states');
  assert.ok(mid.lenticularFlash > 0.5, 'mid-tilt emits lenticular crossover flash');

  const stateB = computeCardOpticalState({ nx: 0.65, ny: -0.2, flipped: false });
  assert.equal(stateB.lenticularState, 'B');
  assert.equal(stateB.lenticularMix, 1);
  assert.ok(stateB.holoOpacity > 0.65, 'tilting amplifies holographic rainbow reflection');

  const reducedBack = computeCardOpticalState({ nx: 0.8, ny: 0.5, flipped: true, reducedMotion: true });
  assert.equal(reducedBack.rx, 0);
  assert.equal(reducedBack.ry, 180);
  assert.equal(reducedBack.bgX, 0);
  assert.equal(reducedBack.fgX, 0);
});

test('独立预览页并排呈现纯净全息卡与只读回声登录卡，无说明文案或控制栏，并支持点击与键盘翻转', async t => {
  const { window, fetchCalls } = mountPreview(t);
  const { document } = window;
  await tick();

  assert.equal(document.querySelector('.preview-rail'), null, 'no explanatory control rail');
  assert.equal(document.querySelector('.preview-mode-cue'), null, 'no preview status pill');
  assert.equal(document.querySelector('.preview-stage-hint'), null, 'no helper caption under card');
  assert.equal(document.querySelector('.ant-segmented'), null, 'no A/B segmented control');

  const stageCol = document.querySelector('.preview-stage-col');
  assert.equal(stageCol.children.length, 1, 'left container holds only the holographic card');
  const stage = stageCol.querySelector('.holo-stage');
  assert.ok(stage, 'holographic card stage renders');
  assert.equal(stage.getAttribute('role'), 'button');
  assert.equal(stage.dataset.face, 'front');
  assert.equal(stage.dataset.lenticular, 'A');

  for (const selector of [
    '.holo-layer-bg',
    '.holo-layer-projection',
    '.holo-layer-subject',
    '.holo-layer-foreground',
    '.holo-rainbow-foil',
    '.holo-face-back',
    '.metal-holo-strip',
  ]) {
    assert.ok(document.querySelector(selector), `expected ${selector}`);
  }

  const loginCard = document.querySelector('.preview-login-col .login-card');
  assert.ok(loginCard, 'renders real Echo login card on right');
  assert.equal(loginCard.querySelector('#login-title').textContent, '登录回声');
  assert.equal(loginCard.querySelector('.auth-tab[data-mode="login"]').getAttribute('aria-selected'), 'true');
  assert.ok(loginCard.querySelector('#auth-password-toggle svg'), 'renders canonical password eye icon');

  const authBody = loginCard.querySelector('.auth-body');
  assert.equal(authBody.hasAttribute('inert'), true, 'login card controls are inert');
  assert.equal(loginCard.querySelector('#auth-email').readOnly, true);
  assert.equal(loginCard.querySelector('#auth-password').readOnly, true);
  assert.equal(loginCard.querySelector('#auth-submit').tabIndex, -1);

  loginCard.querySelector('.auth-tab[data-mode="register"]').click();
  loginCard.querySelector('#auth-submit').click();
  loginCard.querySelector('#credentials').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await tick();
  assert.equal(fetchCalls.length, 0, 'inert login card never submits credentials');
  assert.equal(loginCard.querySelector('.auth-tab[data-mode="login"]').getAttribute('aria-selected'), 'true');

  const logos = [...document.querySelectorAll(`img[src="${ECHO_LOGO_URL}"]`)];
  assert.equal(logos.length, 3, 'reuses canonical Echo SVG in header, floating subject, and metallic back');
  for (const img of logos) {
    assert.equal(img.getAttribute('alt'), '');
    assert.equal(img.getAttribute('aria-hidden'), 'true');
  }

  stage.getBoundingClientRect = () => ({ left: 0, top: 0, width: 320, height: 448 });
  stage.dispatchEvent(new window.MouseEvent('pointermove', { clientX: 290, clientY: 160, bubbles: true }));
  await tick();
  assert.equal(stage.dataset.lenticular, 'B', 'pointer tilt shifts lenticular state to B');

  stage.click();
  await tick();
  assert.equal(stage.dataset.face, 'back');
  assert.equal(stage.getAttribute('aria-pressed'), 'true');
  assert.equal(document.querySelector('.holo-face-front').getAttribute('aria-hidden'), 'true');
  assert.equal(document.querySelector('.holo-face-back').getAttribute('aria-hidden'), 'false');

  stage.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await tick();
  assert.equal(stage.dataset.face, 'front');
  assert.equal(stage.getAttribute('aria-pressed'), 'false');

  stage.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await tick();
  assert.equal(stage.style.getPropertyValue('--card-rx'), '0deg');
  assert.equal(stage.style.getPropertyValue('--card-ry'), '0deg');
});

test('独立预览页系统减少动效偏好启用静态回退并保持构建与开发路由完整', async t => {
  const { window } = mountPreview(t, { reducedMotion: true });
  const { document } = window;
  await tick();

  assert.equal(document.querySelector('.preview-shell').dataset.reducedMotion, 'true');
  const stage = document.querySelector('.holo-stage');
  assert.equal(stage.dataset.reducedMotion, 'true');
  assert.equal(stage.style.getPropertyValue('--card-rx'), '0deg');
  assert.equal(stage.style.getPropertyValue('--card-ry'), '0deg');

  stage.click();
  await tick();
  assert.equal(stage.dataset.face, 'back');
  assert.equal(stage.style.getPropertyValue('--card-ry'), '180deg');

  const devSrc = readRel('dev.mjs');
  assert.match(devSrc, /['"]\/card-preview['"]/);
  assert.ok(existsSync(new URL('dist/card-preview.html', ROOT)), 'dist/card-preview.html built');
  assert.ok(existsSync(new URL('dist/card-preview.js', ROOT)), 'dist/card-preview.js built');
  assert.ok(existsSync(new URL('dist/card-preview.css', ROOT)), 'dist/card-preview.css built');
});

function mountRealAuthPage(t, { html, bundle, url, fetchImpl, reducedMotion = false }) {
  const dom = new JSDOM(html, { url, runScripts: 'outside-only' });
  const { window } = dom;
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.matchMedia = query => ({
    matches: query.includes('prefers-reduced-motion') ? reducedMotion : false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
  });
  window.setInterval = () => 0;
  window.fetch = fetchImpl;
  window.eval('"use strict";\n' + bundle);
  t.after(() => window.close());
  return { window, document: window.document };
}

test('真实管理端与对话端登录页均集成无文字全息卡，切换注册不重复挂载，登录后卸载且退出重挂正常', async t => {
  const targets = [
    {
      name: 'admin',
      html: adminHtml,
      bundle: adminBundle,
      url: 'http://127.0.0.1:8080/',
      role: 'admin',
      email: 'admin@example.test',
      logout: async doc => {
        doc.querySelector('.chat-account-trigger').click();
        await tick();
        [...doc.querySelectorAll('.account-dropdown-item')].find(el => el.textContent.includes('退出登录')).click();
      },
    },
    {
      name: 'chat',
      html: chatHtml,
      bundle: chatBundle,
      url: 'http://127.0.0.1:9090/',
      role: 'user',
      email: 'member@example.test',
      logout: async doc => {
        doc.querySelector('.chat-account-trigger').click();
        await tick();
        [...doc.querySelectorAll('.account-dropdown-item')].find(el => el.textContent.includes('退出登录')).click();
      },
    },
  ];

  for (const entry of targets) {
    let signedIn = false;
    const { window, document } = mountRealAuthPage(t, {
      html: entry.html,
      bundle: entry.bundle,
      url: entry.url,
      fetchImpl: async (url, init) => {
        if (url === '/api/me') {
          return signedIn ? json({ id: 'u1', email: entry.email, role: entry.role }) : json({ message: '请登录账号' }, 401);
        }
        if (url === '/api/auth/config') return json({});
        if (url === '/api/login' && init?.method === 'POST') {
          signedIn = true;
          return json({ id: 'u1', email: entry.email, role: entry.role });
        }
        if (url === '/api/logout') {
          signedIn = false;
          return json({ ok: true });
        }
        if (url === '/api/knowledge/library') return json({ breadcrumbs: [], folders: [], documents: [], can_write: true });
        if (url === '/api/chat/threads') return json({ threads: [] });
        if (url === '/api/me/profile') return json({ displayName: null, avatarUrl: null });
        if (url === '/api/chat') return json({ reminders: [] });
        return json({}, 404);
      },
    });
    await tick();

    const split = document.querySelector('#login .login-content.has-holo');
    assert.ok(split, `${entry.name}: split login layout should render`);
    const stages = document.querySelectorAll('#login .holo-stage');
    assert.equal(stages.length, 1, `${entry.name}: exactly one holographic card mounted`);
    const stage = stages[0];
    assert.equal(document.querySelector('#login .login-holo-col').textContent.trim(), '', `${entry.name}: card column has no text`);
    assert.equal(stage.textContent.trim(), '', `${entry.name}: card front/back have no visible text`);

    const authBody = document.querySelector('#login .login-form-col .auth-body');
    assert.equal(authBody.hasAttribute('inert'), false, `${entry.name}: real login form must stay live`);
    assert.equal(document.querySelector('#auth-email').readOnly, false, `${entry.name}: real email input must stay editable`);

    // Tilt and flip work on real login screen
    stage.getBoundingClientRect = () => ({ left: 0, top: 0, width: 356, height: 498 });
    stage.dispatchEvent(new window.MouseEvent('pointermove', { clientX: 320, clientY: 160, bubbles: true }));
    await tick();
    assert.equal(stage.dataset.lenticular, 'B', `${entry.name}: pointer tilt updates lenticular state`);
    stage.click();
    await tick();
    assert.equal(stage.dataset.face, 'back', `${entry.name}: click flips to metallic back`);

    // Switching login <-> register preserves the same mounted HoloCard without duplicate mounts
    document.querySelector('.auth-tab[data-mode="register"]').click();
    await tick();
    assert.equal(document.querySelectorAll('#login .holo-stage').length, 1, `${entry.name}: register tab keeps single card`);
    assert.equal(document.querySelector('#login .holo-stage'), stage, `${entry.name}: register tab reuses mounted card`);
    document.querySelector('.auth-tab[data-mode="login"]').click();
    await tick();
    assert.equal(document.querySelector('#login .holo-stage'), stage, `${entry.name}: login tab reuses mounted card`);

    // Live sign-in leaves login and unmounts the holographic card completely
    document.querySelector('#auth-email').value = entry.email;
    document.querySelector('#auth-password').value = 'valid-pass-123!';
    document.querySelector('#credentials').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    if (entry.name === 'chat') {
      assert.equal(document.querySelector('#login').hidden, true, `${entry.name}: login hidden after sign-in`);
    } else {
      assert.match(document.querySelector('#login-title').textContent, /当前账号已登录/, `${entry.name}: shows signed-in notice without chatUrl`);
    }
    assert.equal(document.querySelectorAll('.holo-stage').length, 0, `${entry.name}: card unmounted after leaving login`);

    // Logout remounts cleanly with exactly one card
    await entry.logout(document);
    await tick();
    assert.equal(document.querySelector('#login').hidden, false, `${entry.name}: login visible after logout`);
    assert.equal(document.querySelectorAll('#login .holo-stage').length, 1, `${entry.name}: single card remounted on logout`);
  }

  // Reduced motion on real login screen disables tilt while preserving flip, and notice screen unmounts card
  const reduced = mountRealAuthPage(t, {
    html: adminHtml,
    bundle: adminBundle,
    url: 'http://127.0.0.1:8080/',
    reducedMotion: true,
    fetchImpl: async url => {
      if (url === '/api/me') return json({ message: '请登录账号' }, 401);
      if (url === '/api/auth/config') return json({});
      return json({}, 404);
    },
  });
  await tick();
  const reducedStage = reduced.document.querySelector('#login .holo-stage');
  assert.equal(reducedStage.dataset.reducedMotion, 'true');
  assert.equal(reducedStage.style.getPropertyValue('--card-rx'), '0deg');
  assert.equal(reducedStage.style.getPropertyValue('--card-ry'), '0deg');
  reducedStage.click();
  await tick();
  assert.equal(reducedStage.style.getPropertyValue('--card-ry'), '180deg');
});

test('全息卡正反面及卡栏不含任何可见文字，仅保留规范徽标、光学层、旋转双态形态与金属背面', async t => {
  const { window } = mountPreview(t);
  const { document } = window;
  await tick();

  const stageCol = document.querySelector('.preview-stage-col');
  const stage = document.querySelector('.holo-stage');
  const front = document.querySelector('.holo-face-front');
  const back = document.querySelector('.holo-face-back');

  assert.equal(stageCol.textContent.trim(), '', 'card stage column must contain no visible text');
  assert.equal(stage.textContent.trim(), '', 'holographic card must contain no visible text');
  assert.equal(front.textContent.trim(), '', 'card front face must contain no visible text');
  assert.equal(back.textContent.trim(), '', 'card back face must contain no visible text');

  for (const forbiddenSelector of [
    '.holo-top-plate',
    '.holo-bottom-plate',
    '.holo-state-copy',
    '.holo-index-pill',
    '.metal-header',
    '.metal-engrave-title',
    '.metal-engrave-code',
    '.metal-crest-caption',
    '.metal-serial-row',
  ]) {
    assert.equal(document.querySelector(forbiddenSelector), null, `must not render text element ${forbiddenSelector}`);
  }

  for (const requiredSelector of [
    '.holo-scene-a',
    '.holo-scene-b',
    '.subject-halo-a',
    '.subject-halo-b',
    '.holo-lens-pip-a',
    '.holo-lens-pip-b',
    '.subject-medallion .subject-logo',
    '.metal-crest-disc .metal-crest-logo',
    '.metal-conic-sheen',
    '.metal-holo-strip',
  ]) {
    assert.ok(document.querySelector(requiredSelector), `expected optical/metallic element ${requiredSelector}`);
  }

  stage.getBoundingClientRect = () => ({ left: 0, top: 0, width: 356, height: 498 });
  stage.dispatchEvent(new window.MouseEvent('pointermove', { clientX: 320, clientY: 180, bubbles: true }));
  await tick();
  assert.equal(stage.dataset.lenticular, 'B');
  assert.equal(stage.textContent.trim(), '', 'lenticular state B must remain text-free');

  stage.click();
  await tick();
  assert.equal(stage.dataset.face, 'back');
  assert.equal(stage.textContent.trim(), '', 'flipped metallic back must remain text-free');
  assert.ok(stage.getAttribute('aria-label'), 'card preserves accessible aria-label');
});
