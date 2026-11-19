import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { directory } from '../src/directory.js';
import { model } from '../src/model.js';
import { robots } from '../src/robots.js';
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
  assert.equal(ui.view.querySelector('dialog'), null);
  const retry = [...ui.view.querySelectorAll('button')].find(node => node.textContent === '重试获取二维码');
  retry.click();
  assert.equal(retry.disabled, true);
  await tick();
  assert.equal(attempts, 1);
});

test('删除对话框绑定选中实例，取消不提交，失败可重试，删空仍可添加', async t => {
  const ui = setup(t);
  robots(ui);
  const dialog = document.querySelector('dialog');
  dialog.showModal = () => dialog.setAttribute('open', '');
  dialog.close = () => dialog.removeAttribute('open');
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
  assert.match(ui.view.textContent, /添加 QQ 实例/);
  assert.equal(ui.view.querySelector('dialog'), null);
});

test('机器人卡片明确区分两个账号，当前账号提供暂停授权', t => {
  const ui = setup(t);
  robots(ui);
  assert.equal(document.querySelectorAll('.robot-card').length, 2);
  assert.equal(document.querySelector('.robot-card[aria-pressed=true] strong').textContent, '测试甲');
  assert.match(ui.view.textContent, /暂停自动回复/);
  assert.match(ui.view.textContent, /添加 QQ 实例/);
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

test('模型加载仅显示密钥状态，失败时保留输入并允许重试', async t => {
  const ui = setup(t);
  globalThis.fetch = async (_, opt) => opt.method ? response({ message: '模型连接测试失败' }, 502)
    : response({ mode: 'model', text: 'OK', model: 'demo', base: 'https://example.test/v1', revision: 1, hasKey: true });
  await model(ui);
  const secret = document.querySelector('[type=password]');
  assert.equal(secret.value, '');
  assert.match(secret.placeholder, /已配置/);
  secret.value = 'new-key';
  document.querySelector('.actions button[type=button]').click();
  await tick();
  assert.equal(secret.value, 'new-key');
  assert.match(document.querySelector('[role=status]').textContent, /失败/);
});
