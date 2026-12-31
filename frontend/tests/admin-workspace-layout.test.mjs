import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  DEFAULT_OAUTH_HOURS, DEFAULTS, LIMIT_BOUNDS, OAUTH_HOUR_OPTIONS,
  deferred, json, makeServer, mountAdmin, tick,
} from './mcp-helpers.mjs';

const SAMPLE_POOL = [
  {
    id: 'c1', label: '主用模型', base: 'https://primary.test/v1',
    model: 'gpt-4.1', protocol: 'responses', enabled: true, hasKey: true,
  },
  {
    id: 'c2', label: '备选模型', base: 'https://backup.test/v1',
    model: 'deepseek-chat', protocol: 'chat', enabled: true, hasKey: true,
  },
];

function createFullAdminFetch(overrides = {}) {
  return async (url, options = {}) => {
    if (overrides[url]) return overrides[url](url, options);
    if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
    if (url === '/api/me') return json({ id: 'a1', email: 'admin@example.test', role: 'admin' });
    if (url === '/api/me/profile') return json({ displayName: '管理员', avatarUrl: null });
    if (url === '/api/knowledge/library') {
      return json({ breadcrumbs: [], folders: [], documents: [], can_write: true });
    }
    if (url === '/api/model' && !options.method) {
      return json({
        revision: 1, mode: 'model', text: '收到', systemPrompt: '保持简洁',
        pool: SAMPLE_POOL, reviewPool: null,
      });
    }
    if (url === '/api/model/embedding') return json({ model: 'embed-v1', enabled: true });
    if (url === '/api/mcp') {
      return json({
        servers: [makeServer({ id: 'srv-1', name: '内部检索' })],
        defaults: DEFAULTS, limitBounds: LIMIT_BOUNDS,
        oauthHourOptions: OAUTH_HOUR_OPTIONS, defaultOAuthHours: DEFAULT_OAUTH_HOURS,
      });
    }
    if (url === '/api/admin/session-policy') {
      return json({ hours: 168, options: OAUTH_HOUR_OPTIONS });
    }
    if (url === '/api/mcp/srv-1/tools') return json({ tools: [] });
    if (url === '/api/mcp/srv-1/metrics') return json({ records: [] });
    if (url.startsWith('/api/admin/users?')) {
      return json({
        users: [{ id: 'a1', email: 'admin@example.test', role: 'admin', status: 'active' }],
        total: 1, page: 1, pageSize: 20,
      });
    }
    if (url.startsWith('/api/admin/users/a1/events')) return json({ events: [], nextCursor: null });
    if (url.startsWith('/api/admin/passes')) return json({ passes: [], nextOffset: null });
    if (url === '/api/smtp') return json({ enabled: false });
    if (url.startsWith('/api/traces/tr-1')) {
      return json({ id: 'tr-1', platform: 'web', slot: 'web', started: 1734700000000, outcome: 'ended', events: [] });
    }
    if (url.startsWith('/api/traces')) return json({ rows: [], next: null });
    return json({ message: 'unexpected ' + url }, 404);
  };
}

async function navTo(window, hash) {
  window.location.hash = hash;
  window.dispatchEvent(new window.HashChangeEvent('hashchange'));
  await tick();
  await tick();
}

function assertCompactRefresh(btn, describedBy = null) {
  assert.ok(btn, 'refresh button should exist');
  assert.equal(btn.textContent.trim(), '刷新');
  assert.equal(btn.querySelectorAll('svg').length, 1);
  assert.equal(btn.querySelector('.page-refresh-icon svg').getAttribute('aria-hidden'), 'true');
  assert.equal(btn.getAttribute('aria-label'), null);
  if (describedBy !== null) assert.equal(btn.getAttribute('aria-describedby'), describedBy);
}

