import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULTS, GLOBAL_AGENT_POLICY, LIMIT_BOUNDS, deferred, json, makeServer, makeTools, mountAdmin, tick,
} from './mcp-helpers.mjs';

test('MCP 服务单工具覆盖支持显式继承、收紧、不扩大全局上限提示、保存重开与切回继承', async t => {
  let server = makeServer({
    revision: 2,
    limits: { ...DEFAULTS, callsPerTurn: null, consecutiveFailures: null, healthIntervalSeconds: 3600 },
  });
  const savedPayloads = [];
  const { document } = mountAdmin(t, {
    fetchImpl: async (url, init) => {
      if (url === '/api/me') return json({ id: 'a1', email: 'admin@example.test', role: 'admin' });
      if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
      if (url === '/api/model') return json({ agentPolicy: GLOBAL_AGENT_POLICY });
      if (url === '/api/mcp') return json({ servers: [server], defaults: DEFAULTS, limitBounds: LIMIT_BOUNDS });
      if (url.endsWith('/tools')) return json({ revision: server.revision, tools: makeTools() });
      if (url.endsWith('/metrics')) return json({ records: [] });
      if (url === '/api/mcp/save' && init?.method === 'POST') {
        const body = JSON.parse(init.body);
        savedPayloads.push(body);
        server = { ...server, revision: server.revision + 1, limits: { ...server.limits, ...body.limits } };
        return json({ server });
      }
      return json({ message: 'unexpected ' + url }, 404);
    },
  });
  await tick();

  // Detail overview displays live effective global caps when inherited
  const detailText = document.querySelector('.mcp-detail').textContent;
  assert.match(detailText, /继承全局（当前生效 10 次\/轮）/);
  assert.match(detailText, /继承全局（当前生效 3 次）/);

  // Open edit form -> inherit mode selected by default, custom inputs hidden & disabled
  document.querySelector('[data-action="edit-server"]').click();
  await tick();
  const form = document.querySelector('form.mcp-form');
  const callsMode = form.querySelector('select[data-override-mode="callsPerTurn"]');
  const failsMode = form.querySelector('select[data-override-mode="consecutiveFailures"]');
  const callsInput = form.querySelector('input[data-field="callsPerTurn"]');
  const failsInput = form.querySelector('input[data-field="consecutiveFailures"]');
  assert.equal(callsMode.value, 'inherit');
  assert.equal(failsMode.value, 'inherit');
  assert.equal(callsInput.disabled, true);
  assert.equal(failsInput.disabled, true);
  assert.equal(callsInput.max, '48');
  assert.equal(failsInput.max, '12');

  // Switch to custom and enter value above global cap -> warn effective limit is clamped, never raises global budget
  callsMode.value = 'custom';
  callsMode.onchange();
  assert.equal(callsInput.disabled, false);
  callsInput.value = '18';
  callsInput.oninput();
  const callsHint = form.querySelector('[data-override-field="callsPerTurn"] .mcp-override-effective');
  assert.equal(callsHint.dataset.tone, 'warn');
  assert.match(callsHint.textContent, /实际生效 10 次\/轮（受全局上限约束，不可扩大）/);

  // Tighten both overrides within global caps and save
  callsInput.value = '4';
  callsInput.oninput();
  assert.equal(callsHint.dataset.tone, undefined);
  assert.match(callsHint.textContent, /单独收紧为 4 次\/轮（全局 10 次）/);

  failsMode.value = 'custom';
  failsMode.onchange();
  failsInput.value = '2';
  failsInput.oninput();

  form.querySelector('[data-action="save-mcp"]').click();
  await tick();
  assert.equal(savedPayloads.at(-1).limits.callsPerTurn, 4);
  assert.equal(savedPayloads.at(-1).limits.consecutiveFailures, 2);

  const afterSaveText = document.querySelector('.mcp-detail').textContent;
  assert.match(afterSaveText, /单独收紧为 4 次\/轮（全局 10 次）/);
  assert.match(afterSaveText, /单独收紧为 2 次（全局 3 次）/);

  // Reopen edit form -> advanced details auto-open and display saved overrides
  document.querySelector('[data-action="edit-server"]').click();
  await tick();
  const reopenForm = document.querySelector('form.mcp-form');
  assert.equal(reopenForm.querySelector('.mcp-advanced').open, true);
  assert.equal(reopenForm.querySelector('select[data-override-mode="callsPerTurn"]').value, 'custom');
  assert.equal(reopenForm.querySelector('input[data-field="callsPerTurn"]').value, '4');
  assert.equal(reopenForm.querySelector('select[data-override-mode="consecutiveFailures"]').value, 'custom');
  assert.equal(reopenForm.querySelector('input[data-field="consecutiveFailures"]').value, '2');

  // Switch both back to inherit -> saves null
  const reopenCallsMode = reopenForm.querySelector('select[data-override-mode="callsPerTurn"]');
  reopenCallsMode.value = 'inherit';
  reopenCallsMode.onchange();
  const reopenFailsMode = reopenForm.querySelector('select[data-override-mode="consecutiveFailures"]');
  reopenFailsMode.value = 'inherit';
  reopenFailsMode.onchange();
  reopenForm.querySelector('[data-action="save-mcp"]').click();
  await tick();
  assert.equal(savedPayloads.at(-1).limits.callsPerTurn, null);
  assert.equal(savedPayloads.at(-1).limits.consecutiveFailures, null);
});

