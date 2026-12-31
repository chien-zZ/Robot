import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_OAUTH_HOURS, DEFAULTS, GLOBAL_AGENT_POLICY, LIMIT_BOUNDS, OAUTH_HOUR_OPTIONS,
  fp, json, makeServer, makeTools, mountAdmin, tick,
} from './mcp-helpers.mjs';

test('MCP 列表缺少 OAuth 有效期选项或默认值时明确报错并提供重试，不伪造本地选项', async t => {
  let attempt = 0;
  const { document } = mountAdmin(t, {
    fetchImpl: async url => {
      if (url === '/api/me') return json({ id: 'a1', email: 'admin@example.test', role: 'admin' });
      if (url === '/api/auth/config') return json({});
      if (url === '/api/mcp') {
        attempt += 1;
        if (attempt === 1) return json({ servers: [], defaults: DEFAULTS, limitBounds: LIMIT_BOUNDS });
        if (attempt === 2) {
          return json({
            servers: [], defaults: DEFAULTS, limitBounds: LIMIT_BOUNDS,
            oauthHourOptions: OAUTH_HOUR_OPTIONS, defaultOAuthHours: 999,
          });
        }
        return json({
          servers: [], defaults: DEFAULTS, limitBounds: LIMIT_BOUNDS,
          oauthHourOptions: OAUTH_HOUR_OPTIONS, defaultOAuthHours: DEFAULT_OAUTH_HOURS,
        });
      }
      return json({}, 404);
    },
  });
  await tick();
  assert.match(document.querySelector('#view [role=alert]').textContent, /OAuth 有效期选项缺失或格式异常/);
  document.querySelector('#view button.primary').click();
  await tick();
  assert.match(document.querySelector('#view [role=alert]').textContent, /OAuth 默认有效期缺失或格式异常/);
  document.querySelector('#view button.primary').click();
  await tick();
  assert.match(document.querySelector('#view').textContent, /还没有配置 MCP 服务/);
});

