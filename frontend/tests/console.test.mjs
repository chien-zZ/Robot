import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { directory } from '../src/directory.js';
import { model } from '../src/model.js';
import { robots } from '../src/robots.js';
import { traces } from '../src/traces.js';
import { enhanceSelect } from '../src/select.js';
import { visibleRows } from '../src/ui.js';

function setup(t) {
  const dom = new JSDOM('<div id="view"></div>', { url: 'http://localhost' });
  const original = globalThis.fetch;
  globalThis.document = dom.window.document;
  globalThis.location = dom.window.location;
  t.after(() => { globalThis.fetch = original; dom.window.close(); delete globalThis.document; delete globalThis.location; });
  const selected = { slot: 'qq-01', online: true, enabled: true, account: '101', nickname: '测试甲', bound: { account: '101', enabled: true } };
  const other = { ...selected, slot: 'qq-02', account: '202', nickname: '测试乙' };
  return { selected, bots: [selected, other], view: document.querySelector('#view'), fresh: () => true,
    run: fn => fn(), poll() {}, select() {}, reload() {}, fail() {} };
}
const response = (value, status = 200) => new Response(JSON.stringify(value), { status });
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

test('请求追踪保留实例筛选，显示送达未确认及关联时间线', async t => {
  const ui = setup(t);
  const id = '11111111-1111-1111-1111-111111111111';
  const row = { id, platform: 'qq', slot: 'qq-01', started: 1234567890000, outcome: 'unconfirmed' };
  globalThis.fetch = async path => {
    if (path === '/api/traces/' + id) return response({ ...row,
      events: [{ at: row.started, stage: 'delivery', status: 'unconfirmed', detail: {} }] });
    assert.equal(path, '/api/traces?slot=qq-01');
    return response({ rows: [row], next: null });
  };
  await traces(ui, new URLSearchParams('slot=qq-01'));
  assert.match(ui.view.querySelector('tbody').textContent, /送达未确认/u);
  const href = ui.view.querySelector('tbody a').hash;
  ui.view.replaceChildren();
  await traces(ui, new URLSearchParams(href.split('?')[1]));
  assert.match(ui.view.querySelector('ol').textContent, /delivery.*送达未确认/u);
  assert.equal(ui.view.querySelector('a').hash, '#traces?slot=qq-01');
});

