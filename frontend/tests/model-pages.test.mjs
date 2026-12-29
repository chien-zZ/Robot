import test from 'node:test';
import assert from 'node:assert/strict';
import { http, modes, debugResult } from '../../backend/tests/review-contract-v1.mjs';
import { deferred, json, mountAdmin, tick } from './mcp-helpers.mjs';

async function openPage(t, page, responses, temporaryAccess) {
  const requests = [];
  const { document, window } = mountAdmin(t, {
    url: 'http://localhost/admin#model?view=' + page,
    fetchImpl: async (url, options = {}) => {
      if (url === '/api/auth/config') return json({});
      if (url === '/api/me') return json({ id: 'admin', role: 'admin', temporaryAccess });
      if (url === '/api/me/profile') return json({ displayName: '管理员' });
      requests.push([url, options.method || 'GET', options.body && JSON.parse(options.body)]);
      return responses.shift() ?? json({}, 404);
    },
  });
  await tick();
  return { find: selector => document.querySelector(selector), requests, window };
}

test('嵌入只读，区分等待、无权、服务异常、未配置、停用和启用，重排无请求', async t => {
  const pending = deferred();
  const responses = [
    pending.promise, json({}, 503), json({ message: '请求过于频繁' }, 429), json({}, 403), ...http.embedding.map(data => json(data)),
  ];
  const { find, requests, window } = await openPage(t, 'embedding', responses);
  assert.match(find('#view').textContent, /正在读取/);
  pending.resolve(json({ model: 'broken' }));
  await tick();
  assert.match(find('#notice').textContent, /格式异常/);
  find('#notice button').click();
  await tick();
  assert.match(find('#notice').textContent, /暂不可用/);
  find('#notice button').click();
  await tick();
  assert.match(find('#notice').textContent, /请求过于频繁/);
  find('#notice button').click();
  await tick();
  assert.match(find('#notice').textContent, /无权/);
  assert.equal(find('#notice button'), null);
  for (const expected of [/尚未配置/, /embed-v1未启用/, /embed-v1已启用/]) {
    find('#refresh').click();
    await tick();
    assert.match(find('#view').textContent, expected);
    assert.equal(find('#view :is(input,button,select,form)'), null);
  }
  window.location.hash = 'model?view=rerank';
  await tick();
  assert.match(find('#view').textContent, /重排模型尚未启用/);
  assert.equal(find('#view :is(input,button,select,form)'), null);
  assert.deepEqual(requests, Array(7).fill(['/api/model/embedding', 'GET', undefined]));
});

test('调试仅提交模拟案例，三种模式不写入配置，关闭时明确标记跳过', async t => {
  const responses = modes.map(({ mode, semanticCalls, findings }) => json({
    ...debugResult, mode, semanticCalls, decision: mode === 'off' ? 'skipped' : 'pass', findings,
  }));
  const { find, requests, window } = await openPage(t, 'debug', responses);
  const select = find('#view select');
  assert.equal(select.value, 'enforce');
  for (const { mode } of modes) {
    select.value = mode;
    select.dispatchEvent(new window.Event('change'));
    assert.equal(find('#view [role=status]').textContent, '');
    find('#view .primary').click();
    find('#view .primary').click();
    await tick();
    assert.match(find('#view [role=status]').textContent, mode === 'off' ? /语义调用 0 次.*已跳过/ : /语义调用 1 次/);
  }
  assert.deepEqual(requests, modes.map(({ mode }) => ['/api/model/review/debug', 'POST', { ...http.debug, mode }]));
});

test('调试无权、结果错配和缺项不可展示为成功，演示管理员无法调试', async t => {
  const { find } = await openPage(t, 'debug', [
    json({}, 403), json(debugResult), json({ ...debugResult, mode: 'enforce', decision: 'pass', findings: [] }),
  ]);
  for (const expected of [/无权/, /不完整/, /不完整/]) {
    find('#view .primary').click();
    await tick();
    assert.match(find('#view [role=status]').textContent, expected);
  }
  const demo = await openPage(t, 'debug', [], { role: 'demo_admin', expiresAt: Date.now() + 600000 });
  assert.equal(demo.find('.model-pages'), null);
  assert.equal(demo.find('#view select'), null);
  assert.deepEqual(demo.requests, []);
});
