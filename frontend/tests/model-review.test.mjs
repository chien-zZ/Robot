import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { http } from '../../backend/tests/review-contract-v1.mjs';
import { modelSettings } from '../src/model-pages.js';

const json = (data, status = 200) => new Response(JSON.stringify(data), { status });
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

async function openEditor(t, initial, page = 'review') {
  const dom = new JSDOM('<main></main>');
  const original = globalThis.fetch;
  globalThis.document = dom.window.document;
  t.after(() => {
    globalThis.fetch = original;
    dom.window.close();
    delete globalThis.document;
  });
  const requests = [];
  const replies = [];
  const view = document.querySelector('main');
  globalThis.fetch = async (url, options) => {
    if (!options.method && url === '/api/model') return json(initial);
    requests.push([url, JSON.parse(options.body)]);
    return replies.shift();
  };
  await modelSettings({ view, fresh: () => true, reload() {} }, page);
  const find = selector => view.querySelector(selector);
  const choose = value => {
    const source = find('select');
    source.value = value;
    source.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  };
  return { find, choose, requests, replies, save: find('[type=submit]') };
}

test('审核仅测试本池候选，保存只提交审核配置，恢复继承提交 null', async t => {
  const editor = await openEditor(t, { ...http.explicit, systemPrompt: http.probe.systemPrompt });
  const { find, choose, requests, replies, save } = editor;
  assert.equal(find('[data-field=model]').value, 'judge');
  assert.equal(find('[data-field=apiKey]').value, '');
  replies.push(json(http.success));
  find('[data-action=test]').click();
  await tick();
  assert.deepEqual(requests.pop(), ['/api/model/test', http.probe]);
  assert.match(find('.pool-card-status').textContent, /12 ms/);

  const label = find('[data-field=label]');
  label.value = '复核';
  label.oninput();
  replies.push(json({ ...http.explicit, revision: 9, reviewPool: http.save.reviewPool }));
  save.click();
  await tick();
  assert.deepEqual(requests.pop(), ['/api/model/save', http.save]);
  choose('inherit');
  assert.match(find('.model-hint').textContent, /移除独立配置/);
  replies.push(json({ ...http.inherited, revision: 10 }));
  save.click();
  await tick();
  assert.deepEqual(requests.pop(), ['/api/model/save', { ...http.inherit, revision: 9 }]);
  assert.equal(find('.pool-card'), null);
});

test('旧配置默认继承，独立审核从空池开始，允许新增、排序、停用、删除和撤销', async t => {
  const { find, choose } = await openEditor(t, http.legacy);
  assert.equal(find('select').value, 'inherit');
  assert.equal(find('.pool-card'), null);
  choose('explicit');
  find('.pool-empty button').click();
  const first = find('.pool-card').dataset.id;
  assert.notEqual(first, http.legacy.pool[0].id);
  assert.doesNotMatch(find('[data-field=apiKey]').placeholder, /已配置/);
  find('.model-section-head button').click();
  find('[data-move=down]').click();
  assert.notEqual(find('.pool-card').dataset.id, first);
  find('[aria-label="启用候选 1"]').click();
  assert.equal(find('.pool-card').dataset.enabled, 'false');
  find('[aria-label="删除候选 1"]').click();
  assert.equal(find('.pool-card').dataset.id, first);
  find('.pool-undo button').click();
  assert.equal(find('.pool-card').dataset.enabled, 'false');
});

test('审核候选校验定位到密钥，版本冲突保留草稿且不会重试写入', async t => {
  const { find, save, replies, requests } = await openEditor(t, http.explicit);
  const key = find('[data-field=apiKey]');
  for (const action of [find('[data-action=test]'), save]) {
    replies.push(json(http.invalid.body, http.invalid.status));
    action.click();
    await tick();
    assert.equal(key.getAttribute('aria-invalid'), 'true');
  }
  assert.equal(document.activeElement, key);
  key.value = 'synthetic-key';
  key.oninput();
  replies.push(json(http.conflict.body, http.conflict.status));
  save.click();
  await tick();
  assert.equal(requests.length, 3);
  assert.equal(requests.at(-1)[1].reviewPool[0].apiKey, key.value);
  assert.equal(find('[data-field=apiKey]').value, 'synthetic-key');
  assert.match(find('.model-feedback').textContent, /重新加载/);
});

test('生成池编辑不会发送同编号的审核候选或重置审核配置', async t => {
  const { find, save, replies, requests } = await openEditor(t, http.explicit, 'generation');
  assert.equal(find('[data-field=model]').value, 'writer');
  replies.push(json(http.explicit));
  save.click();
  await tick();
  const [, body] = requests[0];
  assert.equal(body.pool[0].model, 'writer');
  assert.ok(!Object.hasOwn(body, 'reviewPool'));
});

test('审核候选切换至 Responses 后仍禁用搜索，测试和保存都明确关闭搜索', async t => {
  const { find, replies, requests, save } = await openEditor(t, http.explicit);
  const protocol = find('[data-field=protocol]');
  protocol.value = 'responses';
  protocol.onchange();
  const search = find('.pool-search-box input');
  assert.equal(search.disabled, true);
  search.click();
  assert.equal(search.checked, false);
  replies.push(json({ ...http.success, protocol: 'responses' }), json(http.conflict.body, 409));
  find('[data-action=test]').click();
  await tick();
  assert.match(find('.pool-card-status').textContent, /连接成功/);
  save.click();
  await tick();
  const candidate = { ...http.probe.candidate, protocol: 'responses' };
  assert.deepEqual(requests[0][1].candidate, candidate);
  assert.deepEqual(requests[1][1].reviewPool, [candidate]);
});

test('生成测试只接受当前版本、角色、候选和协议的结果', async t => {
  const { find, replies, requests } = await openEditor(t, http.explicit, 'generation');
  const success = { ...http.success, role: 'generation', protocol: 'responses' };
  for (const change of [{ role: 'review' }, { revision: 7 }, { candidateId: 'other' }, { protocol: 'chat' }, {}]) {
    replies.push(json({ ...success, ...change }));
    find('[data-action=test]').click();
    await tick();
    const [path, body] = requests.pop();
    assert.equal(path, '/api/model/test');
    assert.equal(body.role, 'generation');
    assert.equal(body.candidate.webSearch, true);
    assert.match(find('.pool-card-status').textContent, Object.keys(change).length ? /不匹配/ : /连接成功/);
  }
});

test('同编号跨角色的测试结果和缺少版本更新的保存响应均不能误报成功', async t => {
  const { find, replies, save } = await openEditor(t, http.explicit);
  replies.push(json({ ...http.success, role: 'generation' }), json(http.explicit));
  find('[data-action=test]').click();
  await tick();
  assert.match(find('.pool-card-status').textContent, /不匹配/);
  save.click();
  await tick();
  assert.match(find('.model-feedback').textContent, /重新加载/);
});
