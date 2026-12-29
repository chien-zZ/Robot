import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { model } from '../src/model.js';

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

function cardSnapshot(card) {
  return {
    id: card.dataset.id,
    enabled: card.dataset.enabled === 'true',
    rank: card.querySelector('.pool-rank').textContent,
    role: card.querySelector('.pool-rank').dataset.role,
    primary: card.querySelector('.pool-rank').dataset.primary === 'true',
    title: card.querySelector('.pool-card-name').textContent,
    label: card.querySelector('input[data-field="label"]').value,
    base: card.querySelector('input[data-field="base"]').value,
    model: card.querySelector('input[data-field="model"]').value,
    protocol: card.querySelector('select[data-field="protocol"]').value,
    webSearch: card.querySelector('.pool-capability input[type=checkbox]').checked,
    ttft: card.querySelector('input[data-field="ttftTimeoutMs"]').value,
    apiKey: card.querySelector('input[data-field="apiKey"]').value,
    keyPlaceholder: card.querySelector('input[data-field="apiKey"]').placeholder,
  };
}

function readCards(view) {
  return [...view.querySelectorAll('.pool-card')].map(cardSnapshot);
}

function sampleThreePool() {
  return [
    {
      id: 'primary', label: '主模型', base: 'https://a.test/v1', model: 'gpt-4.1',
      protocol: 'responses', webSearch: true, enabled: true, ttftTimeoutMs: 12000, secret: 'sec-a',
    },
    {
      id: 'cand-b', label: '备选模型 1', base: 'https://b.test/v1', model: 'deepseek-chat',
      protocol: 'chat', webSearch: false, enabled: true, ttftTimeoutMs: 18000, secret: 'sec-b',
    },
    {
      id: 'cand-c', label: '公司备用网关', base: 'https://c.test/v1', model: 'qwen-plus',
      protocol: 'responses', webSearch: false, enabled: true, ttftTimeoutMs: 25000, secret: 'sec-c',
    },
  ];
}

function createFakeModelBackend(initialPool) {
  let state = {
    revision: 1,
    mode: 'model',
    text: '收到',
    systemPrompt: '保持简洁',
    pool: initialPool.map(item => ({ ...item })),
  };
  const savedRequests = [];
  const publicState = () => ({
    revision: state.revision,
    mode: state.mode,
    text: state.text,
    systemPrompt: state.systemPrompt,
    pool: state.pool.map(({ secret, ...rest }) => ({ ...rest, hasKey: Boolean(secret) })),
  });
  const fetchImpl = async (url, options) => {
    if (!options?.method) return json(publicState());
    assert.equal(url, '/api/model/save');
    const body = JSON.parse(options.body);
    savedRequests.push(body);
    const prevById = new Map(state.pool.map(item => [item.id, item]));
    state = {
      revision: state.revision + 1,
      mode: body.mode,
      text: body.text,
      systemPrompt: body.systemPrompt ?? state.systemPrompt,
      pool: body.pool.map(item => {
        const prev = prevById.get(item.id);
        return {
          id: item.id,
          label: item.label.trim() || item.model.trim().slice(0, 60),
          base: item.base,
          model: item.model,
          protocol: item.protocol,
          webSearch: item.protocol === 'responses' && Boolean(item.webSearch),
          enabled: item.enabled !== false,
          ...(item.ttftTimeoutMs !== undefined ? { ttftTimeoutMs: item.ttftTimeoutMs } : {}),
          secret: item.apiKey || prev?.secret || '',
        };
      }),
    };
    return json(publicState());
  };
  return { fetchImpl, savedRequests, getState: () => state };
}