test('模型表单顶部固定保存动作立即可见，编辑不自动保存，双击防重且失败可重试', async t => {
  const saveCalls = [];
  const firstSave = deferred();
  let saveAttempt = 0;
  const { document, window } = mountAdmin(t, {
    url: 'http://127.0.0.1:8080/admin#model',
    fetchImpl: createFullAdminFetch({
      '/api/model/save': async (_url, options) => {
        saveAttempt += 1;
        saveCalls.push(JSON.parse(options.body));
        if (saveAttempt === 1) return firstSave.promise;
        if (saveAttempt === 2) return json({ message: '保存服务暂不可用' }, 503);
        const body = JSON.parse(options.body);
        return json({
          ...body, revision: body.revision + 1,
          pool: (body.pool ?? SAMPLE_POOL).map(item => ({ ...item, hasKey: true })),
          reviewPool: Object.hasOwn(body, 'reviewPool') ? body.reviewPool : null,
        });
      },
    }),
  });
  await tick();
  await tick();

  // Sub-navigation sits in #page-subnav and refresh docks beside Save in sticky header
  assert.ok(document.querySelector('#page-subnav .model-pages'));
  assert.ok(document.querySelector('form.model > header.model-form-head .model-form-actions #refresh'));
  assertCompactRefresh(document.querySelector('#refresh'), 'form-head-title');
  assert.equal(document.querySelector('#refresh').type, 'button');
  assert.equal(document.querySelector('#refresh').classList.contains('primary'), false);

  // Sticky form header precedes all sections and holds refresh before primary submit
  const form = document.querySelector('form.model');
  const head = form.querySelector(':scope > header.model-form-head');
  const feedback = form.querySelector(':scope > .model-feedback[role=status]');
  const firstSection = form.querySelector(':scope > .model-section');
  assert.ok(head && feedback && firstSection);
  assert.equal(Boolean(head.compareDocumentPosition(firstSection) & window.Node.DOCUMENT_POSITION_FOLLOWING), true);
  assert.equal(Boolean(feedback.compareDocumentPosition(firstSection) & window.Node.DOCUMENT_POSITION_FOLLOWING), true);

  const actionBtns = [...head.querySelectorAll('.model-form-actions > button')];
  assert.equal(actionBtns[0].id, 'refresh');
  assert.equal(actionBtns[1].type, 'submit');
  const saveBtn = actionBtns[1];
  const refreshBtn = actionBtns[0];
  const dirtyBadge = head.querySelector('.model-dirty-badge');
  assert.equal(saveBtn.textContent, '保存设置');
  assert.equal(dirtyBadge.hidden, true);

  // Editing marks dirty without firing any save request
  const prompt = form.querySelector('textarea[aria-describedby]');
  prompt.value = '更新后的系统提示词';
  prompt.dispatchEvent(new window.Event('input', { bubbles: true }));
  await tick();
  assert.equal(dirtyBadge.hidden, false);
  assert.equal(saveCalls.length, 0);

  // Double-click while in-flight submits only once, locks refresh against race, and shows busy outcome
  saveBtn.click();
  saveBtn.click();
  assert.equal(saveCalls.length, 1);
  assert.equal(saveBtn.disabled, true);
  assert.equal(refreshBtn.disabled, true);
  refreshBtn.click();
  assert.equal(saveBtn.textContent, '正在保存…');
  assert.equal(feedback.dataset.tone, 'busy');

  firstSave.resolve(json({
    revision: 2, mode: 'model', text: '收到', systemPrompt: '更新后的系统提示词',
    pool: SAMPLE_POOL, reviewPool: null,
  }));
  await tick();
  assert.equal(saveBtn.disabled, false);
  assert.equal(refreshBtn.disabled, false);
  assert.equal(saveBtn.textContent, '保存设置');
  assert.equal(dirtyBadge.hidden, true);
  assert.equal(feedback.dataset.tone, 'success');

  // Failed save preserves edits and allows manual retry
  prompt.value = '第二次修改';
  prompt.dispatchEvent(new window.Event('input', { bubbles: true }));
  saveBtn.click();
  await tick();
  assert.equal(feedback.dataset.tone, 'error');
  assert.match(feedback.textContent, /保存服务暂不可用/);
  assert.equal(dirtyBadge.hidden, false);
  assert.equal(prompt.value, '第二次修改');

  saveBtn.click();
  await tick();
  assert.equal(feedback.dataset.tone, 'success');
  assert.equal(dirtyBadge.hidden, true);

  // Review docks refresh beside Save; embedding docks beside tabs; rerank and debug hide refresh
  await navTo(window, '#model?view=review');
  assert.ok(document.querySelector('form.model > header.model-form-head .model-form-actions #refresh'));
  assertCompactRefresh(document.querySelector('#refresh'), 'form-head-title');
  assert.ok(document.querySelector('form.model > header.model-form-head button[type=submit]'));

  await navTo(window, '#model?view=embedding');
  assert.ok(document.querySelector('#page-subnav #refresh'));
  assert.equal(document.querySelector('#refresh').hidden, false);
  assertCompactRefresh(document.querySelector('#refresh'), 'model-embedding-title');
  assert.equal(document.querySelector('#view :is(input,button,select,form)'), null);

  await navTo(window, '#model?view=rerank');
  assert.equal(document.querySelector('#refresh').hidden, true);

  await navTo(window, '#model?view=debug');
  assert.equal(document.querySelector('#refresh').hidden, true);
});

