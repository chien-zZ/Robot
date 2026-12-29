import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import { model } from '../src/model.js';
import { api } from '../src/ui.js';

function setup(t) {
  const dom = new JSDOM('<div id="view"></div>', { url: 'http://localhost' });
  const originalFetch = globalThis.fetch;
  globalThis.document = dom.window.document;
  globalThis.location = dom.window.location;
  t.after(() => {
    globalThis.fetch = originalFetch;
    dom.window.close();
    delete globalThis.document;
    delete globalThis.location;
  });
  return {
    view: document.querySelector('#view'),
    fresh: () => true,
    fail() {},
  };
}

const json = (value, status = 200) => new Response(JSON.stringify(value), { status });
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

const samplePool = [
  {
    id: 'cand-1', label: '主用 Responses', base: 'https://primary.test/v1',
    model: 'gpt-4.1', protocol: 'responses', webSearch: true, enabled: true,
    ttftTimeoutMs: 12000, hasKey: true,
  },
  {
    id: 'cand-2', label: '备选 Chat', base: 'https://backup.test/v1',
    model: 'deepseek-chat', protocol: 'chat', webSearch: false, enabled: true,
    hasKey: true,
  },
];

test('模型池加载中状态与单候选测试、保存的进行中及完成态反馈清晰且可防重', async t => {
  const ui = setup(t);
  const testGate = Promise.withResolvers();
  const saveGate = Promise.withResolvers();
  globalThis.fetch = async (url, options) => {
    if (!options?.method) return json({ revision: 1, mode: 'model', text: '收到', systemPrompt: '', pool: samplePool });
    if (url === '/api/model/test') return testGate.promise;
    return saveGate.promise;
  };
  await model(ui);

  const testBtn = ui.view.querySelector('.pool-card[data-id="cand-1"] button[data-action=test]');
  const cardStatus = ui.view.querySelector('.pool-card[data-id="cand-1"] .pool-card-status');
  testBtn.click();
  assert.equal(testBtn.disabled, true);
  assert.equal(testBtn.textContent, '测试中…');
  assert.equal(cardStatus.dataset.tone, 'busy');
  assert.match(cardStatus.textContent, /正在测试/);

  testGate.resolve(json({ ok: true, candidateId: 'cand-1', latencyMs: 85 }));
  await tick();
  assert.equal(testBtn.disabled, false);
  assert.equal(testBtn.textContent, '测试连接');
  assert.equal(cardStatus.dataset.tone, 'success');
  assert.match(cardStatus.textContent, /85 ms/);

  const saveBtn = ui.view.querySelector('button[type=submit]');
  const feedback = ui.view.querySelector('.model > [role=status]');
  saveBtn.click();
  assert.equal(saveBtn.disabled, true);
  assert.equal(feedback.dataset.tone, 'busy');
  assert.match(feedback.textContent, /正在保存/);

  saveGate.resolve(json({ revision: 2, mode: 'model', text: '收到', systemPrompt: '', pool: samplePool }));
  await tick();
  assert.equal(saveBtn.disabled, false);
  assert.equal(feedback.dataset.tone, 'success');
  assert.match(feedback.textContent, /设置已保存/);
});

