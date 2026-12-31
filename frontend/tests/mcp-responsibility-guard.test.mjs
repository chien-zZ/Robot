import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_OAUTH_HOURS, DEFAULTS, GLOBAL_AGENT_POLICY, LIMIT_BOUNDS, OAUTH_HOUR_OPTIONS,
  deferred, fp, json, makeServer, makeTools, mountAdmin, tick,
} from './mcp-helpers.mjs';

function makeGuardFetch(server, custom, onSave) {
  let current = server;
  return {
    getServer: () => current,
    async fetchImpl(url, init) {
      const body = init?.body ? JSON.parse(init.body) : null;
      const handled = custom && await custom(url, init, body);
      if (handled) return handled;
      if (url === '/api/me') return json({ id: 'a1', email: 'admin@example.test', role: 'admin' });
      if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
      if (url === '/api/mcp') {
        return json({
          servers: [current], defaults: DEFAULTS, limitBounds: LIMIT_BOUNDS,
          oauthHourOptions: OAUTH_HOUR_OPTIONS, defaultOAuthHours: DEFAULT_OAUTH_HOURS,
        });
      }
      if (url === '/api/model') return json({ agentPolicy: GLOBAL_AGENT_POLICY });
      if (url.endsWith('/tools')) return json({ revision: current.revision, tools: makeTools() });
      if (url.endsWith('/metrics')) return json({ records: [] });
      if (url === '/api/mcp/save' && init?.method === 'POST') {
        current = { ...current, revision: current.revision + 1, responsibility: body.responsibility };
        onSave?.(body);
        return json({ server: current });
      }
      return json({ message: 'unexpected ' + url }, 404);
    },
  };
}

test('已保存 409 重载保护未保存手动编辑，确认放弃后才重载；区分 422/503/403/401', async t => {
  let mode = 'empty422';
  let mcpLoads = 0;
  const mock = makeGuardFetch(makeServer({ revision: 7, responsibility: '保留的手动职责' }), async url => {
    if (url === '/api/mcp') mcpLoads += 1;
    if (url !== '/api/mcp/responsibility/generate') return null;
    if (mode === 'empty422') return json({ message: '暂无可用于生成职责的工具，请先测试或刷新目录。', code: 'MCP_EMPTY_CATALOG' }, 422);
    if (mode === 'unavail503') return json({ message: '请先启用生成模型。', code: 'MCP_MODEL_UNAVAILABLE' }, 503);
    if (mode === 'stale409') return json({ message: 'MCP 配置已更改，请刷新后重试。', code: 'MCP_STALE' }, 409);
    if (mode === 'forbidden403') return json({ message: '需要当前管理员权限。' }, 403);
    return json({ message: '登录已过期' }, 401);
  });
  const { document } = mountAdmin(t, { fetchImpl: mock.fetchImpl });
  await tick();
  document.querySelector('[data-action="edit-server"]').click();
  await tick();
  const form = document.querySelector('form.mcp-form');
  const area = form.querySelector('[data-field="responsibility"]');
  const genBtn = form.querySelector('[data-action="generate-responsibility"]');

  genBtn.click();
  await tick();
  assert.equal(form.querySelector('[data-action="retry-generate"]'), null);
  mode = 'unavail503';
  genBtn.click();
  await tick();
  assert.ok(form.querySelector('[data-action="retry-generate"]'));

  area.value = '刚修改未保存的职责';
  area.oninput();
  mode = 'stale409';
  form.querySelector('[data-action="retry-generate"]').click();
  await tick();
  const beforeLoads = mcpLoads;
  form.querySelector('[data-action="reload-stale-server"]').click();
  await tick();
  assert.equal(mcpLoads, beforeLoads);
  assert.equal(area.value, '刚修改未保存的职责');
  assert.ok(form.querySelector('[data-action="confirm-reload-stale"]'));
  form.querySelector('[data-action="cancel-reload-stale"]').click();
  assert.equal(area.value, '刚修改未保存的职责');

  form.querySelector('[data-action="reload-stale-server"]').click();
  form.querySelector('[data-action="confirm-reload-stale"]').click();
  await tick();
  assert.equal(mcpLoads, beforeLoads + 1);

  document.querySelector('[data-action="edit-server"]').click();
  await tick();
  mode = 'forbidden403';
  document.querySelector('form.mcp-form [data-action="generate-responsibility"]').click();
  await tick();
  assert.equal(document.querySelector('form.mcp-form [data-action="retry-generate"]'), null);
  mode = 'unauth401';
  document.querySelector('form.mcp-form [data-action="generate-responsibility"]').click();
  await tick();
  assert.equal(document.querySelector('#login').hidden, false);
});

