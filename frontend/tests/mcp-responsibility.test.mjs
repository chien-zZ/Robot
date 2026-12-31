import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_OAUTH_HOURS, DEFAULTS, GLOBAL_AGENT_POLICY, LIMIT_BOUNDS, OAUTH_HOUR_OPTIONS,
  deferred, fp, json, makeServer, makeTools, mountAdmin, tick,
} from './mcp-helpers.mjs';

function makeMockFetch(handlers = {}) {
  let server = handlers.server ?? makeServer({ revision: 2 });
  const getServers = () => (handlers.servers ? handlers.servers() : (server ? [server] : []));
  return {
    getServer: () => server,
    setServer: next => { server = next; },
    async fetchImpl(url, init) {
      const body = init?.body ? JSON.parse(init.body) : null;
      if (handlers.custom) {
        const res = await handlers.custom(url, init, body);
        if (res) return res;
      }
      if (url === '/api/me') return json({ id: 'a1', email: 'admin@example.test', role: 'admin' });
      if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
      if (url === '/api/mcp') {
        return json({
          servers: getServers(), defaults: DEFAULTS, limitBounds: LIMIT_BOUNDS,
          oauthHourOptions: OAUTH_HOUR_OPTIONS, defaultOAuthHours: DEFAULT_OAUTH_HOURS,
        });
      }
      if (url === '/api/model') return json({ agentPolicy: GLOBAL_AGENT_POLICY });
      if (url.endsWith('/tools')) return json({ revision: server?.revision ?? 1, tools: makeTools() });
      if (url.endsWith('/metrics')) return json({ records: [] });
      if (url === '/api/mcp/save' && init?.method === 'POST') {
        const changed = body.responsibility === '' || body.responsibility !== server?.responsibility;
        server = {
          ...(server || makeServer()),
          revision: (server?.revision ?? 0) + 1,
          name: body.name,
          responsibility: body.responsibility,
          responsibilityStale: changed ? false : Boolean(server?.responsibilityStale),
          endpoint: body.endpoint,
        };
        handlers.onSave?.(body);
        return json({ server });
      }
      return json({ message: 'unexpected ' + url }, 404);
    },
  };
}

test('MCP 主要职责字段文案、位置、长度校验、手动保存清空与详情防 XSS', async t => {
  const saved = [];
  const mock = makeMockFetch({ onSave: body => saved.push(body) });
  const { document } = mountAdmin(t, { fetchImpl: mock.fetchImpl });
  await tick();
  assert.equal(document.querySelector('.mcp-meta-responsibility dd').textContent, '未填写');
  assert.ok(document.querySelector('.mcp-meta-responsibility dd').classList.contains('is-empty'));

  document.querySelector('[data-action="edit-server"]').click();
  await tick();
  const form = document.querySelector('form.mcp-form');
  assert.equal([...form.querySelector('.mcp-form-grid').children].findIndex(n => n.classList.contains('mcp-responsibility-field')), 2);
  assert.equal(form.querySelector('.mcp-responsibility-label').textContent, '主要职责（选填）');
  assert.equal(form.querySelector('[data-action="generate-responsibility"]').textContent, '自动生成');
  assert.equal(form.querySelector('.mcp-responsibility-hint').textContent, '填写主要职责有助于大模型更准确地识别和使用该服务。');

  const area = form.querySelector('[data-field="responsibility"]');
  area.value = '😀'.repeat(501);
  area.oninput();
  form.querySelector('[data-action="save-mcp"]').click();
  await tick();
  assert.equal(saved.length, 0);
  assert.equal(area.getAttribute('aria-invalid'), 'true');

  area.value = '提供天气预报查询 <img src=x onerror=alert(1)> ' + '☀'.repeat(20);
  area.oninput();
  form.querySelector('[data-action="save-mcp"]').click();
  await tick();
  assert.equal(saved[0].draftId, undefined);
  assert.equal(document.querySelector('.mcp-meta-responsibility img'), null);
  assert.match(document.querySelector('.mcp-meta-responsibility dd').textContent, /<img src=x onerror=alert\(1\)>/);

  document.querySelector('[data-action="edit-server"]').click();
  await tick();
  const clearArea = document.querySelector('form.mcp-form [data-field="responsibility"]');
  clearArea.value = '';
  clearArea.oninput();
  document.querySelector('form.mcp-form [data-action="save-mcp"]').click();
  await tick();
  assert.equal(saved[1].responsibility, '');
  assert.equal(document.querySelector('.mcp-meta-responsibility dd').textContent, '未填写');
});