test('主用下移与备选上移均交换完整配置与角色，并保持焦点跟随移动卡片', async t => {
  const ui = setup(t);
  const backend = createFakeModelBackend(sampleThreePool());
  globalThis.fetch = backend.fetchImpl;
  await model(ui);

  assert.deepEqual(readCards(ui.view).map(c => [c.id, c.rank, c.title, c.label]), [
    ['primary', '#1 主用', 'gpt-4.1', ''],
    ['cand-b', '#2 备选', 'deepseek-chat', ''],
    ['cand-c', '#3 备选', '公司备用网关', '公司备用网关'],
  ]);

  const keyB = ui.view.querySelector('.pool-card[data-id="cand-b"] input[data-field="apiKey"]');
  keyB.value = 'draft-key-b';
  keyB.oninput();

  // Direction 1: move primary (#1) DOWN -> exchanges positions & full configs with cand-b (#2)
  ui.view.querySelector('button[aria-label="下移候选 1"]').click();
  const afterDown = readCards(ui.view);
  assert.deepEqual(afterDown.map(c => c.id), ['cand-b', 'primary', 'cand-c']);
  assert.deepEqual(afterDown[0], {
    id: 'cand-b', enabled: true, rank: '#1 主用', role: 'primary', primary: true,
    title: 'deepseek-chat', label: '', base: 'https://b.test/v1', model: 'deepseek-chat',
    protocol: 'chat', webSearch: false, ttft: '18000', apiKey: 'draft-key-b',
    keyPlaceholder: '已配置 · 留空沿用当前密钥',
  });
  assert.deepEqual(afterDown[1], {
    id: 'primary', enabled: true, rank: '#2 备选', role: 'backup', primary: false,
    title: 'gpt-4.1', label: '', base: 'https://a.test/v1', model: 'gpt-4.1',
    protocol: 'responses', webSearch: true, ttft: '12000', apiKey: '',
    keyPlaceholder: '已配置 · 留空沿用当前密钥',
  });
  assert.equal(document.activeElement, ui.view.querySelector('.pool-card[data-id="primary"] button[data-move="down"]'));

  // Direction 2: move backup (#2 primary) UP -> restores [primary, cand-b, cand-c]
  ui.view.querySelector('button[aria-label="上移候选 2"]').click();
  assert.deepEqual(readCards(ui.view).map(c => [c.id, c.rank, c.title, c.apiKey]), [
    ['primary', '#1 主用', 'gpt-4.1', ''],
    ['cand-b', '#2 备选', 'deepseek-chat', 'draft-key-b'],
    ['cand-c', '#3 备选', '公司备用网关', ''],
  ]);
  assert.equal(document.activeElement, ui.view.querySelector('.pool-card[data-id="primary"] button[data-move="down"]'));
});

test('换序后保存并重载持久化 B,A,C 顺序、ID、密钥绑定与自定义备注', async t => {
  const ui = setup(t);
  const backend = createFakeModelBackend(sampleThreePool());
  globalThis.fetch = backend.fetchImpl;
  await model(ui);

  const keyB = ui.view.querySelector('.pool-card[data-id="cand-b"] input[data-field="apiKey"]');
  keyB.value = 'draft-key-b';
  keyB.oninput();

  ui.view.querySelector('button[aria-label="上移候选 2"]').click();
  ui.view.querySelector('button[type=submit]').click();
  await tick();

  assert.deepEqual(backend.savedRequests.at(-1).pool.map(item => item.id), ['cand-b', 'primary', 'cand-c']);
  assert.deepEqual(backend.getState().pool.map(item => [item.id, item.label, item.secret]), [
    ['cand-b', 'deepseek-chat', 'draft-key-b'],
    ['primary', 'gpt-4.1', 'sec-a'],
    ['cand-c', '公司备用网关', 'sec-c'],
  ]);

  ui.view.replaceChildren();
  await model(ui);
  const reloaded = readCards(ui.view);
  assert.deepEqual(reloaded.map(c => [c.id, c.rank, c.title, c.label, c.base, c.model, c.protocol, c.webSearch]), [
    ['cand-b', '#1 主用', 'deepseek-chat', '', 'https://b.test/v1', 'deepseek-chat', 'chat', false],
    ['primary', '#2 备选', 'gpt-4.1', '', 'https://a.test/v1', 'gpt-4.1', 'responses', true],
    ['cand-c', '#3 备选', '公司备用网关', '公司备用网关', 'https://c.test/v1', 'qwen-plus', 'responses', false],
  ]);
  for (const card of reloaded) {
    assert.match(card.keyPlaceholder, /已配置/);
    assert.equal(card.apiKey, '');
  }
});