test('MCP 独立应用 OAuth 有效期使用服务端选项、支持免重测保存、在测试与保存中透传顶层 oauthHours 且定位 422', async t => {
  const crm = makeServer({
    id: '11111111-1111-4111-8111-111111111111', name: 'CRM', oauthHours: 720,
    oauth: {
      authorizationEndpoint: 'https://crm.example.test/oauth/start',
      tokenEndpoint: 'https://crm.example.test/oauth/token',
      clientId: 'crm-client',
      redirectUri: 'https://chat.example.test/api/me/mcp/oauth/callback',
      scope: 'crm.read',
    },
  });
  const hr = makeServer({
    id: '22222222-2222-4222-8222-222222222222', name: 'HR', endpoint: 'https://hr.example.test/mcp', oauthHours: 24,
  });
  const servers = [crm, hr];
  const calls = [];
  let failOAuthHoursOnce = true;

  const fetchImpl = async (url, init) => {
    if (url === '/api/me') return json({ id: 'a1', email: 'admin@example.test', role: 'admin' });
    if (url === '/api/auth/config') return json({});
    if (url === '/api/model') return json({ agentPolicy: GLOBAL_AGENT_POLICY });
    if (url === '/api/mcp') {
      return json({
        servers: servers.map(s => ({ ...s })), defaults: DEFAULTS, limitBounds: LIMIT_BOUNDS,
        oauthHourOptions: OAUTH_HOUR_OPTIONS, defaultOAuthHours: DEFAULT_OAUTH_HOURS,
      });
    }
    if (url.endsWith('/tools')) return json({ revision: 1, tools: makeTools() });
    if (url.endsWith('/metrics')) return json({ records: [] });
    if (url === '/api/mcp/test' && init?.method === 'POST') {
      const body = JSON.parse(init.body);
      calls.push({ url, body });
      return json({
        status: 'ok', checkedAt: '2026-12-31T02:00:00Z', latencyMs: 35,
        draftId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', expiresAt: '2026-12-31T02:10:00Z',
        oauthHours: body.oauthHours,
        tools: [{ name: 'lookup', description: '查询', schema: { type: 'object', properties: {} }, selectable: true, fingerprint: fp('1'), readOnly: 'declared' }],
      });
    }
    if (url === '/api/mcp/save' && init?.method === 'POST') {
      const body = JSON.parse(init.body);
      calls.push({ url, body });
      if (failOAuthHoursOnce) {
        failOAuthHoursOnce = false;
        return json({ message: '请选择有效的时长。', field: 'oauthHours' }, 422);
      }
      if (!body.id) {
        const created = makeServer({
          id: '33333333-3333-4333-8333-333333333333', name: body.name, endpoint: body.endpoint,
          oauthHours: body.oauthHours, revision: 1,
        });
        servers.push(created);
        return json({ server: { ...created } });
      }
      const target = servers.find(s => s.id === body.id);
      target.oauthHours = body.oauthHours;
      target.revision += 1;
      return json({ server: { ...target } });
    }
    return json({ message: 'unexpected ' + url }, 404);
  };

  const { document } = mountAdmin(t, { fetchImpl });
  await tick();
  assert.match(document.querySelector('.mcp-detail').textContent, /个人 OAuth 有效期.*720 小时（30 天）/);

  document.querySelector('[data-action="edit-server"]').click();
  await tick();
  const form = document.querySelector('form.mcp-form');
  const hoursSelect = form.querySelector('select[data-field="oauthHours"]');
  assert.deepEqual([...hoursSelect.options].map(o => [Number(o.value), o.textContent]), [
    [24, '24 小时（1 天）'],
    [72, '72 小时（3 天）'],
    [168, '168 小时（7 天）'],
    [336, '336 小时（14 天）'],
    [720, '720 小时（30 天）'],
  ]);
  hoursSelect.value = '168';
  hoursSelect.onchange();
  const saveBtn = form.querySelector('[data-action="save-mcp"]');
  assert.equal(saveBtn.disabled, false);

  form.querySelector('.mcp-oauth').open = false;
  saveBtn.click();
  await tick();
  assert.equal(form.querySelector('.mcp-oauth').open, true);
  assert.equal(hoursSelect.parentElement.querySelector('.select-trigger').getAttribute('aria-invalid'), 'true');
  assert.equal(calls.at(-1).body.oauthHours, 168);

  saveBtn.click();
  await tick();
  assert.match(document.querySelector('.mcp-detail').textContent, /个人 OAuth 有效期.*168 小时（7 天）/);

  document.querySelector(`.mcp-server-item[data-server-id="${hr.id}"]`).click();
  await tick();
  assert.match(document.querySelector('.mcp-detail').textContent, /24 小时（1 天）/);

  document.querySelector('[data-action="add-server"]').click();
  await tick();
  const addForm = document.querySelector('form.mcp-form');
  addForm.querySelector('[data-field="name"]').value = 'ERP';
  addForm.querySelector('[data-field="endpoint"]').value = 'https://erp.example.test/mcp';
  const addHours = addForm.querySelector('select[data-field="oauthHours"]');
  assert.equal(addHours.value, '720');
  addHours.value = '72';
  addHours.onchange();
  addForm.querySelector('[data-action="test-mcp"]').click();
  await tick();
  assert.equal(calls.at(-1).url, '/api/mcp/test');
  assert.equal(calls.at(-1).body.oauthHours, 72);
  assert.match(addForm.querySelector('.mcp-draft-meta').textContent, /OAuth 有效期 72 小时（3 天）/);

  addForm.querySelector('[data-action="save-mcp"]').click();
  await tick();
  assert.equal(calls.at(-1).url, '/api/mcp/save');
  assert.equal(calls.at(-1).body.oauthHours, 72);
  assert.match(document.querySelector('.mcp-detail').textContent, /72 小时（3 天）/);
});