test('新建服务测试后自动生成不消耗草稿、未保存不落库，且 409 过期提示重测保留手动内容', async t => {
  const genCalls = [];
  const saved = [];
  let stale = false;
  const mock = makeMockFetch({
    server: null,
    onSave: body => saved.push(body),
    async custom(url, _init, body) {
      if (url === '/api/mcp/test') {
        return json({
          status: 'ok', checkedAt: '2026-12-31T01:00:00Z', latencyMs: 42,
          draftId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', expiresAt: '2026-12-31T01:10:00Z',
          tools: [{ name: 'lookup_weather', description: '查询天气', schema: { type: 'object' }, selectable: true, fingerprint: fp('1'), readOnly: 'declared' }],
        });
      }
      if (url === '/api/mcp/responsibility/generate') {
        genCalls.push(body);
        if (stale) return json({ message: '测试草稿已过期，请重新测试。', code: 'MCP_STALE' }, 409);
        return json({ responsibility: '提供指定城市的实时天气与短期预报查询。' });
      }
    },
  });
  const { document } = mountAdmin(t, { fetchImpl: mock.fetchImpl });
  await tick();
  document.querySelector('#view button.primary').click();
  await tick();
  const form = document.querySelector('form.mcp-form');
  const genBtn = form.querySelector('[data-action="generate-responsibility"]');
  assert.equal(genBtn.disabled, true);
  form.querySelector('[data-field="name"]').value = '天气助手';
  form.querySelector('[data-field="name"]').oninput();
  form.querySelector('[data-field="endpoint"]').value = 'https://weather.example.org/mcp';
  form.querySelector('[data-field="endpoint"]').oninput();
  form.querySelector('[data-field="notes"]').value = '内部备注';
  form.querySelector('[data-field="notes"]').oninput();
  form.querySelector('[data-action="test-mcp"]').click();
  await tick();

  genBtn.click();
  await tick();
  assert.equal(genCalls[0].draftId, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd');
  assert.equal(genCalls[0].notes, undefined);
  assert.equal(genCalls[0].responsibility, undefined);
  assert.equal(saved.length, 0);
  const area = form.querySelector('[data-field="responsibility"]');
  assert.match(area.value, /实时天气与短期预报查询/);
  assert.equal(form.querySelector('[data-action="save-mcp"]').disabled, false);

  area.value = '手动微调职责';
  area.oninput();
  stale = true;
  genBtn.click();
  await tick();
  assert.equal(area.value, '手动微调职责');
  assert.ok(form.querySelector('.mcp-draft-stale'));
  assert.equal(form.querySelector('[data-action="discard-stale-draft"]'), null);
  stale = false;
  form.querySelector('[data-action="retest-for-generate"]').click();
  await tick();
  form.querySelector('[data-action="save-mcp"]').click();
  await tick();
  assert.equal(saved[0].responsibility, '手动微调职责');
});

test('目录刷新提醒仅在修改或清空并保存后清除，未改职责保存保留提醒', async t => {
  const mock = makeMockFetch({
    server: makeServer({ revision: 5, responsibility: '原手动职责', responsibilityStale: false }),
    async custom(url) {
      if (url.endsWith('/refresh')) {
        const cur = mock.getServer();
        mock.setServer({ ...cur, revision: cur.revision + 1, responsibilityStale: true });
        return json({ revision: cur.revision + 1, discoveredAt: '2026-12-31T02:00:00Z', responsibilityStale: true, tools: makeTools() });
      }
    },
  });
  const { document } = mountAdmin(t, { fetchImpl: mock.fetchImpl });
  await tick();
  document.querySelector('[data-action="refresh-tools"]').click();
  await tick();
  assert.match(document.querySelector('.mcp-stale-banner').textContent, /修改或清空并保存后提醒清除/);

  document.querySelector('[data-action="review-responsibility"]').click();
  await tick();
  assert.match(document.querySelector('.mcp-responsibility-stale').textContent, /修改或清空主要职责并保存后提醒清除/);
  document.querySelector('[data-action="save-mcp"]').click();
  await tick();
  assert.ok(document.querySelector('.mcp-stale-banner'));

  document.querySelector('[data-action="review-responsibility"]').click();
  await tick();
  const area = document.querySelector('form.mcp-form [data-field="responsibility"]');
  area.value = '更新后的天气职责';
  area.oninput();
  document.querySelector('[data-action="save-mcp"]').click();
  await tick();
  assert.equal(document.querySelector('.mcp-stale-banner'), null);
});

test('编辑模式支持替换确认、飞行中编辑保护、502 重试与改连接中止迟到响应', async t => {
  const genCalls = [];
  let mode = 'error502';
  let slowGen = null;
  let aborted = false;
  const mock = makeMockFetch({
    server: makeServer({ revision: 5, responsibility: '原手动职责' }),
    async custom(url, init, body) {
      if (url !== '/api/mcp/responsibility/generate') return null;
      genCalls.push(body);
      if (mode === 'error502') return json({ message: '未能生成有效的服务职责，请重试或手动填写。', code: 'MCP_GENERATION_FAILED' }, 502);
      if (mode === 'slow') {
        slowGen = deferred();
        init?.signal?.addEventListener('abort', () => { aborted = true; });
        return slowGen.promise;
      }
      return json({ responsibility: '提供全国城市地理编码与七日天气预报查询。' });
    },
  });
  const { document } = mountAdmin(t, { fetchImpl: mock.fetchImpl });
  await tick();
  document.querySelector('[data-action="edit-server"]').click();
  await tick();
  const form = document.querySelector('form.mcp-form');
  const area = form.querySelector('[data-field="responsibility"]');

  form.querySelector('[data-action="generate-responsibility"]').click();
  await tick();
  assert.deepEqual(genCalls[0], { id: mock.getServer().id, revision: 5 });
  assert.equal(area.value, '原手动职责');
  mode = 'ok';
  form.querySelector('[data-action="retry-generate"]').click();
  await tick();
  assert.equal(area.value, '原手动职责');
  assert.equal(form.querySelector('.mcp-gen-candidate').hidden, false);
  form.querySelector('[data-action="discard-generated"]').click();
  assert.equal(area.value, '原手动职责');

  area.value = '';
  area.oninput();
  mode = 'slow';
  form.querySelector('[data-action="generate-responsibility"]').click();
  await tick(5);
  area.value = '飞行中手写内容';
  area.oninput();
  slowGen.resolve(json({ responsibility: '飞行中返回建议' }));
  await tick();
  assert.equal(area.value, '飞行中手写内容');
  assert.match(form.querySelector('.mcp-gen-title').textContent, /生成期间检测到手动修改/);
  form.querySelector('[data-action="apply-generated"]').click();
  assert.equal(area.value, '飞行中返回建议');

  form.querySelector('[data-action="generate-responsibility"]').click();
  await tick(5);
  const late = slowGen;
  form.querySelector('[data-field="endpoint"]').value = 'https://other.example.org/mcp';
  form.querySelector('[data-field="endpoint"]').oninput();
  assert.equal(aborted, true);
  late.resolve(json({ responsibility: '迟到建议' }));
  await tick();
  assert.equal(area.value, '飞行中返回建议');
});
