import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import { model } from '../src/model.js';
import { traces } from '../src/traces.js';
import { enhanceSelect } from '../src/select.js';

function setup(t) {
  const dom = new JSDOM('<div id="view"></div>', { url: 'http://localhost' });
  const original = globalThis.fetch;
  globalThis.document = dom.window.document;
  globalThis.location = dom.window.location;
  t.after(() => { globalThis.fetch = original; dom.window.close(); delete globalThis.document; delete globalThis.location; });
  return { view: document.querySelector('#view'), fresh: () => true, reload() {}, fail() {} };
}
const response = (value, status = 200) => new Response(JSON.stringify(value), { status });
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

test('管理台仅保留网页支持导航，默认进入知识库，未定义哈希自动回退知识库', async t => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const appBundle = buildSync({
    entryPoints: [fileURLToPath(new URL('../src/app.js', import.meta.url))],
    bundle: true, format: 'esm', write: false,
  }).outputFiles[0].text;
  const dom = new JSDOM(html, { url: 'http://127.0.0.1:8888/admin', runScripts: 'outside-only' });
  const { window } = dom;
  const { document } = window;
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  t.after(() => window.close());
  const seen = [];
  window.fetch = async url => {
    seen.push(url);
    if (url === '/api/me') return response({ id: 'a1', email: 'admin@example.test', role: 'admin' });
    if (url === '/api/me/profile') return response({ displayName: '管理员', avatarUrl: null });
    if (url === '/api/auth/config') return response({ chatUrl: 'http://127.0.0.1:9090/' });
    if (url === '/api/knowledge/library') return response({ breadcrumbs: [], folders: [], documents: [], can_write: true });
    return response({ message: 'unexpected ' + url }, 404);
  };
  window.eval('"use strict";\n' + appBundle);
  await new Promise(resolve => setTimeout(resolve, 25));
  const navLinks = [...document.querySelectorAll('#masthead-drawer nav a')]
    .filter(a => !a.hidden)
    .map(a => [a.hash, a.textContent]);
  assert.deepEqual(navLinks, [
    ['#knowledge', '知识库'],
    ['#model', '模型设置'],
    ['#mcp', 'MCP 配置'],
    ['#users', '用户管理'],
    ['#smtp', '发信设置'],
    ['#traces', '请求追踪'],
  ]);
  assert.equal(document.querySelector('#title').textContent, '知识库');
  assert.equal(document.querySelector('#masthead-drawer nav a[aria-current="page"]')?.hash, '#knowledge');
  window.location.hash = '#unknown-view';
  window.dispatchEvent(new window.HashChangeEvent('hashchange'));
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(document.querySelector('#title').textContent, '知识库');
  const allowed = new Set(['/api/me', '/api/me/profile', '/api/auth/config', '/api/knowledge/library']);
  assert.equal(seen.every(url => allowed.has(url)), true);
});

test('请求追踪保留实例筛选，显示送达未确认及关联时间线', async t => {
  const ui = setup(t);
  const id = '11111111-1111-1111-1111-111111111111';
  const row = { id, platform: 'web', slot: 'web', started: 1234567890000, outcome: 'unconfirmed' };
  globalThis.fetch = async path => {
    if (path === '/api/traces/' + id) return response({ ...row,
      events: [{ at: row.started, stage: 'delivery', status: 'unconfirmed', detail: {} }] });
    assert.equal(path, '/api/traces?slot=web');
    return response({ rows: [row], next: null });
  };
  await traces(ui, new URLSearchParams('slot=web'));
  assert.match(ui.view.querySelector('tbody').textContent, /送达未确认/u);
  const href = ui.view.querySelector('tbody a').hash;
  ui.view.replaceChildren();
  await traces(ui, new URLSearchParams(href.split('?')[1]));
  assert.match(ui.view.querySelector('ol').textContent, /delivery.*送达未确认/u);
  assert.equal(ui.view.querySelector('a').hash, '#traces?slot=web');
});