test('请求正文仅展开后读取，失败可重试，收起后移除正文', async t => {
  const ui = setup(t);
  const id = '11111111-1111-1111-1111-111111111111';
  let reads = 0;
  let finish;
  globalThis.fetch = async path => {
    if (path === '/api/traces/' + id) {
      return response({ id, platform: 'qq', slot: 'qq-01', started: 1234567890000, outcome: 'ended', events: [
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

test('微信取码失败就地显示原因，重试提交新登录请求', async t => {
  const ui = setup(t);
  ui.selected = { ...ui.selected, slot: 'wechat-01', platform: 'wechat', online: false, enabled: false,
    nickname: '', account: '', bound: { account: '', enabled: false }, login: { state: 'failed', message: '登录失败（login_failed）', canRetry: true } };
  ui.bots = [ui.selected];
  let attempts = 0;
  globalThis.fetch = async (path, options) => {
    assert.equal(path, '/api/bots/wechat-01/login');
    assert.equal(options.method, 'POST');
    attempts++;
    return response({ ok: true });
  };
  robots(ui);
  assert.match(ui.view.querySelector('[role=status]').textContent, /login_failed/);
  assert.match(ui.view.querySelector('.remove-control').textContent, /删除实例/);
  const retry = [...ui.view.querySelectorAll('button')].find(node => node.textContent === '重试获取二维码');
  retry.click();
  assert.equal(retry.disabled, true);
  await tick();
  assert.equal(attempts, 1);
});

function stubDialog(dialog) {
  dialog.showModal = () => dialog.setAttribute('open', '');
  dialog.close = () => {
    if (!dialog.hasAttribute('open')) return;
    dialog.removeAttribute('open');
    dialog.dispatchEvent(new document.defaultView.Event('close'));
  };
  return dialog;
}

test('点击添加按钮弹出平台选择，取消不创建，选择微信确认后提交并选中新实例', async t => {
  const ui = setup(t);
  ui.bots = [];
  ui.selected = undefined;
  let selected;
  let requests = 0;
  ui.select = id => { selected = id; };
  globalThis.fetch = async (path, options) => {
    requests++;
    assert.equal(path, '/api/bots/add');
    assert.deepEqual(JSON.parse(options.body), { platform: 'wechat' });
    return response({ slot: 'wechat-01' });
  };
  robots(ui);
  assert.match(ui.view.textContent, /还没有机器人实例/);
  assert.equal(ui.view.querySelector('.account-list select'), null);
  const opener = [...ui.view.querySelectorAll('button')].find(node => node.textContent === '添加');
  const dialog = stubDialog(ui.view.querySelector('.add-instance-dialog'));
  opener.click();
  assert.equal(dialog.open, true);
  assert.equal(dialog.querySelector('input[value="qq"]').checked, true);
  assert.equal(dialog.querySelector('input[value="wechat"]').disabled, false);
  assert.equal(dialog.querySelector('[type=submit]').textContent, '确认');

  [...dialog.querySelectorAll('button')].find(node => node.textContent === '取消').click();
  assert.equal(dialog.open, false);
  assert.equal(requests, 0);
  assert.equal(document.activeElement, opener);

  opener.click();
  const wechatRadio = dialog.querySelector('input[value="wechat"]');
  wechatRadio.checked = true;
  dialog.querySelector('[type=submit]').click();
  await tick();
  assert.equal(requests, 1);
  assert.equal(dialog.open, false);
  assert.equal(selected, 'wechat-01');
});

test('添加弹窗沿用微信单实例禁用规则，失败保留弹窗并支持重试', async t => {
  const ui = setup(t);
  ui.bots = [{ ...ui.selected, slot: 'wechat-01', platform: 'wechat', nickname: '微信测试' }];
  ui.selected = ui.bots[0];
  let attempts = 0;
  let selected;
  ui.select = id => { selected = id; };
  globalThis.fetch = async (path, options) => {
    assert.equal(path, '/api/bots/add');
    assert.deepEqual(JSON.parse(options.body), { platform: 'qq' });
    return ++attempts === 1 ? response({ message: '实例启动失败' }, 503) : response({ slot: 'qq-02' });
  };
  robots(ui);
  const opener = [...ui.view.querySelectorAll('button')].find(node => node.textContent === '添加');
  const dialog = stubDialog(ui.view.querySelector('.add-instance-dialog'));
  opener.click();
  const wechatRadio = dialog.querySelector('input[value="wechat"]');
  assert.equal(wechatRadio.disabled, true);
  assert.match(dialog.textContent, /已有微信实例/);

  dialog.querySelector('[type=submit]').click();
  await tick();
  assert.equal(dialog.open, true);
  assert.match(dialog.querySelector('[role=alert]').textContent, /实例启动失败/);

  dialog.querySelector('[type=submit]').click();
  await tick();
  assert.equal(dialog.open, false);
  assert.equal(selected, 'qq-02');
});

test('删除对话框绑定选中实例，取消不提交，失败可重试，删空仍可添加', async t => {
  const ui = setup(t);
  robots(ui);
  const dialog = stubDialog(document.querySelector('.remove-control dialog'));
  const opener = document.querySelector('.remove-control > button');
  let attempts = 0, reloads = 0;
  ui.reload = () => { reloads++; };
  globalThis.fetch = async (url, options) => {
    assert.equal(url, '/api/bots/qq-01/delete');
    assert.deepEqual(JSON.parse(options.body), { account: '101', binding: '101', confirmSlot: 'qq-01' });
    return ++attempts === 1 ? response({ message: '删除未完成' }, 503) : response({ ok: true });
  };
  opener.click();
  assert.equal(document.activeElement.textContent, '取消');
  document.activeElement.click();
  assert.equal(attempts, 0);
  opener.click();
  dialog.querySelector('.danger').click();
  await tick();
  assert.match(dialog.textContent, /删除未完成/);
  dialog.querySelector('.danger').click();
  await tick();
  assert.equal(reloads, 1);
  ui.view.replaceChildren();
  robots({ ...ui, selected: undefined, bots: [] });
  assert.match(ui.view.textContent, /添加/);
  assert.equal(ui.view.querySelector('.remove-control'), null);
});

test('机器人列表直接展示全部 QQ 与微信实例且无平台切换器，选中账号在详情中提供操作', t => {
  const ui = setup(t);
  const wechat = { ...ui.selected, slot: 'wechat-01', platform: 'wechat', account: 'wx-1', nickname: '微信测试' };
  ui.bots = [ui.selected, wechat];
  robots(ui);
  const list = ui.view.querySelector('.account-list');
  assert.equal(list.querySelector('select'), null);
  assert.equal(list.querySelector('.select-trigger'), null);
  const table = document.querySelector('.account-table');
  assert.deepEqual(Array.from(table.tHead.rows[0].cells, cell => cell.textContent), ['实例名称', '平台', '状态']);
  assert.equal(table.tBodies[0].rows.length, 2);
  const selected = table.querySelector('[aria-pressed=true]');
  assert.equal(selected.querySelector('strong').textContent, '测试甲');
  assert.equal(selected.closest('tr').cells[1].textContent, 'QQ');
  assert.equal(selected.closest('tr').cells[2].textContent, '回复已授权');
  assert.equal(table.tBodies[0].rows[1].cells[1].textContent, '微信');
  assert.match(ui.view.querySelector('.robot-detail').textContent, /暂停自动回复/);
  assert.match(list.textContent, /添加/);
});

test('离开实例后，旧轮询的响应不会刷新当前视图', async t => {
  const ui = setup(t);
  let current = true;
  let reloads = 0;
  let refreshStatus;
  let finish;
  ui.fresh = () => current;
  ui.poll = (_, action) => { refreshStatus = action; };
  ui.reload = () => { reloads++; };
  globalThis.fetch = () => new Promise(resolve => { finish = resolve; });
  robots(ui);

  const pending = refreshStatus();
  current = false;
  finish(response([{ ...ui.selected, enabled: false }, ui.bots[1]]));
  await pending;

  assert.equal(reloads, 0);
});

test('联系人按备注、昵称与号码搜索，失败时恢复已保存的开关', async t => {
  const ui = setup(t);
  const rows = [{ id: '301', name: '小明备注', nickname: 'Ming', enabled: false }];
  let failure, payload;
  ui.fail = error => { failure = error; };
  globalThis.fetch = async (_, options) => {
    if (!options.method) return response(rows);
    payload = JSON.parse(options.body);
    return response({ message: '连接丢失' }, 503);
  };
  await directory(ui, { kind: 'friends', term: '' });
  const toggle = document.querySelector('[role=switch]');
  toggle.checked = true;
  await toggle.onchange();
  assert.equal(toggle.checked, false);
  assert.equal(failure.status, 503);
  assert.deepEqual(payload, { account: '101', kind: 'friends', target: '301', enabled: true });
  for (const term of ['小明', 'ming', '301']) assert.equal(visibleRows(rows, term).length, 1);
  const search = document.querySelector('[type=search]');
  search.value = '找不到';
  search.oninput();
  assert.match(ui.view.textContent, /没有匹配/);
});

for (const kind of ['friends', 'groups']) {
  test(kind + ' 清理记忆绑定所选行，取消不提交，失败可重试，成功保留开关', async t => {
    const ui = setup(t);
    const requests = [];
    globalThis.fetch = async (path, options) => {
      if (!options.method) return response([{ id: '1', name: '同名', enabled: false }, { id: '2', name: '同名', enabled: true }]);
      requests.push([path, JSON.parse(options.body)]);
      return requests.length === 1 ? response({ message: '登录账号已改变，请刷新' }, 409) : response({ ok: true });
    };
    await directory(ui, { kind, term: '' });
    const row = ui.view.querySelectorAll('.contact')[1];
    const opener = row.querySelector('button[aria-label$="清理记忆"]');
    const dialog = ui.view.querySelector('dialog');
    dialog.showModal = () => dialog.setAttribute('open', '');
    dialog.close = () => dialog.removeAttribute('open');
    opener.click();
    assert.match(dialog.textContent, kind === 'groups' ? /群聊“同名”/ : /好友“同名”/);
    assert.ok(dialog.textContent.includes('2'));
    assert.equal(document.activeElement.textContent, '取消');
    document.activeElement.click();
    assert.equal(requests.length, 0);
    opener.click();
    const confirm = dialog.querySelector('.danger');
    confirm.click();
    assert.ok(confirm.disabled);
    await tick();
    assert.match(dialog.textContent, /登录账号已改变/);
    confirm.click();
    await tick();
    assert.equal(dialog.open, false);
    assert.deepEqual(requests[1], ['/api/bots/qq-01/clear-memory', { account: '101', kind, target: '2', confirmed: true }]);
    assert.equal(row.querySelector('[role=status]').textContent, '记忆已清理');
    assert.ok(row.querySelector('[role=switch]').checked);
  });
}

test('聊天记录按会话加载，迟到响应不串窗，失败可重试并区分空记录与无权', async t => {
  const ui = setup(t);
  const pending = Promise.withResolvers();
  const turns = [
    { question: '[群成员 0123456789abcdef] <你好>', reply: '收到\n明天见' },
    { question: '[群成员 abcdef0123456789] 几点？', reply: '九点' },
  ];
  const responses = [pending.promise, response({ message: '服务暂不可用' }, 503), response(turns), response([]), response({}, 403), response({}, 401)];
  const targets = [];
  globalThis.fetch = async path => {
    if (path.includes('/directory?')) return response([{ id: '1', name: '同名' }, { id: '2', name: '同名' }]);
    const url = new URL(path, location.href);
    targets.push(Object.fromEntries(url.searchParams));
    assert.equal(url.pathname, '/api/bots/qq-01/history');
    return responses.shift();
  };
  await directory(ui, { kind: 'groups', term: '' });
  const dialog = ui.view.querySelector('dialog.chat-history');
  dialog.showModal = () => dialog.setAttribute('open', '');
  dialog.close = () => dialog.removeAttribute('open');
  const [first, other] = ui.view.querySelectorAll('button[aria-label$="聊天记录"]');
  first.click();
  assert.match(dialog.textContent, /正在读取/);
  dialog.querySelector('button').click();
  other.click();
  await tick();
  assert.match(dialog.textContent, /服务暂不可用/);
  dialog.querySelector('.chat-feed button').click();
  await tick();
  pending.resolve(response([{ question: '迟到的消息', reply: '旧' }]));
  await tick();
  assert.deepEqual([...dialog.querySelectorAll('.chat-bubble')].map(el => el.textContent), ['<你好>', '收到\n明天见', '几点？', '九点']);
  assert.deepEqual([...dialog.querySelectorAll('.outgoing .chat-bubble')].map(el => el.textContent), ['收到\n明天见', '九点']);
  assert.match(dialog.textContent, /群成员 2/);
  assert.deepEqual(targets, ['1', '2', '2'].map(target => ({ target, kind: 'groups', account: '101' })));
  for (const expected of [/暂无聊天记录/, /没有权限/]) {
    dialog.close();
    first.click();
    await tick();
    assert.match(dialog.textContent, expected);
  }
  dialog.close();
  let failure;
  ui.fail = error => { failure = error; };
  first.click();
  await tick();
  assert.equal(failure.status, 401);
  assert.equal(dialog.open, false);
});

test('模型加载仅显示密钥状态，单候选测试失败时保留输入并允许重试', async t => {
  const ui = setup(t);
  globalThis.fetch = async (_, opt) => opt.method ? response({ message: '模型连接测试失败' }, 502)
    : response({ mode: 'model', text: 'OK', model: 'demo', base: 'https://example.test/v1', revision: 1, hasKey: true });
  await model(ui);
  const secret = document.querySelector('[type=password]');
  assert.equal(secret.value, '');
  assert.match(secret.placeholder, /已配置/);
  secret.value = 'new-key';
  secret.oninput();
  [...document.querySelectorAll('.pool-card button')].find(btn => btn.textContent === '测试连接').click();
  await tick();
  assert.equal(document.querySelector('[type=password]').value, 'new-key');
  assert.match(document.querySelector('.pool-card-status').textContent, /失败/);
});

test('系统提示词可回显、试用和清空，固定回复隐藏草稿与模型池', async t => {
  const ui = setup(t);
  let saved = {
    revision: 1, mode: 'model', text: '收到', systemPrompt: '你是接待员。',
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
  assert.equal(prompt.value, saved.systemPrompt);
  prompt.value = '涉及退款时\n请转人工。';
  mode.value = 'fixed';
  mode.onchange();
  assert.ok(prompt.disabled && prompt.parentElement.hidden);
  mode.value = 'model';
  mode.onchange();
  assert.ok(!prompt.disabled && !prompt.parentElement.hidden);
  [...ui.view.querySelectorAll('.pool-card button')].find(btn => btn.textContent === '测试连接').click();
  await tick();
  const [testUrl, testBody] = submitted.pop();
  assert.equal(testUrl, '/api/model/test');
  assert.equal(testBody.systemPrompt, prompt.value);
  assert.equal(testBody.candidate.id, 'p1');
  assert.equal(saved.revision, 1);
  assert.match(ui.view.querySelector('.pool-card-status').textContent, /42 ms/);
  prompt.value = '';
  ui.view.querySelector('[type=submit]').click();
  await tick();
  const [saveUrl, saveBody] = submitted.pop();
  assert.equal(saveUrl, '/api/model/save');
  assert.equal(saveBody.systemPrompt, '');
  assert.equal(saved.systemPrompt, '');
  assert.match(ui.view.querySelector('.model > [role=status]').textContent, /已保存/);
});

test('模型池支持添加、排序、协议切换联动、删除与 401 登录失效处理', async t => {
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

  // Switch candidate 2 to responses and enable webSearch, then verify switching back to chat resets webSearch
  const proto2 = cards[1].querySelector('select');
  const webSearch2 = cards[1].querySelector('.pool-capability input[type=checkbox]');
  assert.equal(webSearch2.disabled, true);
  proto2.value = 'responses';
  proto2.onchange();
  assert.equal(webSearch2.disabled, false);
  webSearch2.checked = true;
  webSearch2.onchange();
  proto2.value = 'chat';
  proto2.onchange();
  assert.equal(webSearch2.checked, false);
  assert.equal(webSearch2.disabled, true);
  proto2.value = 'responses';
  proto2.onchange();
  webSearch2.checked = true;
  webSearch2.onchange();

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
  assert.equal(savedPayload.pool[0].webSearch, true);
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
        revision: 1, mode: 'model', text: '固定回复', systemPrompt: '',
        pool: [
          { id: 'c1', label: '主模型', base: 'https://a.test/v1', model: 'm1', protocol: 'chat', webSearch: false, enabled: true, hasKey: true },
          { id: 'c2', label: '备选', base: 'https://b.test/v1', model: 'm2', protocol: 'chat', webSearch: false, enabled: true, hasKey: false },
        ],
      });
    }
    if (url.endsWith('/test')) return new Promise(resolve => { resolveTest = resolve; });
    return response({ revision: 2, mode: 'fixed', text: '固定回复', systemPrompt: '', pool: [] });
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
  for (const [value, label, disabled] of [['qq', 'QQ', false], ['wechat', '微信', true]]) {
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
  assert.equal(trigger.querySelector('.select-value').textContent, 'QQ');
  assert.equal(menu.hidden, true);

  trigger.click();
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  assert.equal(menu.hidden, false);
  const options = [...menu.querySelectorAll('[role=option]')];
  assert.equal(options[1].getAttribute('aria-disabled'), 'true');
  options[1].click();
  assert.equal(select.value, 'qq');
  assert.equal(menu.hidden, false);

  const KeyboardEvent = document.defaultView.KeyboardEvent;
  trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(menu.hidden, true);

  ui.view.replaceChildren();
  globalThis.fetch = async () => response({ revision: 1, mode: 'fixed', text: '收到', systemPrompt: '' });
  await model(ui);
  const modeSelect = ui.view.querySelector('select');
  const modeTrigger = ui.view.querySelector('.select-trigger');
  const modeMenu = ui.view.querySelector('.select-popover');
  modeTrigger.click();
  assert.equal(modeMenu.hidden, false);
  modeTrigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  modeTrigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  assert.equal(modeSelect.value, 'model');
  assert.equal(modeTrigger.querySelector('.select-value').textContent, '大模型回复');
  assert.equal(modeMenu.hidden, true);

  modeSelect.disabled = true;
  await tick();
  assert.equal(modeTrigger.disabled, true);
});

test('回复名单、机器人实例列表与请求追踪列表/时间线使用可聚焦有界滚动区，上方工具与筛选保持独立', async t => {
  const ui = setup(t);
  globalThis.fetch = async path => {
    if (path.includes('/directory?')) {
      return response(Array.from({ length: 40 }, (_, i) => ({ id: String(1000 + i), name: `好友 ${i + 1}`, enabled: i % 2 === 0 })));
    }
    if (path.startsWith('/api/traces/')) {
      return response({
        id: 'trace-1', platform: 'qq', slot: 'qq-01', started: 1234567890000, outcome: 'ended',
        events: Array.from({ length: 30 }, (_, i) => ({
          id: `trace-1:${i + 1}`, at: 1234567890000 + i * 1000, stage: `step.${i + 1}`, status: 'ended', detail: {},
        })),
      });
    }
    if (path.startsWith('/api/traces?')) {
      return response({
        rows: Array.from({ length: 30 }, (_, i) => ({
          id: `trace-${i + 1}`, platform: 'qq', slot: 'qq-01', started: 1234567890000 - i * 1000, outcome: 'ended',
        })),
        next: 'cursor-2',
      });
    }
    return response({ ok: true });
  };

  // Directory
  await directory(ui, { kind: 'friends', term: '' });
  const dirItems = ui.view.querySelector('.directory-items');
  assert.ok(dirItems.classList.contains('bounded-scroll'));
  assert.equal(dirItems.getAttribute('role'), 'region');
  assert.equal(dirItems.tabIndex, 0);
  assert.equal(dirItems.contains(ui.view.querySelector('.directory-toolbar')), false);

  // Robots
  ui.view.replaceChildren();
  robots(ui);
  const robotRows = ui.view.querySelector('.account-rows');
  assert.ok(robotRows.classList.contains('bounded-scroll'));
  assert.equal(robotRows.getAttribute('role'), 'region');
  assert.equal(robotRows.tabIndex, 0);
  assert.equal(robotRows.contains(ui.view.querySelector('.section-label')), false);

  // Traces list
  ui.view.replaceChildren();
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