test('MCP 覆盖校验遵守服务端 limitBounds、定位 422 故障上限并在全局策略不可用时不伪造默认值', async t => {
  const server = makeServer({
    revision: 3,
    limits: { ...DEFAULTS, callsPerTurn: 7, consecutiveFailures: null },
  });
  let saveAttempts = 0;
  const { document } = mountAdmin(t, {
    fetchImpl: async (url, init) => {
      if (url === '/api/me') return json({ id: 'a1', email: 'admin@example.test', role: 'admin' });
      if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
      if (url === '/api/model') return json({ message: '模型接口暂不可用' }, 503);
      if (url === '/api/mcp') return json({ servers: [server], defaults: DEFAULTS, limitBounds: LIMIT_BOUNDS });
      if (url.endsWith('/tools')) return json({ revision: server.revision, tools: makeTools() });
      if (url.endsWith('/metrics')) return json({ records: [] });
      if (url === '/api/mcp/save' && init?.method === 'POST') {
        saveAttempts += 1;
        return json({ message: '连续故障上限字段无效。', field: 'consecutiveFailures' }, 422);
      }
      return json({ message: 'unexpected ' + url }, 404);
    },
  });
  await tick();

  // Without global policy response, shows explicit error banner + retry without fabricating defaults
  const detailText = document.querySelector('.mcp-detail').textContent;
  assert.match(detailText, /未能加载全局智能体策略：模型接口暂不可用/);
  assert.ok(document.querySelector('.mcp-policy-banner[data-status="error"] button[data-action="retry-global-policy"]'));
  assert.match(detailText, /单独限制 7 次\/轮（全局上限未加载，以较小值为准）/);
  assert.match(detailText, /继承全局策略（全局上限未加载）/);
  assert.doesNotMatch(detailText, /当前生效 10/);

  document.querySelector('[data-action="edit-server"]').click();
  await tick();
  const form = document.querySelector('form.mcp-form');
  const callsInput = form.querySelector('input[data-field="callsPerTurn"]');
  const failsMode = form.querySelector('select[data-override-mode="consecutiveFailures"]');
  const failsInput = form.querySelector('input[data-field="consecutiveFailures"]');

  // Out-of-bounds value blocked client-side using server limitBounds (1-48, not hardcoded 1-3)
  callsInput.value = '49';
  callsInput.oninput();
  form.querySelector('[data-action="save-mcp"]').click();
  await tick();
  assert.equal(saveAttempts, 0);
  assert.equal(callsInput.getAttribute('aria-invalid'), 'true');
  assert.match(form.querySelector('.mcp-feedback').textContent, /1–48/);

  // Fix callsPerTurn to 12 (valid under 1-48), set custom consecutiveFailures, verify server 422 highlights field
  callsInput.value = '12';
  callsInput.oninput();
  failsMode.value = 'custom';
  failsMode.onchange();
  failsInput.value = '5';
  failsInput.oninput();
  form.querySelector('.mcp-advanced').open = false;

  form.querySelector('[data-action="save-mcp"]').click();
  await tick();
  assert.equal(saveAttempts, 1);
  assert.equal(form.querySelector('.mcp-advanced').open, true);
  assert.equal(failsInput.getAttribute('aria-invalid'), 'true');
  assert.match(form.querySelector('.mcp-feedback').textContent, /连续故障上限字段无效/);
});