test('请求正文仅展开后读取，失败可重试，收起后移除正文', async t => {
  const ui = setup(t);
  const id = '11111111-1111-1111-1111-111111111111';
  let reads = 0;
  let finish;
  globalThis.fetch = async path => {
    if (path === '/api/traces/' + id) {
      return response({ id, platform: 'web', slot: 'web', started: 1234567890000, outcome: 'ended', events: [
        { id: id + ':1', at: 1234567890000, stage: 'model.request', status: 'submitted', bodyStatus: 'stored', detail: {} },
        { id: id + ':2', at: 1234567890000, stage: 'model.response', status: 'received', bodyStatus: 'expired', detail: {} },
      ] });
    }
    assert.equal(path, '/api/traces/' + id + '/events/' + id + ':1/body');
    if (++reads === 1) return new Promise(resolve => { finish = resolve; });
    if (reads === 2) return response({ bodyStatus: 'stored', body: { input: '<img src=x>' } });
    return response({ message: 'Unauthorized' }, 401);
  };
  await traces(ui, new URLSearchParams({ trace: id }));
  const view = ui.view.querySelector('button');
  assert.equal(reads, 0);
  assert.match(ui.view.textContent, /正文已过期/u);
  view.click();
  assert.match(ui.view.textContent, /正在加载正文/u);
  finish(response({ message: 'Unavailable' }, 503));
  await tick();
  assert.equal(view.textContent, '重试加载正文');
  view.click();
  await tick();
  assert.match(ui.view.querySelector('pre').textContent, /<img src=x>/u);
  assert.equal(ui.view.querySelector('img'), null);
  view.click();
  assert.equal(ui.view.querySelector('pre'), null);
  assert.equal(view.getAttribute('aria-expanded'), 'false');
  view.click();
  await tick();
  assert.match(ui.view.textContent, /登录已失效/u);
});

test('旧单模型仅显示密钥状态，连接测试失败后保留输入，测试与保存沿用首字超时并忽略旧搜索设置', async t => {
  const ui = setup(t);
  let probe;
  let saved;
  globalThis.fetch = async (url, opt) => {
    if (!opt.method) return response({
      mode: 'model', text: 'OK', model: 'demo', base: 'https://example.test/v1', revision: 1,
      hasKey: true, protocol: 'responses', ttftTimeoutMs: 42000, webSearch: true,
    });
    if (url === '/api/model/save') {
      saved = JSON.parse(opt.body);
      const { apiKey, ...candidate } = saved.pool[0];
      return response({ ...saved, revision: 2, pool: [{ ...candidate, hasKey: Boolean(apiKey) }] });
    }
    probe = JSON.parse(opt.body);
    return response({ message: '模型连接测试失败' }, 502);
  };
  await model(ui);
  const timeout = () => ui.view.querySelector('[data-field=ttftTimeoutMs]').value;
  assert.equal(timeout(), '42000');
  const secret = document.querySelector('[type=password]');
  assert.equal(secret.value, '');
  assert.match(secret.placeholder, /已配置/);
  secret.value = 'new-key';
  secret.oninput();
  [...document.querySelectorAll('.pool-card button')].find(btn => btn.textContent === '测试连接').click();
  await tick();
  assert.equal(probe.candidate.protocol, 'responses');
  assert.equal(probe.candidate.ttftTimeoutMs, 42000);
  assert.equal(Object.hasOwn(probe.candidate, 'webSearch'), false);
  assert.equal(document.querySelector('[type=password]').value, 'new-key');
  assert.match(document.querySelector('.pool-card-status').textContent, /失败/);

  ui.view.querySelector('[type=submit]').click();
  await tick();
  assert.deepEqual(saved.pool, [probe.candidate]);
  assert.equal(ui.view.querySelector('.model-feedback').dataset.tone, 'success');
  assert.equal(timeout(), '42000');
});