test('保存区分 422 校验错误、403 拒绝、网络错误与 401 失效，保留输入且支持修复重试', async t => {
  const ui = setup(t);
  const failures = [];
  ui.fail = error => failures.push(error);
  const saveQueue = [
    () => json({
      message: '更换基础地址后请重新输入 API Key',
      field: 'apiKey', candidateIndex: 0, candidateId: 'cand-1',
    }, 422),
    () => json({ message: '请从本地管理页面提交' }, 403),
    () => Promise.reject(new TypeError('Failed to fetch')),
    () => json({ message: '请登录管理员账号' }, 401),
    body => json({
      ...body, revision: 2,
      pool: body.pool.map(item => ({ ...item, hasKey: Boolean(item.apiKey || item.id === 'cand-2') })),
    }),
  ];
  globalThis.fetch = async (url, options) => {
    if (!options?.method) return json({ revision: 1, mode: 'model', text: '收到', systemPrompt: '', pool: samplePool });
    assert.equal(url, '/api/model/save');
    return saveQueue.shift()(JSON.parse(options.body));
  };
  await model(ui);

  const baseInput = ui.view.querySelector('.pool-card[data-id="cand-1"] input[type=url]');
  baseInput.value = 'https://moved.test/v1';
  baseInput.oninput();
  const saveBtn = ui.view.querySelector('button[type=submit]');
  const feedback = ui.view.querySelector('.model > [role=status]');

  // 422 validation error (base changed without apiKey) maps inline onto card 1 + apiKey field
  saveBtn.click();
  await tick();
  assert.equal(feedback.dataset.tone, 'error');
  assert.match(feedback.textContent, /候选 #1（主用 Responses）：更换基础地址后请重新输入 API Key/);
  const card1Status = ui.view.querySelector('.pool-card[data-id="cand-1"] .pool-card-status');
  const card1Key = ui.view.querySelector('.pool-card[data-id="cand-1"] input[data-field="apiKey"]');
  assert.equal(card1Status.dataset.tone, 'error');
  assert.equal(card1Status.textContent, '更换基础地址后请重新输入 API Key');
  assert.equal(card1Key.getAttribute('aria-invalid'), 'true');
  assert.equal(card1Key.getAttribute('aria-describedby'), card1Status.id);
  assert.equal(document.activeElement, card1Key);
  assert.equal(baseInput.value, 'https://moved.test/v1');
  assert.equal(failures.length, 0);

  // 403 forbidden
  saveBtn.click();
  await tick();
  assert.equal(feedback.dataset.tone, 'error');
  assert.equal(feedback.textContent, '请从本地管理页面提交');
  assert.equal(failures.length, 0);

  // Network error shows localized Chinese copy instead of raw English "Failed to fetch"
  saveBtn.click();
  await tick();
  assert.equal(feedback.dataset.tone, 'error');
  assert.equal(feedback.textContent, '网络连接失败，请检查本地服务或网络后重试');
  assert.equal(failures.length, 0);

  // 401 unauthorized triggers ui.fail
  saveBtn.click();
  await tick();
  assert.equal(feedback.dataset.tone, 'error');
  assert.equal(feedback.textContent, '请登录管理员账号');
  assert.equal(failures.length, 1);
  assert.equal(failures[0].status, 401);

  // Retry after providing new API key succeeds
  const keyInput = ui.view.querySelector('.pool-card[data-id="cand-1"] input[type=password]');
  keyInput.value = 'fresh-secret-key';
  keyInput.oninput();
  saveBtn.click();
  await tick();
  assert.equal(feedback.dataset.tone, 'success');
  assert.match(feedback.textContent, /设置已保存/);
  assert.equal(ui.view.querySelector('.pool-card[data-id="cand-1"] input[type=password]').value, '');
});

test('单候选测试区分 502、422、403、网络错误与 401，支持重试且主用故障不阻塞保存', async t => {
  const ui = setup(t);
  const failures = [];
  ui.fail = error => failures.push(error);
  const testQueue = [
    () => json({ message: '模型连接测试失败，请检查地址、模型名称、协议和 API Key' }, 502),
    () => json({ message: '首字超时需为 3000–120000 毫秒的整数' }, 422),
    () => json({ message: '请从本地管理页面提交' }, 403),
    () => Promise.reject(new TypeError('network down')),
    () => json({ ok: true, candidateId: 'cand-1', latencyMs: 63 }),
  ];
  const calls = [];
  globalThis.fetch = async (url, options) => {
    if (!options?.method) return json({ revision: 1, mode: 'model', text: '收到', systemPrompt: '', pool: samplePool });
    calls.push(url);
    if (url === '/api/model/test') return testQueue.shift()();
    const body = JSON.parse(options.body);
    return json({ ...body, revision: 2, pool: body.pool.map(item => ({ ...item, hasKey: true })) });
  };
  await model(ui);

  const card1 = ui.view.querySelector('.pool-card[data-id="cand-1"]');
  const testBtn = card1.querySelector('button[data-action=test]');
  const status = card1.querySelector('.pool-card-status');

  const expected = [
    '模型连接测试失败，请检查地址、模型名称、协议和 API Key',
    '首字超时需为 3000–120000 毫秒的整数',
    '请从本地管理页面提交',
    '网络连接失败，请检查本地服务或网络后重试',
  ];
  for (const message of expected) {
    testBtn.click();
    await tick();
    assert.equal(status.dataset.tone, 'error');
    assert.equal(status.textContent, message);
    assert.equal(testBtn.disabled, false);
  }
  assert.equal(new Set(expected).size, 4);
  assert.equal(failures.length, 0);

  // Retry succeeds
  testBtn.click();
  await tick();
  assert.equal(status.dataset.tone, 'success');
  assert.match(status.textContent, /63 ms/);

  // Decoupled save works without extra /test calls
  const testCallsBeforeSave = calls.filter(url => url === '/api/model/test').length;
  ui.view.querySelector('button[type=submit]').click();
  await tick();
  assert.equal(calls.filter(url => url === '/api/model/test').length, testCallsBeforeSave);
  assert.equal(calls.at(-1), '/api/model/save');
  assert.match(ui.view.querySelector('.model > [role=status]').textContent, /设置已保存/);
});

test('初始加载失败保留各自状态码与错误消息（401、403、502、网络错误）供外层处理', async t => {
  const cases = [
    [() => json({ message: '请登录管理员账号' }, 401), 401, '请登录管理员账号'],
    [() => json({ message: '无权访问模型配置' }, 403), 403, '无权访问模型配置'],
    [() => json({ message: '后台暂时无法完成操作' }, 502), 502, '后台暂时无法完成操作'],
    [() => Promise.reject(new TypeError('Failed to fetch')), undefined, '网络连接失败，请检查本地服务或网络后重试'],
  ];
  for (const [respond, status, message] of cases) {
    const ui = setup(t);
    globalThis.fetch = async () => respond();
    await assert.rejects(() => model(ui), err => err.status === status && err.message === message);
    assert.equal(ui.view.children.length, 0);
  }
});

test('启用开关切换主用标记、顺序边界禁用、最大候选上限与迟到测试不覆盖保存结果', async t => {
  const ui = setup(t);
  const delayedTest = Promise.withResolvers();
  globalThis.fetch = async (url, options) => {
    if (!options?.method) return json({ revision: 1, mode: 'model', text: '收到', systemPrompt: '', pool: samplePool });
    if (url === '/api/model/test') return delayedTest.promise;
    const body = JSON.parse(options.body);
    return json({ ...body, revision: 2, pool: body.pool.map(item => ({ ...item, hasKey: true })) });
  };
  await model(ui);

  // Boundary disabled state on reorder buttons
  const cards = ui.view.querySelectorAll('.pool-card');
  assert.equal(cards[0].querySelector('button[aria-label="上移候选 1"]').disabled, true);
  assert.equal(cards[0].querySelector('button[aria-label="下移候选 1"]').disabled, false);
  assert.equal(cards[1].querySelector('button[aria-label="下移候选 2"]').disabled, true);

  // Disabling candidate 1 promotes candidate 2 to primary
  const toggle1 = cards[0].querySelector('input[aria-label="启用候选 1"]');
  toggle1.checked = false;
  toggle1.onchange();
  const afterDisable = ui.view.querySelectorAll('.pool-card');
  assert.equal(afterDisable[0].dataset.enabled, 'false');
  assert.equal(afterDisable[0].querySelector('.pool-rank').textContent, '#1 已停用');
  assert.equal(afterDisable[0].querySelector('.pool-rank').dataset.role, 'disabled');
  assert.equal(afterDisable[1].querySelector('.pool-rank').textContent, '#2 主用');
  assert.equal(afterDisable[1].querySelector('.pool-rank').dataset.primary, 'true');
  assert.equal(afterDisable[1].querySelector('.pool-rank').dataset.role, 'primary');

  // Reorder down moves candidate 1 below candidate 2
  afterDisable[0].querySelector('button[aria-label="下移候选 1"]').click();
  const afterMove = ui.view.querySelectorAll('.pool-card');
  assert.equal(afterMove[0].dataset.id, 'cand-2');
  assert.equal(afterMove[0].querySelector('.pool-rank').textContent, '#1 主用');
  assert.equal(afterMove[1].dataset.id, 'cand-1');
  assert.equal(afterMove[1].querySelector('.pool-rank').textContent, '#2 已停用');

  // Stale in-flight test resolved after save does not overwrite fresh saved card status
  afterMove[0].querySelector('button[data-action=test]').click();
  ui.view.querySelector('button[type=submit]').click();
  await tick();
  delayedTest.resolve(json({ ok: true, candidateId: 'cand-2', latencyMs: 99 }));
  await tick();
  assert.equal(ui.view.querySelector('.pool-card[data-id="cand-2"] .pool-card-status').textContent, '');

  // Max pool limit (10) disables add button
  const addBtn = [...ui.view.querySelectorAll('button')].find(btn => btn.textContent === '添加候选模型');
  while (ui.view.querySelectorAll('.pool-card').length < 10) addBtn.click();
  assert.equal(ui.view.querySelectorAll('.pool-card').length, 10);
  assert.equal(addBtn.disabled, true);
});

test('空模型池仅显示一个添加入口，添加后恢复顶部按钮，删空后再次收敛为单一入口', async t => {
  const ui = setup(t);
  globalThis.fetch = async () => json({ revision: 1, mode: 'model', text: '收到', systemPrompt: '', pool: [] });
  await model(ui);

  const visibleAddButtons = () => [...ui.view.querySelectorAll('button')]
    .filter(btn => !btn.hidden && btn.textContent.includes('添加'));
  const headerAdd = ui.view.querySelector('.model-section-head button');

  assert.equal(headerAdd.hidden, true);
  assert.deepEqual(visibleAddButtons().map(btn => btn.textContent), ['添加第一个候选模型']);

  visibleAddButtons()[0].click();
  assert.equal(headerAdd.hidden, false);
  assert.equal(ui.view.querySelector('.pool-empty'), null);
  assert.deepEqual(visibleAddButtons().map(btn => btn.textContent), ['添加候选模型']);

  ui.view.querySelector('button[aria-label="删除候选 1"]').click();
  assert.equal(headerAdd.hidden, true);
  assert.ok(ui.view.querySelector('.pool-empty'));
  assert.deepEqual(visibleAddButtons().map(btn => btn.textContent), ['添加第一个候选模型']);
});

test('首次加载 GET /api/model 期间展示加载状态，成功后替换，失败后移除且不污染已切换视图', async t => {
  const ui = setup(t);
  const okGate = Promise.withResolvers();
  globalThis.fetch = () => okGate.promise;
  const okTask = model(ui);
  assert.ok(ui.view.querySelector('.model-loading[aria-busy="true"]'));
  assert.match(ui.view.querySelector('.model-loading [role=status]').textContent, /正在加载模型配置/);

  okGate.resolve(json({ revision: 1, mode: 'model', text: '收到', systemPrompt: '', pool: samplePool }));
  await okTask;
  assert.equal(ui.view.querySelector('.model-loading'), null);
  assert.ok(ui.view.querySelector('form.model'));

  const errGate = Promise.withResolvers();
  globalThis.fetch = () => errGate.promise;
  const errTask = model(ui);
  assert.ok(ui.view.querySelector('.model-loading[aria-busy="true"]'));
  errGate.resolve(json({ message: '后台暂时无法完成操作' }, 502));
  await assert.rejects(() => errTask, err => err.status === 502);
  assert.equal(ui.view.querySelector('.model-loading'), null);
  assert.equal(ui.view.children.length, 0);

  // Stale request after navigating away must not touch replacement content
  let active = true;
  ui.fresh = () => active;
  const staleGate = Promise.withResolvers();
  globalThis.fetch = () => staleGate.promise;
  const staleTask = model(ui);
  assert.ok(ui.view.querySelector('.model-loading'));
  active = false;
  ui.view.textContent = '其他页面';
  staleGate.resolve(json({ message: '后台暂时无法完成操作' }, 502));
  await assert.rejects(() => staleTask, err => err.status === 502);
  assert.equal(ui.view.textContent, '其他页面');
});

test('保存与测试 422 仅依赖结构化 field/candidateIndex 定位，不匹配文案关键词，无 field 仅显示底部摘要', async t => {
  const ui = setup(t);
  const saveQueue = [
    () => json({ message: '任意自定义报错文案', field: 'ttftTimeoutMs', candidateIndex: 1, candidateId: 'cand-2' }, 422),
    () => json({ message: '至少启用一个', field: 'pool' }, 422),
    () => json({ message: '提示词不合法', field: 'systemPrompt' }, 422),
    () => json({ message: '更换基础地址后请重新输入 API Key' }, 422),
  ];
  globalThis.fetch = async (url, options) => {
    if (!options?.method) return json({ revision: 1, mode: 'model', text: '收到', systemPrompt: '', pool: samplePool });
    if (url === '/api/model/test') {
      return json({ message: '测试校验失败', field: 'base', candidateIndex: 0, candidateId: 'cand-1' }, 422);
    }
    return saveQueue.shift()();
  };
  await model(ui);

  const card1 = ui.view.querySelector('.pool-card[data-id="cand-1"]');
  const card2 = ui.view.querySelector('.pool-card[data-id="cand-2"]');
  const ttft2 = card2.querySelector('input[data-field="ttftTimeoutMs"]');
  const feedback = ui.view.querySelector('.model > [role=status]');
  const saveBtn = ui.view.querySelector('button[type=submit]');

  // Arbitrary message + structured field/candidateIndex highlights card 2 ttftTimeoutMs
  saveBtn.click();
  await tick();
  assert.equal(ttft2.getAttribute('aria-invalid'), 'true');
  assert.equal(card2.querySelector('.pool-card-status').textContent, '任意自定义报错文案');
  assert.equal(card1.querySelector('.pool-card-status').textContent, '');
  assert.match(feedback.textContent, /候选 #2（备选 Chat）：任意自定义报错文案/);

  // Editing offending field clears aria-invalid and validation status
  ttft2.value = '15000';
  ttft2.oninput();
  assert.equal(ttft2.getAttribute('aria-invalid'), null);
  assert.equal(card2.querySelector('.pool-card-status').textContent, '');

  // Pool-level 422 (field: 'pool', no candidate keys) -> bottom summary only
  saveBtn.click();
  await tick();
  assert.equal(feedback.textContent, '至少启用一个');
  assert.equal(ui.view.querySelector('[aria-invalid="true"]'), null);

  // General 422 (field: 'systemPrompt') highlights prompt textarea
  const prompt = ui.view.querySelector('textarea[aria-describedby]');
  saveBtn.click();
  await tick();
  assert.equal(prompt.getAttribute('aria-invalid'), 'true');
  assert.equal(feedback.textContent, '提示词不合法');
  prompt.value = '新提示词';
  prompt.oninput();
  assert.equal(prompt.getAttribute('aria-invalid'), null);

  // Missing field on 422 (even with Chinese keywords) -> falls back to summary only without guessing
  saveBtn.click();
  await tick();
  assert.equal(feedback.textContent, '更换基础地址后请重新输入 API Key');
  assert.equal(ui.view.querySelector('[aria-invalid="true"]'), null);
  assert.equal(card1.querySelector('.pool-card-status').textContent, '');

  // Per-candidate /api/model/test 422 with field highlights that card's field
  card1.querySelector('button[data-action=test]').click();
  await tick();
  assert.equal(card1.querySelector('input[data-field="base"]').getAttribute('aria-invalid'), 'true');
  assert.equal(card1.querySelector('.pool-card-status').textContent, '测试校验失败');
});

test('ui.api 仅在 422 保留结构化定位字段，并映射网络失败、非 JSON 代理页和缺省错误体', async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  globalThis.fetch = async () => json({
    message: '校验失败', field: 'apiKey', candidateIndex: 1, candidateId: 'c2', ignored: 'x',
  }, 422);
  await assert.rejects(() => api('model/save', {}), err =>
    err.status === 422 && err.field === 'apiKey' && err.candidateIndex === 1
    && err.candidateId === 'c2' && err.ignored === undefined);

  globalThis.fetch = async () => json({ message: '无权', field: 'apiKey', candidateIndex: 0, candidateId: 'c1' }, 403);
  await assert.rejects(() => api('bots'), err =>
    err.status === 403 && err.message === '无权'
    && err.field === undefined && err.candidateIndex === undefined && err.candidateId === undefined);

  globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
  await assert.rejects(() => api('model'), err =>
    err.status === undefined && err.kind === 'network' && err.message === '网络连接失败，请检查本地服务或网络后重试');

  globalThis.fetch = async () => new Response('<html>502 Bad Gateway</html>', { status: 502 });
  await assert.rejects(() => api('model'), err =>
    err.status === 502 && err.kind === 'invalid_response' && err.message.includes('HTTP 502') && !/SyntaxError|Unexpected/i.test(err.message));

  globalThis.fetch = async () => new Response('<html>not json</html>', { status: 200 });
  await assert.rejects(() => api('model'), err =>
    err.status === undefined && err.kind === 'invalid_response' && err.message.includes('无法解析'));

  globalThis.fetch = async () => json({}, 403);
  await assert.rejects(() => api('model'), err => err.status === 403 && err.message === '当前会话无权执行此操作');
});

test('删除候选提供可撤销横幅并按原位置与原输入恢复，保存后清空撤销状态', async t => {
  const ui = setup(t);
  globalThis.fetch = async (url, options) => {
    if (!options?.method) return json({ revision: 1, mode: 'model', text: '收到', systemPrompt: '', pool: samplePool });
    const body = JSON.parse(options.body);
    return json({ ...body, revision: 2, pool: body.pool.map(item => ({ ...item, hasKey: true })) });
  };
  await model(ui);

  // Edit card 1 apiKey before deleting to ensure draft fields survive undo
  const card1Key = ui.view.querySelector('.pool-card[data-id="cand-1"] input[data-field="apiKey"]');
  card1Key.value = 'draft-unsaved-key';
  card1Key.oninput();

  // Balanced 6-col grid classes on each card (3+3, 4+2, 3+3)
  const spans = [...ui.view.querySelectorAll('.pool-card[data-id="cand-1"] .pool-grid label')]
    .map(label => label.className);
  assert.deepEqual(spans, ['pool-span-3', 'pool-span-3', 'pool-span-4', 'pool-span-2', 'pool-span-3', 'pool-span-3']);

  ui.view.querySelector('button[aria-label="删除候选 1"]').click();
  assert.equal(ui.view.querySelectorAll('.pool-card').length, 1);
  const undoBar = ui.view.querySelector('.pool-undo');
  assert.equal(undoBar.hidden, false);
  assert.match(undoBar.textContent, /已移除候选「主用 Responses」/);
  const undoBtn = [...undoBar.querySelectorAll('button')].find(btn => btn.textContent === '撤销删除');
  assert.equal(document.activeElement, undoBtn);

  // Undo restores candidate 1 at index 0 with draft apiKey intact
  undoBtn.click();
  assert.equal(undoBar.hidden, true);
  const restoredCards = ui.view.querySelectorAll('.pool-card');
  assert.equal(restoredCards.length, 2);
  assert.equal(restoredCards[0].dataset.id, 'cand-1');
  assert.equal(restoredCards[0].querySelector('input[data-field="apiKey"]').value, 'draft-unsaved-key');

  // Deleting again and saving commits removal and clears undo bar
  ui.view.querySelector('button[aria-label="删除候选 2"]').click();
  assert.equal(ui.view.querySelector('.pool-undo').hidden, false);
  ui.view.querySelector('button[type=submit]').click();
  await tick();
  assert.equal(ui.view.querySelector('.pool-undo').hidden, true);
});

test('已登录态遇到 401 退回登录页时展示会话过期提示', async t => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const appBundle = buildSync({
    entryPoints: [fileURLToPath(new URL('../src/app.js', import.meta.url))],
    bundle: true, format: 'esm', write: false,
  }).outputFiles[0].text;
  const dom = new JSDOM(html, { url: 'http://localhost/#model', runScripts: 'outside-only' });
  const { window } = dom;
  const { document } = window;
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  t.after(() => dom.window.close());

  window.fetch = async (url, options) => {
    if (url === '/api/me') return json({ id: 'a1', email: 'admin@example.test', role: 'admin' });
    if (url === '/api/me/profile') return json({ displayName: '管理员', avatarUrl: null });
    if (url === '/api/auth/config') return json({}, 404);
    if (url === '/api/bots') return json([]);
    if (url === '/api/model' && !options?.method) {
      return json({ revision: 1, mode: 'model', text: '收到', systemPrompt: '', pool: samplePool });
    }
    return json({ message: '请登录管理员账号' }, 401);
  };
  window.eval('"use strict";\n' + appBundle);
  await tick();
  await tick();
  assert.equal(document.querySelector('#shell').hidden, false);

  document.querySelector('form.model button[type=submit]').click();
  await tick();
  await tick();
  assert.equal(document.querySelector('#shell').hidden, true);
  assert.equal(document.querySelector('#login').hidden, false);
  assert.match(document.querySelector('#login-error').textContent, /登录会话已过期/);
});
