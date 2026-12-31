import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_OAUTH_HOURS, DEFAULTS, GLOBAL_AGENT_POLICY, LIMIT_BOUNDS, OAUTH_HOUR_OPTIONS,
  deferred, fp, json, makeServer, makeTools, mountAdmin, stubDialogs, tick,
} from './mcp-helpers.mjs';

const mcpList = servers => json({
  servers, defaults: DEFAULTS, limitBounds: LIMIT_BOUNDS,
  oauthHourOptions: OAUTH_HOUR_OPTIONS, defaultOAuthHours: DEFAULT_OAUTH_HOURS,
});

test('MCP 导航位于模型设置旁，覆盖加载、错误重试、403 无权与空态，且不请求知识库接口', async t => {
  const seen = [];
  let attempt = 0;
  const pending = deferred();
  const { document } = mountAdmin(t, {
    fetchImpl: async url => {
      seen.push(url);
      if (url === '/api/me') return json({ id: 'a1', email: 'admin@example.test', role: 'admin' });
      if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
      if (url === '/api/mcp') {
        attempt++;
        if (attempt === 1) return pending.promise;
        if (attempt === 2) return json({ servers: [] });
        if (attempt === 3) return json({ servers: [], defaults: DEFAULTS });
        if (attempt === 4) return json({ message: 'MCP 服务列表暂不可用' }, 503);
        if (attempt === 5) return json({ message: '需要当前管理员权限。' }, 403);
        return mcpList([]);
      }
      return json({ message: 'unexpected ' + url }, 404);
    },
  });
  await tick();
  const navLinks = [...document.querySelectorAll('#masthead-drawer nav a')].map(a => [a.hash, a.textContent]);
  const modelIdx = navLinks.findIndex(([h]) => h === '#model');
  assert.deepEqual(navLinks[modelIdx + 1], ['#mcp', 'MCP 配置']);
  assert.equal(document.querySelector('#title').textContent, 'MCP 配置');
  assert.match(document.querySelector('#view').textContent, /正在加载 MCP 服务列表/);
  assert.equal(seen.some(u => u.includes('/api/knowledge')), false);

  pending.resolve(mcpList([]));
  await tick();
  assert.match(document.querySelector('#view').textContent, /还没有配置 MCP 服务/);
  assert.ok(document.querySelector('#view button.primary'));

  document.querySelector('#refresh').click();
  await tick();
  assert.match(document.querySelector('#view [role=alert]').textContent, /默认配置缺失或格式异常/);
  document.querySelector('#view button.primary').click();
  await tick();
  assert.match(document.querySelector('#view [role=alert]').textContent, /限额边界缺失或格式异常/);
  document.querySelector('#view button.primary').click();
  await tick();
  assert.match(document.querySelector('#view [role=alert]').textContent, /MCP 服务列表暂不可用/);
  document.querySelector('#view button.primary').click();
  await tick();
  assert.match(document.querySelector('#view h2').textContent, /无权管理 MCP 服务/);
  document.querySelector('#view button.primary').click();
  await tick();
  assert.match(document.querySelector('#view').textContent, /还没有配置 MCP 服务/);
});