test('回复模式仅提供大模型与知识库，未启用初始配置可引导保存且不暴露固定回复控件', async t => {
  const ui = setup(t);
  let saved = {
    revision: 1, mode: 'fixed', text: '收到', systemPrompt: '你是接待员。',
    pool: [{ id: 'p1', label: '主模型', base: 'https://a.test/v1', model: 'm1', protocol: 'responses', webSearch: true, enabled: true, hasKey: true }],
  };
  const submitted = [];
  globalThis.fetch = async (url, options) => {
    if (!options.method) return response(saved);
    const draft = JSON.parse(options.body);
    submitted.push([url, draft]);
    if (url.endsWith('/save')) {
      saved = {
        ...draft,
        revision: draft.revision + 1,
        pool: (draft.pool ?? saved.pool).map(c => ({ ...c, hasKey: Boolean(c.apiKey || saved.pool.find(p => p.id === c.id)?.hasKey) })),
      };
      return response(saved);
    }
    return response({ ok: true, candidateId: draft.candidate.id, latencyMs: 42 });
  };
  await model(ui);
  const prompt = ui.view.querySelector('textarea[aria-describedby]');
  const mode = ui.view.querySelector('select');
  const notice = ui.view.querySelector('.model-unconfigured-notice');
  assert.deepEqual([...mode.options].map(opt => [opt.value, opt.textContent]), [
    ['model', '大模型回复'],
    ['knowledge', '知识库问答'],
  ]);
  assert.equal(ui.view.querySelectorAll('textarea').length, 1);
  assert.equal(mode.value, 'model');
  assert.equal(notice.hidden, false);
  assert.match(notice.textContent, /尚未启用网页对话模型/);
  assert.equal(prompt.value, saved.systemPrompt);
  prompt.value = '涉及退款时\n请转人工。';
  mode.value = 'knowledge';
  mode.onchange();
  assert.ok(!prompt.disabled && !prompt.parentElement.hidden);
  [...ui.view.querySelectorAll('.pool-card button')].find(btn => btn.textContent === '测试连接').click();
  await tick();
  const [testUrl, testBody] = submitted.pop();
  assert.equal(testUrl, '/api/model/test');
  assert.equal(testBody.systemPrompt, prompt.value);
  assert.equal(testBody.candidate.id, 'p1');
  assert.equal(Object.hasOwn(testBody.candidate, 'webSearch'), false);
  assert.equal(saved.revision, 1);
  assert.match(ui.view.querySelector('.pool-card-status').textContent, /42 ms/);
  prompt.value = '';
  ui.view.querySelector('[type=submit]').click();
  await tick();
  const [saveUrl, saveBody] = submitted.pop();
  assert.equal(saveUrl, '/api/model/save');
  assert.equal(Object.hasOwn(saveBody.pool[0], 'webSearch'), false);
  assert.equal(saveBody.mode, 'knowledge');
  assert.equal(saveBody.text, '收到');
  assert.equal(saveBody.systemPrompt, '');
  assert.equal(saved.systemPrompt, '');
  assert.equal(notice.hidden, true);
  assert.match(ui.view.querySelector('.model > [role=status]').textContent, /已保存/);
});