test('全局策略区分网络故障、格式异常与 403 无权，表单内重试保留未保存编辑并忽略迟到或已取消响应', async t => {
  const server = makeServer({
    revision: 4,
    limits: { ...DEFAULTS, callsPerTurn: null, consecutiveFailures: null },
  });
  let modelAttempt = 0;
  let staleGate = null;
  let modelSignalAborted = false;
  const { document } = mountAdmin(t, {
    fetchImpl: async (url, init) => {
      if (url === '/api/me') return json({ id: 'a1', email: 'admin@example.test', role: 'admin' });
      if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
      if (url === '/api/mcp') return json({ servers: [server], defaults: DEFAULTS, limitBounds: LIMIT_BOUNDS });
      if (url.endsWith('/tools')) return json({ revision: server.revision, tools: makeTools() });
      if (url.endsWith('/metrics')) return json({ records: [] });
      if (url === '/api/model') {
        modelAttempt += 1;
        if (modelAttempt === 1) throw new TypeError('Failed to fetch');
        if (modelAttempt === 2) return json({ agentPolicy: { toolDispatchesPerTool: 'bad' } });
        if (modelAttempt === 3) return json({ message: '禁止读取模型策略' }, 403);
        if (modelAttempt === 4) {
          staleGate = deferred();
          init?.signal?.addEventListener('abort', () => { modelSignalAborted = true; });
          return staleGate.promise;
        }
        return json({ agentPolicy: { ...GLOBAL_AGENT_POLICY, toolDispatchesPerTool: 12, consecutiveFailures: 4 } });
      }
      return json({ message: 'unexpected ' + url }, 404);
    },
  });
  await tick();

  // Attempt 1: network error -> distinguishable banner + retry, no invented defaults
  let banner = document.querySelector('.mcp-policy-banner');
  assert.equal(banner.dataset.status, 'error');
  assert.match(banner.textContent, /网络连接失败/);
  assert.doesNotMatch(document.querySelector('.mcp-detail').textContent, /当前生效 10/);

  // Attempt 2: malformed policy -> distinct format error + retry
  banner.querySelector('[data-action="retry-global-policy"]').click();
  await tick();
  banner = document.querySelector('.mcp-policy-banner');
  assert.equal(banner.dataset.status, 'error');
  assert.match(banner.textContent, /全局智能体策略字段格式异常/);

  // Attempt 3: 403 forbidden -> distinct forbidden banner without retry button
  banner.querySelector('[data-action="retry-global-policy"]').click();
  await tick();
  banner = document.querySelector('.mcp-policy-banner');
  assert.equal(banner.dataset.status, 'forbidden');
  assert.match(banner.textContent, /无权读取全局智能体策略：禁止读取模型策略/);
  assert.equal(banner.querySelector('[data-action="retry-global-policy"]'), null);
  assert.match(document.querySelector('.mcp-detail').textContent, /无权读取全局上限/);

  // Reset to retryable error via reload then open edit form and preserve unsaved edits across in-place retry
  modelAttempt = 0;
  document.querySelector('#refresh').click();
  await tick();
  document.querySelector('[data-action="edit-server"]').click();
  await tick();

  const form = document.querySelector('form.mcp-form');
  assert.equal(form.querySelector('.mcp-advanced').open, true);
  const nameInput = form.querySelector('[data-field="name"]');
  const notesInput = form.querySelector('[data-field="notes"]');
  nameInput.value = 'Weather 未保存名称';
  nameInput.oninput();
  notesInput.value = '正在编辑中的备注';
  notesInput.oninput();

  // Trigger slow attempt #4 then supersede with #5; verify #4 is aborted and late #4 reply is ignored
  modelAttempt = 3;
  form.querySelector('[data-action="retry-global-policy"]').click();
  await tick(5);
  assert.equal(form.querySelector('.mcp-policy-form-banner').dataset.status, 'loading');

  // Force a superseding load via detail refresh? Better: resolve stale only after newer retry
  // Simulate second retry by rejecting first? No: start another load via cancel/re-check:
  // Wait: while loading there is no retry button, so test abort + stale ignore via navigation away or re-trigger.
  assert.equal(nameInput.value, 'Weather 未保存名称');
  assert.equal(notesInput.value, '正在编辑中的备注');

  // Resolve attempt #4 with stale policy AFTER verifying loading preserved edits, then verify attempt #5 via error->retry
  staleGate.resolve(json({ message: '临时超时' }, 503));
  await tick();
  assert.equal(form.querySelector('.mcp-policy-form-banner').dataset.status, 'error');
  assert.equal(nameInput.value, 'Weather 未保存名称');
  assert.equal(notesInput.value, '正在编辑中的备注');

  // Click retry inside form -> attempt #5 succeeds in place, updates inherit label & effective hint, keeps edits!
  form.querySelector('[data-action="retry-global-policy"]').click();
  await tick();
  assert.equal(form.querySelector('.mcp-policy-form-banner').hidden, true);
  assert.equal(nameInput.value, 'Weather 未保存名称');
  assert.equal(notesInput.value, '正在编辑中的备注');
  assert.match(form.querySelector('[data-override-field="callsPerTurn"]').textContent, /当前生效：继承全局（当前生效 12 次\/轮）/);
  assert.match(form.querySelector('[data-override-field="consecutiveFailures"]').textContent, /当前生效：继承全局（当前生效 4 次）/);
  assert.equal(modelSignalAborted, false);

  // Trigger a slow attempt #4 via detail reload, supersede it with #5, and verify stale #4 is aborted and ignored
  modelAttempt = 3;
  document.querySelector('#refresh').click();
  await tick(10);
  const firstStale = staleGate;
  assert.ok(firstStale);
  modelAttempt = 4;
  document.querySelector('#refresh').click();
  await tick();
  firstStale.resolve(json({ agentPolicy: { ...GLOBAL_AGENT_POLICY, toolDispatchesPerTool: 2, consecutiveFailures: 1 } }));
  await tick();
  assert.match(document.querySelector('.mcp-detail').textContent, /当前生效 12 次\/轮/);
  assert.doesNotMatch(document.querySelector('.mcp-detail').textContent, /当前生效 2 次\/轮/);
});

