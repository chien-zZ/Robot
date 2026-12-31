import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_OAUTH_HOURS, DEFAULTS, GLOBAL_AGENT_POLICY, LIMIT_BOUNDS, OAUTH_HOUR_OPTIONS,
  deferred, fp, json, makeServer, mountAdmin, tick,
} from './mcp-helpers.mjs';

function createMcpFetch({ getServers, getTestReply }) {
  return async url => {
    if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
    if (url === '/api/me') return json({ id: 'a1', email: 'admin@example.test', role: 'admin' });
    if (url === '/api/me/profile') return json({ displayName: '管理员', avatarUrl: null });
    if (url === '/api/model') return json({ agentPolicy: GLOBAL_AGENT_POLICY });
    if (url === '/api/mcp') {
      return json({
        servers: getServers(), defaults: DEFAULTS, limitBounds: LIMIT_BOUNDS,
        oauthHourOptions: OAUTH_HOUR_OPTIONS, defaultOAuthHours: DEFAULT_OAUTH_HOURS,
      });
    }
    if (url === '/api/mcp/test') return getTestReply();
    if (url.endsWith('/tools')) return json({ revision: 1, tools: [] });
    if (url.endsWith('/metrics')) return json({ records: [] });
    return json({ message: 'unexpected ' + url }, 404);
  };
}

function makeDraftReply() {
  return json({
    status: 'ok',
    checkedAt: '2026-12-30T02:00:00Z',
    latencyMs: 42,
    draftId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    expiresAt: '2026-12-30T02:10:00Z',
    oauthHours: DEFAULT_OAUTH_HOURS,
    tools: [{
      name: 'lookup_city_tier',
      description: '查城市级别',
      schema: { type: 'object', properties: {} },
      selectable: true,
      fingerprint: fp('a'),
      readOnly: 'declared',
    }],
  });
}

test('MCP 新增首个服务将取消与保存置于顶部固定栏，无重复按钮且取消清空凭据', async t => {
  const { document } = mountAdmin(t, {
    fetchImpl: createMcpFetch({
      getServers: () => [],
      getTestReply: makeDraftReply,
    }),
  });
  await tick();
  await tick();

  document.querySelector('.mcp-empty button.primary').click();
  await tick();
  const soloForm = document.querySelector('.mcp-solo form.mcp-form');
  const soloHead = soloForm.querySelector(':scope > header.model-form-head.mcp-form-head');
  assert.ok(soloHead);
  assert.equal(soloForm.querySelector('footer'), null);

  const soloBtns = [...soloHead.querySelectorAll('.mcp-form-actions > button')];
  assert.deepEqual(soloBtns.map(b => b.textContent), ['取消', '请先测试连接']);
  assert.equal(soloBtns[0].type, 'button');
  assert.equal(soloBtns[1].type, 'submit');
  assert.equal(soloBtns[1].disabled, true);
  assert.equal(soloForm.querySelectorAll('[data-action="save-mcp"]').length, 1);
  assert.equal(soloForm.querySelectorAll('[data-action="test-mcp"]').length, 1);
  assert.ok(soloForm.querySelector('.mcp-test-bar [data-action="test-mcp"]'));
  assert.equal(document.activeElement, soloForm.querySelector('[data-field="name"]'));

  const authMode = soloForm.querySelector('select[aria-label="认证方式"]');
  authMode.value = 'bearer';
  authMode.onchange();
  const secretInput = soloForm.querySelector('[data-field="auth.secret"]');
  secretInput.value = 'ephemeral-secret';
  soloBtns[0].click();
  await tick();
  assert.equal(secretInput.value, '');
  assert.ok(document.querySelector('.mcp-empty'));
});

test('MCP 并行新增与编辑将取消与保存置于顶部固定栏，测试期间锁定刷新并支持草稿保存', async t => {
  const servers = [makeServer({ id: 'srv-1', name: '内部检索' })];
  const testGate = deferred();
  const { document } = mountAdmin(t, {
    fetchImpl: createMcpFetch({
      getServers: () => servers,
      getTestReply: () => testGate.promise.then(makeDraftReply),
    }),
  });
  await tick();
  await tick();

  document.querySelector('[data-action="add-server"]').click();
  await tick();
  const addForm = document.querySelector('.mcp-workspace form.mcp-form');
  const addBtns = [...addForm.querySelectorAll(':scope > header.model-form-head .mcp-form-actions > button')];
  assert.deepEqual(addBtns.map(b => b.textContent), ['取消', '请先测试连接']);
  assert.equal(addForm.querySelector('footer'), null);

  addForm.querySelector('[data-field="name"]').value = '差旅查询';
  addForm.querySelector('[data-field="endpoint"]').value = 'https://mcp.travel.test/rpc';
  addForm.querySelector('[data-action="test-mcp"]').click();
  assert.equal(document.querySelector('#refresh').disabled, true);
  assert.equal(addBtns[0].disabled, true);

  testGate.resolve();
  await tick();
  await tick();
  assert.equal(document.querySelector('#refresh').disabled, false);
  assert.equal(addBtns[1].textContent, '确认草稿并保存');
  assert.equal(addBtns[1].disabled, false);
  addBtns[0].click();
  await tick();

  document.querySelector('[data-action="edit-server"]').click();
  await tick();
  const editForm = document.querySelector('.mcp-workspace form.mcp-form');
  const editHead = editForm.querySelector(':scope > header.model-form-head.mcp-form-head');
  const editBtns = [...editHead.querySelectorAll('.mcp-form-actions > button')];
  assert.deepEqual(editBtns.map(b => b.textContent), ['取消', '保存配置']);
  assert.equal(editBtns[1].disabled, false);
  assert.equal(document.activeElement, editHead.querySelector('h2'));
  assert.equal(editForm.querySelectorAll('footer').length, 0);
});