test('相邻刷新不会静默丢弃未保存模型修改、不与保存竞态，且切换路由后重置守卫', async t => {
  let modelGets = 0;
  const saveGate = deferred();
  const { document, window } = mountAdmin(t, {
    url: 'http://127.0.0.1:8080/admin#model',
    fetchImpl: createFullAdminFetch({
      '/api/model': async (_url, options) => {
        if (!options?.method) {
          modelGets += 1;
          return json({
            revision: modelGets, mode: 'model', text: '收到',
            systemPrompt: `服务端版本 ${modelGets}`, pool: SAMPLE_POOL, reviewPool: null,
          });
        }
        return json({}, 404);
      },
      '/api/model/save': () => saveGate.promise,
    }),
  });
  await tick();
  await tick();
  assert.equal(modelGets, 1);

  // Clean form refresh reloads immediately without confirmation
  document.querySelector('#refresh').click();
  await tick();
  await tick();
  assert.equal(modelGets, 2);
  assert.equal(document.querySelector('textarea[aria-describedby]').value, '服务端版本 2');

  // Dirty edit + adjacent refresh opens confirmation dialog without firing GET /api/model
  const prompt = document.querySelector('textarea[aria-describedby]');
  prompt.value = '未保存草稿';
  prompt.dispatchEvent(new window.Event('input', { bubbles: true }));
  document.querySelector('#refresh').click();
  await tick();
  const dlg = document.querySelector('dialog.model-discard-dialog');
  assert.ok(dlg);
  assert.equal(dlg.hasAttribute('open'), true);
  assert.equal(modelGets, 2);

  // Canceling keeps unsaved edits intact and never triggers reload
  dlg.querySelector('button.secondary').click();
  await tick();
  assert.equal(dlg.hasAttribute('open'), false);
  assert.equal(modelGets, 2);
  assert.equal(document.querySelector('textarea[aria-describedby]').value, '未保存草稿');
  assert.equal(document.querySelector('.model-dirty-badge').hidden, false);

  // Confirming discard reloads fresh server config
  document.querySelector('#refresh').click();
  await tick();
  document.querySelector('dialog.model-discard-dialog button.danger').click();
  await tick();
  await tick();
  assert.equal(modelGets, 3);
  assert.equal(document.querySelector('textarea[aria-describedby]').value, '服务端版本 3');
  assert.equal(document.querySelector('.model-dirty-badge').hidden, true);

  // Pending save disables refresh and ignores clicks; switching routes clears busy state and guard
  const nextPrompt = document.querySelector('textarea[aria-describedby]');
  nextPrompt.value = '保存中草稿';
  nextPrompt.dispatchEvent(new window.Event('input', { bubbles: true }));
  document.querySelector('form.model button[type=submit]').click();
  assert.equal(document.querySelector('#refresh').disabled, true);
  document.querySelector('#refresh').click();
  await tick();
  assert.equal(modelGets, 3);
  assert.equal(document.querySelector('dialog.model-discard-dialog').hasAttribute('open'), false);

  // Switch to #users while save is still in flight -> refresh must be enabled and docked in users head
  await navTo(window, '#users');
  assert.equal(document.querySelector('#refresh').disabled, false);
  assert.ok(document.querySelector('.users-head #refresh'));
  assertCompactRefresh(document.querySelector('#refresh'), 'users-list-title');

  // Stale save resolving after route switch must not alter #users refresh state
  saveGate.resolve(json({
    revision: 4, mode: 'model', text: '收到', systemPrompt: '保存中草稿', pool: SAMPLE_POOL, reviewPool: null,
  }));
  await tick();
  assert.ok(document.querySelector('.users-head #refresh'));
  assert.equal(document.querySelector('#refresh').disabled, false);
});