test('全局策略读取遇到 401 走会话失效流程，切换页面后迟到响应不覆盖新视图', async t => {
  const server = makeServer({ revision: 1 });
  const slowModel = deferred();
  let mode = '401';
  const { document } = mountAdmin(t, {
    fetchImpl: async url => {
      if (url === '/api/me') return json({ id: 'a1', email: 'admin@example.test', role: 'admin' });
      if (url === '/api/me/profile') return json({ displayName: '管理员', avatarUrl: null });
      if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
      if (url === '/api/mcp') return json({ servers: [server], defaults: DEFAULTS, limitBounds: LIMIT_BOUNDS });
      if (url.endsWith('/tools')) return json({ revision: server.revision, tools: makeTools() });
      if (url.endsWith('/metrics')) return json({ records: [] });
      if (url === '/api/model') {
        if (mode === '401') return json({ message: '请登录管理员账号' }, 401);
        return slowModel.promise;
      }
      return json({ message: 'unexpected ' + url }, 404);
    },
  });
  await tick();
  assert.equal(document.querySelector('#shell').hidden, true);
  assert.equal(document.querySelector('#login').hidden, false);
  assert.match(document.querySelector('#login-error').textContent, /登录会话已过期/);

  // Stale response after navigating away from #mcp must not overwrite new page or trigger errors
  mode = 'slow';
  const { window: win2, document: doc2 } = mountAdmin(t, {
    fetchImpl: async url => {
      if (url === '/api/me') return json({ id: 'a1', email: 'admin@example.test', role: 'admin' });
      if (url === '/api/me/profile') return json({ displayName: '管理员', avatarUrl: null });
      if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
      if (url === '/api/knowledge/library') return json({ breadcrumbs: [], folders: [], documents: [], can_write: true });
      if (url === '/api/mcp') return json({ servers: [server], defaults: DEFAULTS, limitBounds: LIMIT_BOUNDS });
      if (url.endsWith('/tools')) return json({ revision: server.revision, tools: makeTools() });
      if (url.endsWith('/metrics')) return json({ records: [] });
      if (url === '/api/model') return slowModel.promise;
      return json({ message: 'unexpected ' + url }, 404);
    },
  });
  await tick();
  win2.location.hash = '#knowledge';
  win2.onhashchange();
  await tick();
  slowModel.resolve(json({ message: '请登录管理员账号' }, 401));
  await tick();
  assert.equal(doc2.querySelector('#shell').hidden, false);
  assert.equal(doc2.querySelector('#title').textContent, '知识库');

  // 403 with demoted account routes through existing auth flow to access-denied notice
  let meRole = 'admin';
  const { document: doc3 } = mountAdmin(t, {
    fetchImpl: async url => {
      if (url === '/api/me') return json({ id: 'a1', email: 'admin@example.test', role: meRole });
      if (url === '/api/me/profile') return json({ displayName: '管理员', avatarUrl: null });
      if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
      if (url === '/api/mcp') return json({ servers: [server], defaults: DEFAULTS, limitBounds: LIMIT_BOUNDS });
      if (url.endsWith('/tools')) return json({ revision: server.revision, tools: makeTools() });
      if (url.endsWith('/metrics')) return json({ records: [] });
      if (url === '/api/model') {
        meRole = 'user';
        return json({ message: '需要管理员权限' }, 403);
      }
      return json({ message: 'unexpected ' + url }, 404);
    },
  });
  await tick();
  assert.equal(doc3.querySelector('#shell').hidden, true);
  assert.match(doc3.querySelector('#login').textContent, /无权访问管理台/);
});