test('未改连接时可显式放弃过期测试草稿以仅保存职责，改连接仍强制重测', async t => {
  const saved = [];
  const mock = makeGuardFetch(makeServer({ revision: 3, responsibility: '旧职责' }), async url => {
    if (url === '/api/mcp/test') {
      return json({
        status: 'ok', checkedAt: '2026-12-31T01:00:00Z', latencyMs: 30,
        draftId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', expiresAt: '2026-12-31T01:10:00Z',
        tools: [{ name: 'geocode_location', description: '查坐标', schema: { type: 'object' }, selectable: true, fingerprint: fp('a'), readOnly: 'declared' }],
      });
    }
    if (url === '/api/mcp/responsibility/generate') return json({ message: '测试草稿已失效。', code: 'MCP_STALE' }, 409);
  }, body => saved.push(body));
  const { document } = mountAdmin(t, { fetchImpl: mock.fetchImpl });
  await tick();
  document.querySelector('[data-action="edit-server"]').click();
  await tick();
  const form = document.querySelector('form.mcp-form');
  form.querySelector('[data-action="test-mcp"]').click();
  await tick();

  const area = form.querySelector('[data-field="responsibility"]');
  area.value = '仅更新主要职责';
  area.oninput();
  form.querySelector('[data-action="generate-responsibility"]').click();
  await tick();
  const saveBtn = form.querySelector('[data-action="save-mcp"]');
  assert.equal(saveBtn.disabled, true);
  assert.ok(form.querySelector('[data-action="discard-stale-draft"]'));

  const endpoint = form.querySelector('[data-field="endpoint"]');
  endpoint.value = 'https://changed.example.org/mcp';
  endpoint.oninput();
  assert.equal(form.querySelector('[data-action="discard-stale-draft"]'), null);
  assert.equal(saveBtn.disabled, true);

  endpoint.value = mock.getServer().endpoint;
  endpoint.oninput();
  form.querySelector('[data-action="discard-stale-draft"]').click();
  assert.equal(area.value, '仅更新主要职责');
  assert.equal(saveBtn.disabled, false);
  saveBtn.click();
  await tick();
  assert.equal(saved[0].draftId, undefined);
  assert.equal(saved[0].selections, undefined);
  assert.equal(saved[0].responsibility, '仅更新主要职责');
});

test('重测清除旧建议与取消中的生成提示，保存中断生成亦清除忙碌提示，且后台健康检查不覆盖编辑器', async t => {
  const healthGate = deferred();
  let slowGen = null;
  let genMode = 'ok';
  const mock = makeGuardFetch(makeServer({ revision: 4, responsibility: '已有职责' }), async url => {
    if (url.endsWith('/health')) return healthGate.promise;
    if (url === `/api/mcp/${mock.getServer().id}`) return json({ server: mock.getServer() });
    if (url === '/api/mcp/test') {
      return json({
        status: 'ok', checkedAt: '2026-12-31T01:00:00Z', latencyMs: 25,
        draftId: 'ffffffff-ffff-4fff-8fff-ffffffffffff', expiresAt: '2026-12-31T01:10:00Z',
        tools: [{ name: 't1', description: 'd', schema: { type: 'object' }, selectable: true, fingerprint: fp('1'), readOnly: 'declared' }],
      });
    }
    if (url === '/api/mcp/responsibility/generate') {
      if (genMode === 'ok') return json({ responsibility: '旧建议内容' });
      slowGen = deferred();
      return slowGen.promise;
    }
  });
  const { document } = mountAdmin(t, { fetchImpl: mock.fetchImpl });
  await tick();

  document.querySelector('[data-action="check-health"]').click();
  document.querySelector('[data-action="edit-server"]').click();
  await tick();
  const form = document.querySelector('form.mcp-form');
  const area = form.querySelector('[data-field="responsibility"]');
  area.value = '正在编辑的职责内容';
  area.oninput();
  healthGate.resolve(json({ status: 'ok', checkedAt: '2026-12-31T02:00:00Z' }));
  await tick();
  assert.equal(document.querySelector('form.mcp-form'), form);
  assert.equal(area.value, '正在编辑的职责内容');

  form.querySelector('[data-action="generate-responsibility"]').click();
  await tick();
  assert.equal(form.querySelector('.mcp-gen-candidate').hidden, false);
  form.querySelector('[data-action="test-mcp"]').click();
  await tick();
  assert.equal(form.querySelector('.mcp-gen-candidate').hidden, true);

  genMode = 'slow';
  form.querySelector('[data-action="generate-responsibility"]').click();
  await tick(5);
  assert.equal(form.querySelector('.mcp-gen-status').dataset.tone, 'busy');
  area.value = '超'.repeat(501);
  area.oninput();
  form.querySelector('[data-action="save-mcp"]').click();
  await tick();
  assert.equal(form.querySelector('.mcp-gen-status').hidden, true);
});
