import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import { ECHO_LOGO_SOURCE, ECHO_LOGO_URL } from '../bundle-options.mjs';

const ROOT = new URL('../', import.meta.url);
const readRel = rel => readFileSync(new URL(rel, ROOT), 'utf8');
const adminHtml = readRel('index.html');
const chatHtml = readRel('chat.html');
const adminBundle = buildSync({
  entryPoints: [fileURLToPath(new URL('src/app.js', ROOT))],
  bundle: true, format: 'esm', write: false,
}).outputFiles[0].text;
const chatBundle = buildSync({
  entryPoints: [fileURLToPath(new URL('src/chat.js', ROOT))],
  bundle: true, format: 'esm', write: false,
}).outputFiles[0].text;

const tick = () => new Promise(resolve => setTimeout(resolve, 20));
const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { 'Content-Type': 'application/json' },
});

function mountDom(t, html, bundle, url, fetchImpl) {
  const dom = new JSDOM(html, { url, runScripts: 'outside-only' });
  const { window } = dom;
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.setInterval = () => 0;
  window.URL.createObjectURL = () => 'blob:http://localhost/stub';
  window.URL.revokeObjectURL = () => {};
  window.fetch = fetchImpl;
  window.eval('"use strict";\n' + bundle);
  t.after(() => window.close());
  return window.document;
}

function assertDecorativeLogoImg(el, label) {
  assert.ok(el, `${label} should exist`);
  assert.equal(el.tagName, 'IMG', `${label} should be an <img>`);
  assert.equal(el.getAttribute('src'), ECHO_LOGO_URL, `${label} should reference ${ECHO_LOGO_URL}`);
  assert.equal(el.getAttribute('alt'), '', `${label} should have empty alt when paired with brand text`);
  assert.equal(el.getAttribute('aria-hidden'), 'true', `${label} should be aria-hidden`);
}

test('单一规范 SVG 资产与构建/开发服务配置一致，且源码无旧字符或复制 SVG', () => {
  assert.equal(ECHO_LOGO_URL, '/echo-logo.svg');
  assert.equal(ECHO_LOGO_SOURCE, 'src/assets/echo-logo.svg');
  const sourceSvg = readRel(ECHO_LOGO_SOURCE);
  assert.match(sourceSvg, /<svg\b[^>]*viewBox="0 0 120 120"/);
  assert.match(sourceSvg, /id="echo-outer-grad"/);
  assert.match(sourceSvg, /id="echo-inner-grad"/);

  const distSvg = readRel('dist/echo-logo.svg');
  assert.equal(distSvg, sourceSvg, 'dist/echo-logo.svg must match canonical source asset');

  const buildSrc = readRel('build.mjs');
  assert.match(buildSrc, /ECHO_LOGO_SOURCE/);
  assert.match(buildSrc, /dist\/echo-logo\.svg/);

  const devSrc = readRel('dev.mjs');
  assert.match(devSrc, /ECHO_LOGO_URL/);
  assert.match(devSrc, /image\/svg\+xml/);
  assert.match(devSrc, /req\.method === 'HEAD'/);

  const distAppCss = readRel('dist/app.css');
  const distChatCss = readRel('dist/chat.css');
  assert.match(distAppCss, /--brand-logo-url:\s*url\(["']?\/echo-logo\.svg["']?\)/);
  assert.doesNotMatch(distAppCss + distChatCss, /data:image\/svg\+xml|∿|echo-outer-grad/);
  assert.match(distChatCss, /var\(--brand-logo-url\)/);

  const srcFiles = readdirSync(new URL('src/', ROOT))
    .filter(name => /\.(js|jsx|css)$/.test(name))
    .map(name => `src/${name}`);
  for (const rel of ['index.html', 'chat.html', ...srcFiles]) {
    const content = readRel(rel);
    assert.doesNotMatch(content, /∿/, `${rel} must not contain old wave glyph`);
    assert.doesNotMatch(content, /data:image\/svg\+xml/, `${rel} must not inline SVG data URI`);
    assert.doesNotMatch(content, /echo-outer-grad|echo-inner-grad/, `${rel} must not replicate logo SVG paths`);
  }
});

test('管理端与对话端 HTML 均声明 SVG favicon 且使用规范品牌标志，保留无关功能图标', () => {
  for (const [name, html, expectedMarks] of [['index.html', adminHtml, 1], ['chat.html', chatHtml, 0]]) {
    const dom = new JSDOM(html);
    const { document } = dom.window;
    const icon = document.querySelector('head link[rel="icon"]');
    assert.ok(icon, `${name} should define favicon`);
    assert.equal(icon.getAttribute('type'), 'image/svg+xml');
    assert.equal(icon.getAttribute('href'), ECHO_LOGO_URL);

    const marks = [...document.querySelectorAll('.brand .mark')];
    assert.equal(marks.length, expectedMarks, `${name} brand mark count`);
    for (const mark of marks) assertDecorativeLogoImg(mark, `${name} brand mark`);
    assert.ok(document.querySelector('#site-header-root'), `${name} should provide persistent site header root`);
    dom.window.close();
  }
});

test('共享登录/注册与状态页、对话欢迎态及展示弹窗顶部均渲染统一品牌标志', async t => {
  const adminDoc = mountDom(t, adminHtml, adminBundle, 'http://127.0.0.1:8080/', async url => {
    if (url === '/api/me') return json({ message: '请登录账号' }, 401);
    if (url === '/api/auth/config') return json({});
    return json({}, 404);
  });
  await tick();
  assertDecorativeLogoImg(adminDoc.querySelector('#site-header-root .site-header .site-brand .mark'), 'login brand mark');
  adminDoc.querySelector('.auth-tab[data-mode="register"]').click();
  await tick();
  assertDecorativeLogoImg(adminDoc.querySelector('#site-header-root .site-header .site-brand .mark'), 'register brand mark');

  const chatDoc = mountDom(t, chatHtml, chatBundle, 'http://127.0.0.1:9090/', async url => {
    if (url === '/api/me') return json({ id: 'u1', email: 'member@example.test', role: 'user' });
    if (url === '/api/auth/config') return json({});
    if (url === '/api/chat/history') return json({ history: [] });
    return json({ reminders: [] });
  });
  await tick();
  assertDecorativeLogoImg(chatDoc.querySelector('#empty .welcome-mark'), 'chat welcome mark');
  assert.ok(chatDoc.querySelector('.composer-send svg path'), 'composer send icon must stay intact');

  const featBtn = [...chatDoc.querySelectorAll('button')].find(btn => btn.textContent.includes('功能介绍'));
  featBtn.click();
  await tick();
  assertDecorativeLogoImg(chatDoc.querySelector('.showcase-topbar-brand .showcase-mark'), 'showcase brand mark');
  assert.ok(chatDoc.querySelector('.showcase-close svg path'), 'showcase close icon must stay intact');
});