test('发信设置将刷新与保存固定于顶部操作组，保护未保存修改、阻断保存竞态并在重绘与切路由后清理守卫', async t => {
  let smtpState = { enabled: false };
  let smtpGets = 0;
  let saveCalls = 0;
  const saveGate = deferred();
  let holdSave = false;
  const { document, window } = mountAdmin(t, {
    url: 'http://127.0.0.1:8080/admin#smtp',
    fetchImpl: createFullAdminFetch({
      '/api/smtp': async () => {
        smtpGets += 1;
        return json({ ...smtpState });
      },
      '/api/smtp/save': async (_url, options) => {
        saveCalls += 1;
        const body = JSON.parse(options.body);
        if (holdSave) return saveGate.promise;
        smtpState = body.enabled
          ? { enabled: true, host: body.host, port: body.port, secure: body.secure, user: body.user, from: body.from }
          : { enabled: false };
        return json({ ...smtpState });
      },
    }),
  });
  await tick();
  await tick();

  // Empty state: refresh sits in sticky header without submit button, reloads immediately
  assert.equal(smtpGets, 1);
  assert.ok(document.querySelector('.smtp-panel > header.model-form-head.smtp-head .smtp-head-meta #refresh'));
  assert.equal(document.querySelector('.smtp-head button[type=submit]'), null);
  document.querySelector('#refresh').click();
  await tick();
  await tick();
  assert.equal(smtpGets, 2);

  // First enable: sticky header pairs refresh before primary submit; cancel clears draft and stale guard
  document.querySelector('.smtp-body button.primary').click();
  const firstBtns = [...document.querySelectorAll('.smtp-form > header.model-form-head .smtp-head-meta > button')];
  assert.equal(firstBtns[0].id, 'refresh');
  assert.equal(firstBtns[0].type, 'button');
  assert.equal(firstBtns[1].type, 'submit');
  assert.equal(firstBtns[1].textContent, '保存并启用');
  assert.equal(document.querySelector('.smtp-actions button').textContent, '取消');

  document.querySelector('#smtp-host').value = 'smtp.draft.test';
  document.querySelector('#smtp-password').value = 'draft-secret';
  document.querySelector('#smtp-host').dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(document.querySelector('.model-dirty-badge').hidden, false);

  // Dirty refresh opens confirmation; cancel preserves draft without fetching
  document.querySelector('#refresh').click();
  await tick();
  assert.equal(document.querySelector('dialog.model-discard-dialog').hasAttribute('open'), true);
  assert.equal(smtpGets, 2);
  document.querySelector('dialog.model-discard-dialog button.secondary').click();
  await tick();
  assert.equal(document.querySelector('#smtp-host').value, 'smtp.draft.test');
  assert.equal(document.querySelector('#smtp-password').value, 'draft-secret');

  // Cancel exits first-enable, clears password, and leaves no stale dirty guard on refresh
  document.querySelector('.smtp-actions button').click();
  await tick();
  assert.equal(document.querySelector('.smtp-form'), null);
  document.querySelector('#refresh').click();
  await tick();
  await tick();
  assert.equal(smtpGets, 3);

  // Enable SMTP -> sticky header switches to 保存修改 and footer holds destructive 停用发信
  document.querySelector('.smtp-body button.primary').click();
  document.querySelector('#smtp-host').value = 'smtp.enabled.test';
  document.querySelector('#smtp-port').value = '465';
  document.querySelector('#smtp-user').value = 'mailer@echo.test';
  document.querySelector('#smtp-from').value = 'noreply@echo.test';
  document.querySelector('#smtp-password').value = 'app-token-01';
  document.querySelector('.smtp-head-meta button[type=submit]').click();
  await tick();
  await tick();
  assert.equal(saveCalls, 1);
  assert.equal(document.querySelector('.smtp-status-tag').textContent, '已启用');
  assert.equal(document.querySelector('.smtp-head-meta button[type=submit]').textContent, '保存修改');
  assert.equal(document.querySelector('.smtp-actions button.destructive').textContent, '停用发信');
  assert.equal(document.querySelector('#smtp-password').value, '');
  assert.equal(document.querySelector('.model-dirty-badge').hidden, true);

  // Pending save prevents duplicate submit and blocks refresh; route switch resets refresh cleanly
  holdSave = true;
  document.querySelector('#smtp-host').value = 'smtp.pending.test';
  document.querySelector('#smtp-password').value = 'app-token-02';
  document.querySelector('#smtp-host').dispatchEvent(new window.Event('input', { bubbles: true }));
  const saveBtn = document.querySelector('.smtp-head-meta button[type=submit]');
  saveBtn.click();
  saveBtn.click();
  assert.equal(saveCalls, 2);
  assert.equal(document.querySelector('#refresh').disabled, true);
  document.querySelector('#refresh').click();
  assert.equal(smtpGets, 3);

  await navTo(window, '#users');
  assert.equal(document.querySelector('#refresh').disabled, false);
  assert.ok(document.querySelector('.users-head #refresh'));
  saveGate.resolve(json({
    enabled: true, host: 'smtp.pending.test', port: 465, secure: true,
    user: 'mailer@echo.test', from: 'noreply@echo.test',
  }));
  await tick();
  assert.ok(document.querySelector('.users-head #refresh'));
  assert.equal(document.querySelector('#refresh').disabled, false);
});