test('模型池支持添加、排序、协议切换、删除与 401 登录失效处理', async t => {
  const ui = setup(t);
  let authFailure;
  ui.fail = error => { authFailure = error; };
  let step = 0;
  let savedPayload;
  globalThis.fetch = async (url, options) => {
    if (!options.method) return response({ revision: 2, mode: 'model', text: '收到', systemPrompt: '', pool: [] });
    step++;
    if (url.endsWith('/save') && step === 1) {
      savedPayload = JSON.parse(options.body);
      return response({
        ...savedPayload, revision: 3,
        pool: savedPayload.pool.map(item => ({ ...item, hasKey: Boolean(item.apiKey) })),
      });
    }
    return response({ message: '请登录管理员账号' }, 401);
  };
  await model(ui);
  assert.match(ui.view.textContent, /还没有配置候选模型/);
  [...ui.view.querySelectorAll('button')].find(b => b.textContent === '添加第一个候选模型').click();
  [...ui.view.querySelectorAll('button')].find(b => b.textContent === '添加候选模型').click();
  assert.equal(ui.view.querySelectorAll('.pool-card').length, 2);

  const cards = ui.view.querySelectorAll('.pool-card');
  const setVal = (card, selector, value) => {
    const node = card.querySelector(selector);
    node.value = value;
    node.oninput?.();
  };
  setVal(cards[0], 'input[type=url]', 'https://first.test/v1');
  setVal(cards[0], 'input[placeholder*="gpt-4.1"]', 'm-first');
  setVal(cards[1], 'input[type=url]', 'https://second.test/v1');
  setVal(cards[1], 'input[placeholder*="gpt-4.1"]', 'm-second');
  setVal(cards[1], 'input[type=password]', 'k-second');

  const proto2 = cards[1].querySelector('[data-field=protocol]');
  assert.equal(proto2.value, 'chat');
  for (const protocol of ['responses', 'chat', 'responses']) {
    proto2.value = protocol;
    proto2.dispatchEvent(new document.defaultView.Event('change', { bubbles: true }));
    assert.equal(cards[1].querySelectorAll('[role=switch]').length, 1);
    assert.doesNotMatch(cards[1].textContent, /联网搜索|web_search/);
  }

  cards[1].querySelector('button[aria-label="上移候选 2"]').click();
  const reordered = ui.view.querySelectorAll('.pool-card');
  assert.equal(reordered[0].querySelector('input[type=url]').value, 'https://second.test/v1');
  assert.equal(reordered[0].querySelector('.pool-rank').textContent, '#1 主用');

  // Delete second candidate and confirm only #1 remains in DOM and saved payload
  reordered[1].querySelector('button[aria-label="删除候选 2"]').click();
  assert.equal(ui.view.querySelectorAll('.pool-card').length, 1);

  // Save pool
  ui.view.querySelector('[type=submit]').click();
  await tick();
  assert.equal(savedPayload.pool.length, 1);
  assert.equal(savedPayload.pool[0].model, 'm-second');
  assert.equal(savedPayload.pool[0].protocol, 'responses');
  assert.equal(Object.hasOwn(savedPayload.pool[0], 'webSearch'), false);
  assert.equal(savedPayload.pool[0].apiKey, 'k-second');
  assert.equal(ui.view.querySelectorAll('.pool-card')[0].querySelector('[type=password]').value, '');

  // Trigger 401 on test
  [...ui.view.querySelectorAll('.pool-card')[0].querySelectorAll('button')].find(b => b.textContent === '测试连接').click();
  await tick();
  assert.equal(authFailure.status, 401);
});

test('模型表单关闭原生校验、TTFT 步长为 1，且单候选测试就地更新不销毁其他卡片编辑状态', async t => {
  const ui = setup(t);
  let resolveTest;
  globalThis.fetch = async (url, options) => {
    if (!options?.method) {
      return response({
        revision: 1, mode: 'model', text: '收到', systemPrompt: '',
        pool: [
          { id: 'c1', label: '主模型', base: 'https://a.test/v1', model: 'm1', protocol: 'chat', enabled: true, hasKey: true },
          { id: 'c2', label: '备选', base: 'https://b.test/v1', model: 'm2', protocol: 'chat', enabled: true, hasKey: false },
        ],
      });
    }
    if (url.endsWith('/test')) return new Promise(resolve => { resolveTest = resolve; });
    return response({ revision: 2, mode: 'model', text: '收到', systemPrompt: '', pool: [] });
  };
  await model(ui);
  const form = ui.view.querySelector('form.model');
  assert.equal(form.noValidate, true);
  assert.equal(ui.view.querySelector('input[type=number]').step, '1');

  const card2Model = ui.view.querySelectorAll('.pool-card')[1].querySelector('input[placeholder*="gpt-4.1"]');
  card2Model.focus();
  ui.view.querySelector('.pool-card[data-id="c1"] button[data-action=test]').click();
  // Card 2 DOM node and focus remain intact while Card 1 is testing
  assert.equal(ui.view.querySelectorAll('.pool-card')[1].querySelector('input[placeholder*="gpt-4.1"]'), card2Model);
  assert.equal(document.activeElement, card2Model);
  resolveTest(response({ ok: true, candidateId: 'c1', latencyMs: 18 }));
  await tick();
  assert.equal(ui.view.querySelectorAll('.pool-card')[1].querySelector('input[placeholder*="gpt-4.1"]'), card2Model);
  assert.match(ui.view.querySelector('.pool-card[data-id="c1"] .pool-card-status').textContent, /18 ms/);
});