test('MCP 创建流程支持认证/额外参数/定时计划、测试草稿审批、只读确认、改连接失效草稿、可选启用及不留凭据', async t => {
  const requests = [];
  let savedServer = null;
  const draftTools = [
    {
      name: 'geocode_location', description: '查坐标', schema: { type: 'object', properties: {} },
      selectable: true, fingerprint: fp('1'), readOnly: 'declared',
    },
    {
      name: 'get_weather_forecast', description: '查天气', schema: { type: 'object', properties: {} },
      selectable: true, fingerprint: fp('2'), readOnly: 'attestation_required',
    },
    {
      name: 'dangerous_write', description: '危险写', schema: { type: 'object', properties: {} },
      selectable: false, fingerprint: fp('3'), readOnly: 'blocked',
    },
  ];
  const { window, document } = mountAdmin(t, {
    fetchImpl: async (url, init) => {
      if (url === '/api/me') return json({ id: 'a1', email: 'admin@example.test', role: 'admin' });
      if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
      if (url === '/api/mcp') return mcpList(savedServer ? [savedServer] : []);
      if (url === '/api/model') return json({ agentPolicy: GLOBAL_AGENT_POLICY });
      if (url === '/api/mcp/test' && init?.method === 'POST') {
        const body = JSON.parse(init.body);
        requests.push({ url, body });
        return json({
          status: 'ok', checkedAt: '2026-12-17T10:00:00Z', latencyMs: 64,
          draftId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', expiresAt: '2026-12-17T10:10:00Z',
          oauthHours: body.oauthHours ?? DEFAULT_OAUTH_HOURS,
          tools: draftTools,
        });
      }
      if (url === '/api/mcp/save' && init?.method === 'POST') {
        const body = JSON.parse(init.body);
        requests.push({ url, body });
        savedServer = makeServer({
          name: body.name, notes: body.notes, endpoint: body.endpoint, enabled: false,
          auth: { mode: body.auth.mode, name: body.auth.name ?? null, configured: body.auth.mode !== 'none' },
          extraHeaders: body.extraHeaders, queryParams: body.queryParams, limits: body.limits,
        });
        return json({ server: savedServer });
      }
      if (url === `/api/mcp/${savedServer?.id}/status` && init?.method === 'POST') {
        const body = JSON.parse(init.body);
        requests.push({ url, body });
        savedServer = { ...savedServer, enabled: body.enabled, revision: savedServer.revision + 1 };
        return json({ server: savedServer });
      }
      if (url.endsWith('/tools')) return json({ revision: savedServer.revision, tools: makeTools() });
      if (url.endsWith('/metrics')) return json({ records: [] });
      return json({ message: 'unexpected ' + url }, 404);
    },
  });
  await tick();
  document.querySelector('#view button.primary').click();
  await tick();

  const form = document.querySelector('form.mcp-form');
  const setVal = (selector, val) => {
    const node = form.querySelector(selector);
    node.value = val;
    node.oninput?.();
    node.onchange?.();
  };
  setVal('[data-field="name"]', 'Weather');
  setVal('[data-field="endpoint"]', 'https://weather.chukai.io/mcp');
  setVal('select[aria-label="认证方式"]', 'header');
  setVal('input[placeholder*="X-Api-Key"]', 'X-Weather-Key');
  setVal('[data-field="auth.secret"]', 'super-secret-token');
  setVal('select[aria-label="健康检查方式"]', '3600');
  setVal('[data-field="notes"]', '天气文档已核对');

  // Add extra header inside advanced options
  form.querySelector('.mcp-advanced summary').click();
  form.querySelector('[data-field="extraHeaders"] button').click();
  const [hKey, hVal] = form.querySelectorAll('[data-field="extraHeaders"] .mcp-kv-row input');
  hKey.value = 'Accept-Language';
  hKey.oninput();
  hVal.value = 'zh-CN';
  hVal.oninput();

  // Save button disabled until tested
  const saveBtn = form.querySelector('[data-action="save-mcp"]');
  assert.equal(saveBtn.disabled, true);

  // Test connection
  form.querySelector('[data-action="test-mcp"]').click();
  await tick();
  assert.equal(requests[0].url, '/api/mcp/test');
  assert.equal(requests[0].body.auth.secret, 'super-secret-token');
  assert.deepEqual(requests[0].body.extraHeaders, { 'Accept-Language': 'zh-CN' });
  assert.equal(requests[0].body.limits.healthIntervalSeconds, 3600);

  // Verify blocked tool is disabled
  const blockedCheck = form.querySelector('input[data-select-tool="dangerous_write"]');
  assert.equal(blockedCheck.disabled, true);

  // Select declared tool and attestation_required tool
  const geoCheck = form.querySelector('input[data-select-tool="geocode_location"]');
  geoCheck.checked = true;
  geoCheck.onchange();
  const weatherCheck = form.querySelector('input[data-select-tool="get_weather_forecast"]');
  weatherCheck.checked = true;
  weatherCheck.onchange();

  // Save disabled until attestation is checked
  assert.equal(saveBtn.disabled, true);
  const attestCheck = form.querySelector('input[data-attest-tool="get_weather_forecast"]');
  assert.ok(attestCheck);
  attestCheck.checked = true;
  attestCheck.onchange();
  assert.equal(saveBtn.disabled, false);

  // Changing notes does NOT invalidate draft, but changing endpoint DOES
  setVal('[data-field="notes"]', '天气文档与只读说明已核对');
  assert.equal(form.querySelector('.mcp-draft-stale'), null);
  setVal('[data-field="endpoint"]', 'https://weather2.chukai.io/mcp');
  assert.ok(form.querySelector('.mcp-draft-stale'));
  assert.equal(saveBtn.disabled, true);

  // Restore endpoint and re-test
  setVal('[data-field="endpoint"]', 'https://weather.chukai.io/mcp');
  form.querySelector('[data-action="test-mcp"]').click();
  await tick();
  const geoCheck2 = form.querySelector('input[data-select-tool="geocode_location"]');
  geoCheck2.checked = true;
  geoCheck2.onchange();
  const weatherCheck2 = form.querySelector('input[data-select-tool="get_weather_forecast"]');
  weatherCheck2.checked = true;
  weatherCheck2.onchange();
  const attestCheck2 = form.querySelector('input[data-attest-tool="get_weather_forecast"]');
  attestCheck2.checked = true;
  attestCheck2.onchange();

  // Opt in to enable after save
  const enableBox = form.querySelector('.mcp-enable-after input[type="checkbox"]');
  enableBox.checked = true;
  enableBox.onchange();

  saveBtn.click();
  await tick();

  const saveReq = requests.find(r => r.url === '/api/mcp/save');
  assert.equal(saveReq.body.draftId, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd');
  assert.deepEqual(saveReq.body.selections, [
    { name: 'geocode_location', fingerprint: fp('1') },
    { name: 'get_weather_forecast', fingerprint: fp('2'), attestedReadOnly: true },
  ]);
  const statusReq = requests.find(r => r.url.endsWith('/status'));
  assert.deepEqual(statusReq.body, { revision: 1, enabled: true });

  // No secret persisted in browser storage or DOM
  assert.equal(window.localStorage.length, 0);
  assert.equal(window.sessionStorage.length, 0);
  assert.doesNotMatch(document.body.textContent, /super-secret-token/);
  assert.match(document.querySelector('.mcp-detail').textContent, /已加密配置凭据/);
});

test('MCP 详情支持目录刷新/保存、手动健康检查、429 冷却、409 冲突、422 定位、删除确认及防 XSS 与迟到响应隔离', async t => {
  const s1 = makeServer({ id: '11111111-1111-4111-8111-111111111111', name: 'Weather', revision: 2 });
  const s2 = makeServer({
    id: '22222222-2222-4222-8222-222222222222', name: 'Exa', endpoint: 'https://mcp.exa.ai/mcp',
    enabled: false, limits: { ...DEFAULTS, healthIntervalSeconds: null },
    health: { status: 'unchecked', checkedAt: null, nextCheckAt: null, cooldownUntil: null },
  });
  let servers = [s1, s2];
  let tools1 = makeTools();
  let metricsAttempt = 0;
  let healthAttempt = 0;
  const slowS2Tools = deferred();
  const requests = [];

  const { document } = mountAdmin(t, {
    fetchImpl: async (url, init) => {
      requests.push({ url, method: init?.method || 'GET', body: init?.body ? JSON.parse(init.body) : null });
      if (url === '/api/me') return json({ id: 'a1', email: 'admin@example.test', role: 'admin' });
      if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
      if (url === '/api/mcp') return mcpList(servers.map(s => ({ ...s })));
      if (url === '/api/model') return json({ agentPolicy: GLOBAL_AGENT_POLICY });
      if (url === `/api/mcp/${s1.id}`) return json({ server: { ...servers.find(s => s.id === s1.id) } });
      if (url === `/api/mcp/${s1.id}/tools`) return json({ revision: servers[0].revision, tools: tools1 });
      if (url === `/api/mcp/${s1.id}/metrics`) {
        metricsAttempt++;
        if (metricsAttempt === 1) return json({ message: '统计查询超时' }, 503);
        return json({ records: [{ kind: 'tool', outcome: 'ok', daily: 5, monthly: 12 }] });
      }
      if (url === `/api/mcp/${s2.id}/tools`) return slowS2Tools.promise;
      if (url === `/api/mcp/${s2.id}/metrics`) return json({ records: [] });
      if (url === `/api/mcp/${s1.id}/refresh`) {
        servers[0].revision += 1;
        tools1 = [
          { ...tools1[0], state: 'held', readOnlyAttested: false },
          { ...tools1[2], state: 'missing', selectable: false },
        ];
        return json({ revision: servers[0].revision, discoveredAt: '2026-12-17T10:30:00Z', tools: tools1 });
      }
      if (url === `/api/mcp/${s1.id}/tools/save`) {
        const body = JSON.parse(init.body);
        servers[0].revision += 1;
        tools1 = tools1.map(item => (
          body.selections.some(sel => sel.name === item.name) ? { ...item, state: 'approved' } : item
        ));
        return json({ revision: servers[0].revision, tools: tools1 });
      }
      if (url === `/api/mcp/${s1.id}/health`) {
        healthAttempt++;
        if (healthAttempt === 1) return json({ message: 'MCP 检查达到限额或仍在冷却。' }, 429);
        servers[0].health = { status: 'ok', checkedAt: '2026-12-17T10:40:00Z', nextCheckAt: '2026-12-17T11:40:00Z', cooldownUntil: null };
        return json({ status: 'ok', checkedAt: '2026-12-17T10:40:00Z' });
      }
      if (url === `/api/mcp/${s1.id}/status`) {
        return json({ message: 'MCP 配置已更改，请刷新后重试。', code: 'MCP_STALE' }, 409);
      }
      if (url === '/api/mcp/save') {
        return json({ message: 'MCP 配置字段无效。', field: 'connectMs' }, 422);
      }
      if (url === `/api/mcp/${s1.id}/delete`) {
        servers = servers.filter(s => s.id !== s1.id);
        return json({ id: s1.id });
      }
      return json({ message: 'unexpected ' + url }, 404);
    },
  });
  await tick();

  // XSS check: tool description with <img> renders as text, not an <img> element
  assert.equal(document.querySelector('.mcp-tool-list img'), null);
  assert.match(document.querySelector('.mcp-tool-list').textContent, /<img src=x onerror=alert\(1\)>/);

  // Metrics error + retry
  assert.match(document.querySelector('.mcp-metrics-body').textContent, /统计查询超时/);
  document.querySelector('.mcp-metrics-body button').click();
  await tick();
  assert.match(document.querySelector('.mcp-metrics-table').textContent, /网页对话调用.*成功.*5.*12/);

  // Refresh catalog -> held & missing states
  document.querySelector('[data-action="refresh-tools"]').click();
  await tick();
  assert.match(document.querySelector('.mcp-tool-list').textContent, /待重新确认/);
  assert.match(document.querySelector('.mcp-tool-list').textContent, /已消失（不可用）/);

  // Re-approve held tool and save tools
  const geoBox = document.querySelector('input[data-select-tool="geocode_location"]');
  geoBox.checked = true;
  geoBox.onchange();
  document.querySelector('[data-action="save-tools"]').click();
  await tick();
  assert.match(document.querySelector('.mcp-feedback').textContent, /工具授权已保存（已批准 1 个工具）/);

  // Health check 429 cooldown -> retry succeeds
  document.querySelector('[data-action="check-health"]').click();
  await tick();
  assert.match(document.querySelector('.mcp-feedback').textContent, /冷却/);
  document.querySelector('[data-action="check-health"]').click();
  await tick();
  assert.match(document.querySelector('.mcp-feedback').textContent, /手动健康检查完成/);

  // 409 MCP_STALE shows reload button
  document.querySelector('[data-action="toggle-status"]').click();
  await tick();
  assert.match(document.querySelector('.mcp-feedback').textContent, /已更改/);
  assert.ok([...document.querySelectorAll('.mcp-feedback button')].some(b => b.textContent === '重新加载'));

  // Edit server -> 422 on advanced field auto-opens <details> and sets aria-invalid
  document.querySelector('[data-action="edit-server"]').click();
  await tick();
  const editForm = document.querySelector('form.mcp-form');
  editForm.querySelector('[data-action="save-mcp"]').click();
  await tick();
  assert.equal(editForm.querySelector('.mcp-advanced').open, true);
  assert.equal(editForm.querySelector('[data-field="connectMs"]').getAttribute('aria-invalid'), 'true');
  editForm.querySelector('button.quiet').click();
  await tick();

  // Switch to s2 then back to s1 before slow s2 tools resolve -> late response must NOT overwrite s1
  document.querySelector(`.mcp-server-item[data-server-id="${s2.id}"]`).click();
  document.querySelector(`.mcp-server-item[data-server-id="${s1.id}"]`).click();
  slowS2Tools.resolve(json({
    revision: 1,
    tools: [{
      name: 'late_exa_tool', state: 'off', description: '', schema: {},
      selectable: true, fingerprint: fp('9'), readOnly: 'declared',
    }],
  }));
  await tick();
  assert.doesNotMatch(document.querySelector('.mcp-detail').textContent, /late_exa_tool/);

  // Delete server with confirmation dialog: cancel does nothing, confirm deletes
  stubDialogs(document);
  const dialog = document.querySelector('dialog.confirmation');
  document.querySelector('[data-action="delete-server"]').click();
  assert.equal(dialog.hasAttribute('open'), true);
  dialog.querySelector('button.secondary').click();
  assert.equal(requests.some(r => r.url.endsWith('/delete')), false);

  document.querySelector('[data-action="delete-server"]').click();
  dialog.querySelector('button.danger').click();
  await tick();
  assert.equal(requests.some(r => r.url === `/api/mcp/${s1.id}/delete`), true);
  assert.equal(document.querySelectorAll('.mcp-server-item').length, 1);
  assert.match(document.querySelector('#mcp-detail-title').textContent, /Exa/);
});

test('MCP 编辑区分仅元数据保存与连接/凭据/请求头变更重测门禁，409 过期草稿阻断直接保存', async t => {
  let server = makeServer({
    revision: 4,
    auth: { mode: 'bearer', name: null, configured: true },
    extraHeaders: { 'accept-language': 'zh-CN' },
  });
  const calls = [];
  let failStaleOnce = true;
  const { document } = mountAdmin(t, {
    fetchImpl: async (url, init) => {
      const body = init?.body ? JSON.parse(init.body) : null;
      calls.push({ url, method: init?.method || 'GET', body });
      if (url === '/api/me') return json({ id: 'a1', email: 'admin@example.test', role: 'admin' });
      if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
      if (url === '/api/mcp') return mcpList([server]);
      if (url === '/api/model') return json({ agentPolicy: GLOBAL_AGENT_POLICY });
      if (url.endsWith('/tools')) return json({ revision: server.revision, tools: makeTools() });
      if (url.endsWith('/metrics')) return json({ records: [] });
      if (url === '/api/mcp/test') {
        return json({
          status: 'ok', checkedAt: '2026-12-17T10:30:00Z', latencyMs: 40,
          draftId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', expiresAt: '2026-12-17T10:40:00Z',
          oauthHours: body?.oauthHours ?? DEFAULT_OAUTH_HOURS,
          tools: [{
            name: 'geocode_location', description: '查坐标', schema: { type: 'object', properties: {} },
            selectable: true, fingerprint: fp('a'), readOnly: 'declared',
          }],
        });
      }
      if (url === '/api/mcp/save') {
        if (body.draftId && failStaleOnce) {
          failStaleOnce = false;
          return json({ message: 'MCP 配置已更改，请刷新后重试。', code: 'MCP_STALE' }, 409);
        }
        server = {
          ...server, revision: server.revision + 1, name: body.name, notes: body.notes,
          endpoint: body.endpoint, extraHeaders: body.extraHeaders, limits: body.limits,
        };
        return json({ server });
      }
      return json({ message: 'unexpected ' + url }, 404);
    },
  });
  await tick();

  document.querySelector('[data-action="edit-server"]').click();
  await tick();
  const form = document.querySelector('form.mcp-form');
  const saveBtn = form.querySelector('[data-action="save-mcp"]');
  const notes = form.querySelector('[data-field="notes"]');
  notes.value = '仅更新备注，无需重测';
  notes.oninput();
  assert.equal(saveBtn.disabled, false);
  saveBtn.click();
  await tick();
  const metaSave = calls.find(c => c.url === '/api/mcp/save');
  assert.equal(metaSave.body.draftId, undefined);
  assert.equal(metaSave.body.notes, '仅更新备注，无需重测');

  document.querySelector('[data-action="edit-server"]').click();
  await tick();
  const editForm = document.querySelector('form.mcp-form');
  const editSave = editForm.querySelector('[data-action="save-mcp"]');
  const endpoint = editForm.querySelector('[data-field="endpoint"]');
  endpoint.value = 'https://weather-v2.chukai.io/mcp';
  endpoint.oninput();
  assert.equal(editSave.disabled, true);
  assert.match(editSave.textContent, /重新测试/);

  editForm.querySelector('[data-action="test-mcp"]').click();
  await tick();
  assert.equal(editSave.disabled, false);
  editSave.click();
  await tick();
  assert.equal(editSave.disabled, true);
  assert.ok(editForm.querySelector('.mcp-draft-stale'));

  // Reverting endpoint after 409 MCP_STALE still requires retest until tested again
  endpoint.value = server.endpoint;
  endpoint.oninput();
  assert.equal(editSave.disabled, true);

  editForm.querySelector('[data-action="test-mcp"]').click();
  await tick();
  assert.equal(editSave.disabled, false);
  editSave.click();
  await tick();
  assert.match(document.querySelector('.mcp-feedback').textContent, /已保存服务并应用工具审批草稿/);
});

test('相同远端元信息下仅原连接保留审批与只读确认，替换地址/认证/额外参数或测试期间改写均清空并阻断绑定', async t => {
  const server = makeServer({
    revision: 5, auth: { mode: 'bearer', name: null, configured: true }, extraHeaders: { 'accept-language': 'zh-CN' },
  });
  const savedTools = [
    { ...makeTools()[0], state: 'approved' },
    { ...makeTools()[1], state: 'approved', readOnlyAttested: true },
  ];
  const remoteTools = savedTools.map(({ name, description, schema, selectable, fingerprint, readOnly }) => (
    { name, description, schema, selectable, fingerprint, readOnly }
  ));
  let pendingTest = null;
  const { document } = mountAdmin(t, {
    fetchImpl: async url => {
      if (url === '/api/me') return json({ id: 'a1', email: 'admin@example.test', role: 'admin' });
      if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
      if (url === '/api/mcp') return mcpList([server]);
      if (url === '/api/model') return json({ agentPolicy: GLOBAL_AGENT_POLICY });
      if (url.endsWith('/tools')) return json({ revision: server.revision, tools: savedTools });
      if (url.endsWith('/metrics')) return json({ records: [] });
      if (url === '/api/mcp/test') {
        const reply = json({
          status: 'ok', checkedAt: '2026-12-17T10:30:00Z', latencyMs: 30,
          draftId: 'ffffffff-ffff-4fff-8fff-ffffffffffff', expiresAt: '2026-12-17T10:40:00Z',
          oauthHours: DEFAULT_OAUTH_HOURS, tools: remoteTools,
        });
        return pendingTest ? pendingTest.promise.then(() => reply) : reply;
      }
      return json({ message: 'unexpected ' + url }, 404);
    },
  });
  await tick();
  document.querySelector('[data-action="edit-server"]').click();
  await tick();
  const form = document.querySelector('form.mcp-form');
  const testBtn = form.querySelector('[data-action="test-mcp"]');
  const saveBtn = form.querySelector('[data-action="save-mcp"]');
  const endpoint = form.querySelector('[data-field="endpoint"]');
  const secret = form.querySelector('[data-field="auth.secret"]');
  const assertSelections = (geo, weather, attest) => {
    assert.equal(form.querySelector('input[data-select-tool="geocode_location"]').checked, geo);
    assert.equal(form.querySelector('input[data-select-tool="get_weather_forecast"]').checked, weather);
    const box = form.querySelector('input[data-attest-tool="get_weather_forecast"]');
    assert.equal(attest === null ? box : box?.checked, attest);
  };

  // Unchanged connection preserves approved selection and read-only attestation
  testBtn.click();
  await tick();
  assertSelections(true, true, true);
  assert.equal(saveBtn.disabled, false);

  // Replacement endpoint with identical remote fingerprints resets selections & attestations
  endpoint.value = 'https://other-host.example.org/mcp';
  endpoint.oninput();
  secret.value = 'new-secret-for-other-host';
  secret.oninput();
  testBtn.click();
  await tick();
  assertSelections(false, false, null);

  // Changed auth or extra header on original endpoint also resets selections & attestations
  endpoint.value = server.endpoint;
  endpoint.oninput();
  secret.value = 'rotated-secret';
  secret.oninput();
  testBtn.click();
  await tick();
  assertSelections(false, false, null);

  secret.value = '';
  secret.oninput();
  const headerVal = form.querySelectorAll('[data-field="extraHeaders"] .mcp-kv-row input')[1];
  headerVal.value = 'en-US';
  headerVal.oninput();
  testBtn.click();
  await tick();
  assertSelections(false, false, null);

  // Editing endpoint while test is in flight prevents binding draft to mutated fields
  headerVal.value = 'zh-CN';
  headerVal.oninput();
  pendingTest = deferred();
  testBtn.click();
  endpoint.value = 'https://mutated-in-flight.example.org/mcp';
  endpoint.oninput();
  pendingTest.resolve();
  pendingTest = null;
  await tick();
  assert.ok(form.querySelector('.mcp-draft-stale'));
  assert.equal(saveBtn.disabled, true);
  assertSelections(false, false, null);
});