test('仅清除旧生成默认名（主模型与备选模型 1–9）及模型名回退，保留备选模型 42 与备选模型 01 等自定义备注', async t => {
  const ui = setup(t);
  const backend = createFakeModelBackend([
    {
      id: 'cand-1', label: '备选模型 42', base: 'https://a.test/v1', model: 'gpt-4.1',
      protocol: 'responses', webSearch: true, enabled: true, secret: 'sec-1',
    },
    {
      id: 'cand-2', label: '备选模型 01', base: 'https://b.test/v1', model: 'deepseek-chat',
      protocol: 'chat', webSearch: false, enabled: true, secret: 'sec-2',
    },
    {
      id: 'cand-3', label: '备选模型 9', base: 'https://c.test/v1', model: 'qwen-plus',
      protocol: 'chat', webSearch: false, enabled: true, secret: 'sec-3',
    },
    {
      id: 'cand-4', label: 'glm-4.5', base: 'https://d.test/v1', model: 'glm-4.5',
      protocol: 'chat', webSearch: false, enabled: true, secret: 'sec-4',
    },
  ]);
  globalThis.fetch = backend.fetchImpl;
  await model(ui);

  assert.deepEqual(readCards(ui.view).map(c => [c.id, c.title, c.label]), [
    ['cand-1', '备选模型 42', '备选模型 42'],
    ['cand-2', '备选模型 01', '备选模型 01'],
    ['cand-3', 'qwen-plus', ''],
    ['cand-4', 'glm-4.5', ''],
  ]);

  ui.view.querySelector('button[aria-label="下移候选 1"]').click();
  ui.view.querySelector('button[type=submit]').click();
  await tick();

  ui.view.replaceChildren();
  await model(ui);
  assert.deepEqual(readCards(ui.view).map(c => [c.id, c.rank, c.title, c.label]), [
    ['cand-2', '#1 主用', '备选模型 01', '备选模型 01'],
    ['cand-1', '#2 备选', '备选模型 42', '备选模型 42'],
    ['cand-3', '#3 备选', 'qwen-plus', ''],
    ['cand-4', '#4 备选', 'glm-4.5', ''],
  ]);
});

test('新建与旧单模型回填不预填主/备默认备注，且停用首位与换序组合保持停用语义及主用顺延', async t => {
  const ui = setup(t);
  globalThis.fetch = async () => json({
    revision: 1, mode: 'model', text: '收到', systemPrompt: '',
    base: 'https://legacy.test/v1', model: 'legacy-gpt', hasKey: true,
  });
  await model(ui);
  const legacyCard = cardSnapshot(ui.view.querySelector('.pool-card'));
  assert.deepEqual([legacyCard.id, legacyCard.rank, legacyCard.title, legacyCard.label], [
    'primary', '#1 主用', 'legacy-gpt', '',
  ]);

  const backend = createFakeModelBackend([
    {
      id: 'cand-a', label: '主用 Responses', base: 'https://a.test/v1', model: 'gpt-4.1',
      protocol: 'responses', webSearch: true, enabled: false, secret: 'sec-a',
    },
    {
      id: 'cand-b', label: '备选模型 2', base: 'https://b.test/v1', model: 'deepseek-chat',
      protocol: 'chat', webSearch: false, enabled: true, secret: 'sec-b',
    },
  ]);
  globalThis.fetch = backend.fetchImpl;
  await model(ui);

  assert.deepEqual(readCards(ui.view).map(c => [c.id, c.enabled, c.rank, c.title, c.label]), [
    ['cand-a', false, '#1 已停用', '主用 Responses', '主用 Responses'],
    ['cand-b', true, '#2 主用', 'deepseek-chat', ''],
  ]);

  [...ui.view.querySelectorAll('button')].find(btn => btn.textContent === '添加候选模型').click();
  const addedCard = ui.view.querySelectorAll('.pool-card')[2];
  assert.equal(addedCard.querySelector('input[data-field="label"]').value, '');
  assert.equal(addedCard.querySelector('.pool-rank').textContent, '#3 备选');
  assert.equal(addedCard.querySelector('.pool-card-name').textContent, '候选 3');
  const addedBase = addedCard.querySelector('input[data-field="base"]');
  const addedModel = addedCard.querySelector('input[data-field="model"]');
  addedBase.value = 'https://c.test/v1';
  addedBase.oninput();
  addedModel.value = 'qwen-max';
  addedModel.oninput();
  assert.equal(addedCard.querySelector('.pool-card-name').textContent, 'qwen-max');

  ui.view.querySelector('button[aria-label="上移候选 2"]').click();
  ui.view.querySelector('button[type=submit]').click();
  await tick();

  ui.view.replaceChildren();
  await model(ui);
  assert.deepEqual(readCards(ui.view).map(c => [c.id, c.enabled, c.rank, c.title, c.label]), [
    ['cand-b', true, '#1 主用', 'deepseek-chat', ''],
    ['cand-a', false, '#2 已停用', '主用 Responses', '主用 Responses'],
    [addedCard.dataset.id, true, '#3 备选', 'qwen-max', ''],
  ]);
});