test('自定义下拉框同步选项、支持键盘与点击选择，并跳过禁用项和同步禁用状态', async t => {
  const ui = setup(t);
  const select = document.createElement('select');
  select.setAttribute('aria-label', '测试选项');
  for (const [value, label, disabled] of [['web', '网页', false], ['knowledge', '知识库', true]]) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    option.disabled = disabled;
    select.append(option);
  }
  ui.view.append(enhanceSelect(select));

  const trigger = ui.view.querySelector('.select-trigger');
  const menu = ui.view.querySelector('.select-popover');
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(trigger.querySelector('.select-value').textContent, '网页');
  assert.equal(menu.hidden, true);

  trigger.click();
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  assert.equal(menu.hidden, false);
  const options = [...menu.querySelectorAll('[role=option]')];
  assert.equal(options[1].getAttribute('aria-disabled'), 'true');
  options[1].click();
  assert.equal(select.value, 'web');
  assert.equal(menu.hidden, false);

  const KeyboardEvent = document.defaultView.KeyboardEvent;
  trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(menu.hidden, true);

  ui.view.replaceChildren();
  globalThis.fetch = async () => response({ revision: 1, mode: 'model', text: '收到', systemPrompt: '' });
  await model(ui);
  const modeSelect = ui.view.querySelector('select');
  const modeTrigger = ui.view.querySelector('.select-trigger');
  const modeMenu = ui.view.querySelector('.select-popover');
  modeTrigger.click();
  assert.equal(modeMenu.hidden, false);
  modeTrigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  modeTrigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  assert.equal(modeSelect.value, 'knowledge');
  assert.equal(modeTrigger.querySelector('.select-value').textContent, '知识库问答');
  assert.equal(modeMenu.hidden, true);

  modeSelect.disabled = true;
  await tick();
  assert.equal(modeTrigger.disabled, true);
});

test('请求追踪列表与时间线使用可聚焦有界滚动区，上方筛选保持独立', async t => {
  const ui = setup(t);
  globalThis.fetch = async path => {
    if (path.startsWith('/api/traces/')) {
      return response({
        id: 'trace-1', platform: 'web', slot: 'web', started: 1234567890000, outcome: 'ended',
        events: Array.from({ length: 30 }, (_, i) => ({
          id: `trace-1:${i + 1}`, at: 1234567890000 + i * 1000, stage: `step.${i + 1}`, status: 'ended', detail: {},
        })),
      });
    }
    if (path.startsWith('/api/traces?')) {
      return response({
        rows: Array.from({ length: 30 }, (_, i) => ({
          id: `trace-${i + 1}`, platform: 'web', slot: 'web', started: 1234567890000 - i * 1000, outcome: 'ended',
        })),
        next: 'cursor-2',
      });
    }
    return response({ ok: true });
  };

  // Traces list
  await traces(ui, new URLSearchParams());
  const traceResults = ui.view.querySelector('.trace-results');
  assert.ok(traceResults.classList.contains('bounded-scroll'));
  assert.equal(traceResults.getAttribute('role'), 'region');
  assert.equal(traceResults.tabIndex, 0);
  assert.equal(traceResults.contains(ui.view.querySelector('.trace-filters')), false);

  // Trace timeline
  ui.view.replaceChildren();
  await traces(ui, new URLSearchParams({ trace: 'trace-1' }));
  const timeline = ui.view.querySelector('.trace-timeline');
  assert.ok(timeline.classList.contains('bounded-scroll'));
  assert.equal(timeline.getAttribute('role'), 'region');
  assert.equal(timeline.tabIndex, 0);
  assert.equal(timeline.contains(ui.view.querySelector('.back-link')), false);
});