test('加载中切换路由会清空旧操作且迟到响应无法写回旧按钮或劫持刷新目标', async t => {
  const slowKnowledge = deferred();
  const { document, window } = mountAdmin(t, {
    url: 'http://127.0.0.1:8080/admin#knowledge',
    fetchImpl: createFullAdminFetch({
      '/api/knowledge/library': () => slowKnowledge.promise,
    }),
  });
  await tick();

  // Switch to #smtp before #knowledge resolves
  await navTo(window, '#smtp');
  assert.equal(document.querySelector('#title').textContent, '发信设置');
  assert.equal(document.querySelector('#context-actions').children.length, 0);
  assert.ok(document.querySelector('.smtp-head-meta #refresh'));
  assertCompactRefresh(document.querySelector('#refresh'), 'form-head-title');

  // Stale #knowledge response resolves later -> must not inject buttons or steal #refresh
  slowKnowledge.resolve(json({ breadcrumbs: [], folders: [], documents: [], can_write: true }));
  await tick();
  assert.equal(document.querySelector('#context-actions').children.length, 0);
  assert.ok(document.querySelector('.smtp-head-meta #refresh'));
  assertCompactRefresh(document.querySelector('#refresh'), 'form-head-title');
});

test('各路由刷新控件均有明确作用目标并随上下文停靠，错误态与首次创建不留孤立刷新且保留重试', async t => {
  let kbWritable = true;
  let traceFail = false;
  let mcpMode = 'list';
  let smtpFail = false;
  const { document, window } = mountAdmin(t, {
    url: 'http://127.0.0.1:8080/admin#knowledge',
    fetchImpl: createFullAdminFetch({
      '/api/knowledge/library': async () => json({
        breadcrumbs: [], folders: [], documents: [], can_write: kbWritable,
      }),
      '/api/mcp': async () => {
        if (mcpMode === 'error') return json({ message: 'MCP 注册表故障' }, 503);
        const list = mcpMode === 'empty' ? [] : [makeServer({ id: 'srv-1', name: '内部检索' })];
        return json({
          servers: list, defaults: DEFAULTS, limitBounds: LIMIT_BOUNDS,
          oauthHourOptions: OAUTH_HOUR_OPTIONS, defaultOAuthHours: DEFAULT_OAUTH_HOURS,
        });
      },
      '/api/smtp': async () => (smtpFail ? json({ message: '发信配置读取失败' }, 503) : json({ enabled: false })),
      '/api/traces?': async () => (traceFail ? json({ message: '追踪查询失败' }, 503) : json({ rows: [], next: null })),
    }),
  });
  await tick();
  await tick();

  // Knowledge writable: refresh paired with context actions in #page-bar-tools
  assert.ok(document.querySelector('#page-bar-tools #refresh'));
  assert.equal(document.querySelector('#refresh').hidden, false);
  assertCompactRefresh(document.querySelector('#refresh'), 'title');
  assert.equal(document.querySelectorAll('#context-actions button').length, 3);

  // Knowledge read-only: refresh docks cleanly in browser header
  kbWritable = false;
  document.querySelector('#refresh').click();
  await tick();
  await tick();
  assert.ok(document.querySelector('.kb-browser-head #refresh'));
  assert.equal(document.querySelector('#refresh').hidden, false);
  assert.equal(document.querySelectorAll('#context-actions button').length, 0);

  // Users tabs dock compact refresh inside accounts head, events head, and passes head actions
  await navTo(window, '#users');
  assert.ok(document.querySelector('.users-head #refresh'));
  assert.equal(document.querySelector('#refresh').hidden, false);
  assertCompactRefresh(document.querySelector('#refresh'), 'users-list-title');
  window.scrollTo = () => {};
  const accountTools = document.querySelector('.accounts-head-actions');
  assert.equal(accountTools.querySelector('#refresh').nextElementSibling.dataset.action, 'create-account');
  assert.match(document.querySelector('.accounts-table').textContent, /当前账号/);
  assertCompactRefresh(document.querySelector('[data-action="refresh-events"]'), 'history-drawer-title');
  document.querySelector('#refresh').click();
  await tick();
  assert.equal(document.querySelector('.accounts-head-actions'), accountTools);
  assert.equal(document.querySelectorAll('#refresh').length, 1);
  assert.ok(document.querySelector('#context-actions .users-mode-tabs'));
  await navTo(window, '#users?tab=passes');
  assert.ok(document.querySelector('.users-head-actions #refresh'));
  assertCompactRefresh(document.querySelector('#refresh'), 'passes-list-title');

  // MCP list & detail sections use compact SVG + 刷新 buttons; empty/solo/error preserve docking
  await navTo(window, '#mcp');
  assert.ok(document.querySelector('.mcp-list-actions #refresh'));
  assert.equal(document.querySelector('#refresh').hidden, false);
  assertCompactRefresh(document.querySelector('#refresh'), 'mcp-list-title');
  assertCompactRefresh(document.querySelector('[data-action="refresh-tools"]'), 'mcp-tools-title');
  assertCompactRefresh(document.querySelector('[data-action="refresh-metrics"]'), 'mcp-metrics-title');

  mcpMode = 'empty';
  document.querySelector('#refresh').click();
  await tick();
  await tick();
  assert.ok(document.querySelector('.mcp-empty .actions #refresh'));
  assert.equal(document.querySelector('#refresh').hidden, false);
  document.querySelector('.mcp-empty button.primary').click();
  await tick();
  assert.ok(document.querySelector('.mcp-solo form.mcp-form'));
  assert.equal(document.querySelector('#refresh').hidden, true);
  [...document.querySelectorAll('.mcp-form-actions button')].find(b => b.textContent === '取消').click();
  await tick();
  assert.ok(document.querySelector('.mcp-empty .actions #refresh'));
  assert.equal(document.querySelector('#refresh').hidden, false);

  // MCP load error hides isolated refresh while preserving error panel retry
  mcpMode = 'error';
  document.querySelector('#refresh').click();
  await tick();
  await tick();
  assert.equal(document.querySelector('#refresh').hidden, true);
  assert.match(document.querySelector('#view [role=alert]').textContent, /MCP 注册表故障/);
  mcpMode = 'list';
  document.querySelector('#view button.primary').click();
  await tick();
  await tick();
  assert.ok(document.querySelector('.mcp-list-actions #refresh'));
  assert.equal(document.querySelector('#refresh').hidden, false);

  // SMTP load error hides isolated refresh while preserving retry
  smtpFail = true;
  await navTo(window, '#smtp');
  assert.equal(document.querySelector('#refresh').hidden, true);
  assert.match(document.querySelector('#view [role=alert]').textContent, /发信配置读取失败/);
  smtpFail = false;
  document.querySelector('#view button.primary').click();
  await tick();
  await tick();
  assert.ok(document.querySelector('.smtp-head-meta #refresh'));
  assert.equal(document.querySelector('#refresh').hidden, false);

  // Traces empty list docks refresh; error hides isolated refresh while preserving #notice retry
  await navTo(window, '#traces');
  assert.ok(document.querySelector('.trace-status-bar #refresh'));
  assert.equal(document.querySelector('#refresh').hidden, false);
  assertCompactRefresh(document.querySelector('#refresh'), 'title');

  traceFail = true;
  document.querySelector('#refresh').click();
  await tick();
  await tick();
  assert.equal(document.querySelector('#refresh').hidden, true);
  assert.match(document.querySelector('#notice').textContent, /追踪查询失败/);
  const retryBtn = document.querySelector('#notice button');
  assert.ok(retryBtn);
  traceFail = false;
  retryBtn.click();
  await tick();
  await tick();
  assert.ok(document.querySelector('.trace-status-bar #refresh'));
  assert.equal(document.querySelector('#refresh').hidden, false);

  // Trace detail docks refresh in detail bar
  await navTo(window, '#traces?trace=tr-1');
  assert.ok(document.querySelector('.trace-detail-bar #refresh'));
  assert.equal(document.querySelector('#refresh').hidden, false);
  assertCompactRefresh(document.querySelector('#refresh'), 'title');
});

