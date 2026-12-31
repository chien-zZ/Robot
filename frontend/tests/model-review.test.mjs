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

test('审核候选切换协议时忽略旧搜索设置，测试和保存都省略该字段', async t => {
  const reviewPool = [{ ...http.explicit.reviewPool[0], protocol: 'responses', webSearch: true }];
  const { find, replies, requests, save } = await openEditor(t, { ...http.explicit, reviewPool, deliveryReviewEnabled: true });
  const protocol = find('[data-field=protocol]');
  assert.equal(protocol.value, 'responses');
  for (const value of ['chat', 'responses']) {
    protocol.value = value;
    protocol.onchange();
    assert.equal(find('.pool-card [aria-label*="搜索"]'), null);
    assert.doesNotMatch(find('.pool-card').textContent, /联网搜索|web_search/);
  }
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
    assert.equal(body.candidate.protocol, 'responses');
    assert.equal(Object.hasOwn(body.candidate, 'webSearch'), false);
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

test('仅切换交付审核开关时不重发 reviewPool（保留主模型标签与密钥），保存前后区分待保存与已生效', async t => {
  const poolWithDefaultLabel = [{ ...http.explicit.reviewPool[0], label: '主模型' }];
  const initial = { ...http.explicit, deliveryReviewEnabled: true, reviewPool: poolWithDefaultLabel };
  const { find, requests, replies, save } = await openEditor(t, initial);
  const toggle = find('input[data-field=deliveryReviewEnabled]');
  assert.equal(find('[data-field=label]').value, '');
  assert.equal(toggle.checked, true);
  assert.equal(find('.model-review-badge').textContent, '已开启');
  assert.equal(find('.model-review-policy').dataset.pending, 'false');

  toggle.checked = false;
  toggle.onchange();
  assert.equal(find('.model-review-policy').dataset.pending, 'true');
  assert.equal(find('.model-review-badge').textContent, '待保存：将按配置跳过');
  assert.match(find('.model-review-policy-hint').textContent, /尚未保存，服务端当前仍处于「已开启」状态/);
  assert.doesNotMatch(find('.model-review-policy-hint').textContent, /当前已生效/);

  replies.push(json({ ...initial, revision: 9, deliveryReviewEnabled: false }));
  save.click();
  await tick();
  const [url1, body1] = requests.pop();
  assert.equal(url1, '/api/model/save');
  assert.equal(body1.deliveryReviewEnabled, false);
  assert.ok(!Object.hasOwn(body1, 'reviewPool'));
  assert.equal(find('input[data-field=deliveryReviewEnabled]').checked, false);
  assert.equal(find('.model-review-policy').dataset.pending, 'false');
  assert.equal(find('.model-review-badge').textContent, '按配置跳过');
  assert.match(find('.model-review-policy-hint').textContent, /当前已生效：最终语义审核按配置跳过/);
  assert.match(find('.model-feedback').textContent, /按配置跳过/);

  // Re-enable toggle only: pending state before save, omits reviewPool on save
  const toggle2 = find('input[data-field=deliveryReviewEnabled]');
  toggle2.checked = true;
  toggle2.onchange();
  assert.equal(find('.model-review-policy').dataset.pending, 'true');
  assert.equal(find('.model-review-badge').textContent, '待保存：将开启审核');
  assert.match(find('.model-review-policy-hint').textContent, /尚未保存，服务端当前仍处于「按配置跳过」状态/);
  replies.push(json({ ...initial, revision: 10, deliveryReviewEnabled: true }));
  save.click();
  await tick();
  const [, body2] = requests.pop();
  assert.equal(body2.deliveryReviewEnabled, true);
  assert.ok(!Object.hasOwn(body2, 'reviewPool'));
  assert.equal(find('.model-review-policy').dataset.pending, 'false');
  assert.equal(find('.model-review-badge').textContent, '已开启');
});

test('开关保存遇 422/409/503 失败时保持待保存状态，不误报已生效；同时改池时一并提交 reviewPool', async t => {
  const initial = { ...http.explicit, deliveryReviewEnabled: true };
  const { find, requests, replies, save } = await openEditor(t, initial);
  const toggle = find('input[data-field=deliveryReviewEnabled]');

  toggle.checked = false;
  toggle.onchange();

  // 422 targeting deliveryReviewEnabled
  replies.push(json({ message: '交付审核开关必须为布尔值', field: 'deliveryReviewEnabled' }, 422));
  save.click();
  await tick();
  assert.equal(toggle.getAttribute('aria-invalid'), 'true');
  assert.equal(document.activeElement, toggle);
  assert.equal(toggle.checked, false);
  assert.equal(find('.model-review-policy').dataset.pending, 'true');
  assert.equal(find('.model-review-badge').textContent, '待保存：将按配置跳过');
  assert.match(find('.model-review-policy-hint').textContent, /尚未保存，服务端当前仍处于「已开启」状态/);
  assert.ok(!Object.hasOwn(requests.at(-1)[1], 'reviewPool'));

  // 409 conflict preserves pending draft and offers reload
  replies.push(json(http.conflict.body, http.conflict.status));
  save.click();
  await tick();
  assert.equal(toggle.checked, false);
  assert.equal(find('.model-review-policy').dataset.pending, 'true');
  assert.equal(find('.model-review-badge').textContent, '待保存：将按配置跳过');
  assert.match(find('.model-feedback').textContent, /重新加载/);

  // 503 failure keeps pending state
  replies.push(json({ message: '服务暂不可用' }, 503));
  save.click();
  await tick();
  assert.equal(find('.model-feedback').dataset.tone, 'error');
  assert.equal(find('.model-review-policy').dataset.pending, 'true');
  assert.equal(find('.model-review-badge').textContent, '待保存：将按配置跳过');

  // Editing a candidate alongside toggle submits both reviewPool and deliveryReviewEnabled
  const label = find('[data-field=label]');
  label.value = '自定义审核';
  label.oninput();
  replies.push(json({ ...initial, revision: 9, deliveryReviewEnabled: false }));
  save.click();
  await tick();
  const [, combinedBody] = requests.pop();
  assert.equal(combinedBody.deliveryReviewEnabled, false);
  assert.equal(combinedBody.reviewPool[0].label, '自定义审核');
  assert.equal(find('.model-review-policy').dataset.pending, 'false');
  assert.equal(find('.model-review-badge').textContent, '按配置跳过');
});

test('关闭交付审核支持无独立审核池（继承模式）回显与异常响应校验', async t => {
  const disabledInit = { ...http.inherited, revision: 8, deliveryReviewEnabled: false };
  const { find, requests, replies, save } = await openEditor(t, disabledInit);
  const toggle = find('input[data-field=deliveryReviewEnabled]');
  assert.equal(toggle.checked, false);
  assert.equal(find('.model-review-policy').dataset.pending, 'false');
  assert.equal(find('.model-review-badge').textContent, '按配置跳过');
  assert.equal(find('.pool-card'), null);

  toggle.checked = true;
  toggle.onchange();
  replies.push(json({ ...disabledInit, revision: 9, deliveryReviewEnabled: false }));
  save.click();
  await tick();
  assert.equal(find('.model-feedback').dataset.tone, 'error');
  assert.match(find('.model-feedback').textContent, /重新加载/);
  assert.equal(find('.model-review-policy').dataset.pending, 'true');
  assert.ok(!Object.hasOwn(requests.at(-1)[1], 'reviewPool'));
});

test('生成池保存不提交交付审核开关，保留原开关与审核池配置', async t => {
  const { save, replies, requests } = await openEditor(t, { ...http.explicit, deliveryReviewEnabled: false }, 'generation');
  replies.push(json({ ...http.explicit, revision: 9, deliveryReviewEnabled: false }));
  save.click();
  await tick();
  const [, body] = requests[0];
  assert.ok(!Object.hasOwn(body, 'deliveryReviewEnabled'));
  assert.ok(!Object.hasOwn(body, 'reviewPool'));
});