test('演示管理员仅展示授权刷新与导航，受限路由隐藏刷新与页面操作且不暴露未授权控件', async t => {
  const expiresAt = new Date(Date.now() + 3600_000).toISOString();
  const { document, window } = mountAdmin(t, {
    url: 'http://127.0.0.1:8080/admin#demo',
    fetchImpl: async url => {
      if (url === '/api/auth/config') return json({ chatUrl: 'http://127.0.0.1:9090/' });
      if (url === '/api/me') {
        return json({
          id: 'temp-da', email: null, role: 'user',
          temporaryAccess: { id: 'p-da', name: '演示官', role: 'demo_admin', expiresAt },
        });
      }
      if (url === '/api/me/profile') return json({ displayName: '演示官', avatarUrl: null });
      if (url === '/api/demo/config') return json({ modelMode: 'knowledge', knowledge: true, workflows: ['chat'] });
      return json({}, 404);
    },
  });
  await tick();
  await tick();

  const limits = document.querySelector('.demo-limits-panel').textContent;
  assert.match(limits, /外部 MCP 工具、差旅工单/);
  assert.doesNotMatch(limits, /内置联网搜索/);
  assert.ok(document.querySelector('.demo-panel-head #refresh'));
  assertCompactRefresh(document.querySelector('#refresh'), 'demo-summary-title');

  await navTo(window, '#model');
  assert.equal(document.querySelector('#title').textContent, '模型设置');
  assert.equal(document.querySelector('#refresh').hidden, true);
  assert.equal(document.querySelector('#page-subnav').children.length, 0);
  assert.equal(document.querySelector('#context-actions').children.length, 0);
  assert.match(document.querySelector('#view').textContent, /演示管理员无权访问/);
});

test('样式规则无嵌套 :has、窄屏单行操作栏且固定表单头使用动态高度偏移与焦点避让', () => {
  const appCss = readFileSync(new URL('../src/app.css', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../src/workspace-layout.css', import.meta.url), 'utf8');
  assert.match(appCss, /\.console\s*\{[^}]*max-width:\s*none;/s);
  assert.doesNotMatch(css, /:has\([^)]*:has\(/, 'must not contain invalid nested :has() selectors');
  assert.match(css, /\.model-form-head\s*\{[^}]*position:\s*sticky;/s);
  assert.match(css, /var\(--model-head-h/);
  assert.match(css, /var\(--model-sticky-clearance/);
  assert.match(css, /scroll-padding-block-start:/);
  assert.match(css, /scroll-margin-top:/);
  assert.match(css, /@media\s*\(min-width:\s*48\.0625rem\)\s*\{[\s\S]*?\.page-heading h1\s*\{/);
  assert.match(css, /@media\s*\(max-width:\s*48rem\)\s*\{[\s\S]*?#context-actions:not\(:empty\)\s*\{[^}]*flex-wrap:\s*nowrap;/s);
  assert.match(css, /@media\s*\(max-width:\s*24rem\)/);
});
