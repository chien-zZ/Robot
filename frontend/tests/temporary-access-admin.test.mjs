import assert from 'node:assert/strict';
import test from 'node:test';
import { buildPassShareText, cleanPublicLoginUrl } from '../src/admin-passes-detail.js';
import {
  PASS_CODE, adminHtml, chatHtml, createAdminPassApiMock, deferred,
  getAdminBundle, getChatBundle, json, makeDetail, makePass, mountEntry, stubDialogs, tick,
} from './temporary-access-helpers.mjs';

async function assertRevealAndIssue(admin, state, copied) {
  admin.document.querySelector('[data-action="reveal-reveal"]').click();
  await tick();
  assert.equal(admin.document.querySelector('.pass-secret-code').textContent, PASS_CODE);
  const previewText = admin.document.querySelector('.pass-share-preview').textContent;
  assert.match(previewText, /登录地址：http:\/\/127\.0\.0\.1:9090\//);
  assert.doesNotMatch(previewText, /\?|#|from=admin|leak=1/);
  assert.match(previewText, /角色：普通访客/);
  assert.match(previewText, /有效期：共 24 小时，有效至 /);
  assert.match(previewText, new RegExp(PASS_CODE));
  assert.match(previewText, /手动输入/);
  assert.doesNotMatch(previewText, /林面试|二面演示|admin@example\.test/);

  admin.document.querySelector('[data-action="reveal-copy_code"]').click();
  await tick();
  assert.equal(copied[0], PASS_CODE);

  admin.document.querySelector('[data-action="reveal-copy_text"]').click();
  await tick();
  assert.equal(copied[1], previewText);
  const revealPurposes = state.calls.filter(([, u]) => u.endsWith('/reveal')).map(([, , b]) => b.purpose);
  assert.deepEqual(revealPurposes, ['reveal', 'copy_code', 'copy_text']);

  admin.document.querySelector('[data-action="issue-pass"]').click();
  const issueDlg = admin.document.querySelector('dialog.pass-issue-dialog');
  assert.equal(issueDlg.hasAttribute('open'), true);
  const presets = [...issueDlg.querySelectorAll('.pass-preset-btn')].map(b => Number(b.dataset.hours));
  assert.deepEqual(presets, [1, 6, 12, 24, 72, 168]);
  issueDlg.querySelector('#pass-issue-name').value = '自定义时长访客';
  issueDlg.querySelector('#pass-issue-hours').value = '36';
  issueDlg.querySelector('input[name="role"][value="demo_admin"]').checked = true;
  issueDlg.querySelector('form').dispatchEvent(new admin.window.Event('submit', { cancelable: true }));
  await tick();
  const issueCall = state.calls.find(([m, u]) => m === 'POST' && u === '/api/admin/passes');
  assert.deepEqual(issueCall[2], {
    name: '自定义时长访客', note: '', role: 'demo_admin', hours: 36, activation: 'first_login',
  });
  assert.equal(admin.document.querySelector('#pass-detail-title').textContent, '自定义时长访客');
}

async function assertPassLifecycleTransitions(admin, state, activePass, expiredPass) {
  admin.document.querySelector(`.pass-select[data-pass-id="${activePass.id}"]`).click();
  await tick();
  admin.document.querySelector('[data-action="extend-pass"]').click();
  const durDlg = admin.document.querySelector('dialog.pass-duration-dialog');
  durDlg.querySelector('.pass-preset-btn[data-hours="12"]').click();
  durDlg.querySelector('form').dispatchEvent(new admin.window.Event('submit', { cancelable: true }));
  await tick();
  assert.match(admin.document.querySelector('.user-feedback').textContent, /已变化/);

  admin.document.querySelector('[data-action="extend-pass"]').click();
  durDlg.querySelector('.pass-preset-btn[data-hours="12"]').click();
  durDlg.querySelector('form').dispatchEvent(new admin.window.Event('submit', { cancelable: true }));
  await tick();
  const lastExtend = state.calls.filter(([, u]) => u.endsWith('/extend')).at(-1);
  assert.deepEqual(lastExtend[2], { revision: 2, hours: 12 });

  admin.document.querySelector(`.pass-select[data-pass-id="${expiredPass.id}"]`).click();
  await tick();
  assert.equal(admin.document.querySelector('[data-action="reveal-reveal"]'), null);
  admin.document.querySelector('[data-action="reactivate-pass"]').click();
  durDlg.querySelector('#pass-duration-hours').value = '48';
  durDlg.querySelector('form').dispatchEvent(new admin.window.Event('submit', { cancelable: true }));
  await tick();
  const reactivateCall = state.calls.find(([, u]) => u.endsWith('/reactivate'));
  assert.deepEqual(reactivateCall[2], { revision: 1, hours: 48 });

  admin.document.querySelector('[data-action="revoke-pass"]').click();
  const actionDlg = admin.document.querySelector('dialog.pass-action-dialog');
  actionDlg.querySelector('button.danger').click();
  await tick();
  assert.equal(admin.document.querySelector('[data-action="reveal-reveal"]'), null);

  admin.document.querySelector('[data-action="reissue-pass"]').click();
  actionDlg.querySelector('button.primary').click();
  await tick();
  assert.match(admin.document.querySelector('.user-feedback').textContent, /RP-••••-…-NEW1/);

  admin.document.querySelector('[data-action="delete-pass"]').click();
  actionDlg.querySelector('button.danger').click();
  await tick();
  assert.equal(state.passes.some(p => p.id === expiredPass.id), false);
}

test('正式管理员在用户管理中签发、筛选、查看统计审计、审计复制、延期/重启用/撤销/换发/删除通行证', async t => {
  const activePass = makePass();
  const expiredPass = makePass({
    id: '22222222-2222-4222-8222-222222222222',
    name: '已过期访客',
    role: 'demo_admin',
    status: 'expired',
    maskedCode: 'RP-••••-…-9999',
    expiresAt: '2026-12-19T09:00:00Z',
  });
  const { state, fetchImpl } = createAdminPassApiMock([activePass, expiredPass]);
  const copied = [];
  const admin = mountEntry(t, {
    html: adminHtml, bundle: getAdminBundle(), url: 'http://127.0.0.1:8080/admin#users?tab=passes', fetchImpl,
  });
  Object.defineProperty(admin.window.navigator, 'clipboard', {
    value: { writeText: async text => { copied.push(text); } },
    configurable: true,
  });
  await tick();
  stubDialogs(admin.document);

  assert.equal(admin.document.querySelector('[data-users-tab="passes"]').getAttribute('aria-selected'), 'true');
  assert.equal(admin.document.querySelectorAll('.passes-table tbody tr').length, 2);
  const detailText = admin.document.querySelector('.pass-detail').textContent;
  assert.match(detailText, /林面试/);
  assert.match(detailText, /1,650/);
  assert.match(detailText, /¥0\.012/);
  assert.match(detailText, /Chrome\/130/);
  assert.match(detailText, /127\.0\.0\.1/);

  await assertRevealAndIssue(admin, state, copied);
  await assertPassLifecycleTransitions(admin, state, activePass, expiredPass);
});

test('分享文案包含脱敏公网登录地址、角色、首次登录期限或固定到期时间，并严格排除内部名称与备注', () => {
  assert.equal(cleanPublicLoginUrl('https://echo.example.com/admin?token=secret#top'), 'https://echo.example.com/');
  assert.equal(cleanPublicLoginUrl('https://chat.example.com/?code=123#section'), 'https://chat.example.com/');
  assert.equal(cleanPublicLoginUrl('javascript:alert(1)'), '');

  const pendingPass = makePass({
    name: '绝密候选人姓名',
    note: '内部评估：薪资范围与面试官意见',
    role: 'user',
    status: 'pending',
    hours: 12,
    activatedAt: null,
    expiresAt: null,
    activationDeadline: '2026-12-28T02:00:00Z',
    issuerEmail: 'issuer@internal.test',
  });
  const pendingShare = buildPassShareText(pendingPass, PASS_CODE, {
    adminUrl: 'https://admin.example.com/admin?a=1#h',
    chatUrl: 'https://chat.example.com/?b=2#x',
  });
  assert.match(pendingShare, /登录地址：https:\/\/chat\.example\.com\//);
  assert.match(pendingShare, /角色：普通访客/);
  assert.match(pendingShare, /有效期：首次登录后 12 小时内有效（请于 .* 前首次登录）/);
  assert.match(pendingShare, new RegExp(`通行证：${PASS_CODE}`));
  assert.match(pendingShare, /手动输入/);
  assert.doesNotMatch(pendingShare, /\?|#|绝密候选人姓名|内部评估|issuer@internal\.test|11111111-1111/);

  const demoPass = makePass({
    name: '高管复试候选人',
    note: '内部备注不可外发',
    role: 'demo_admin',
    status: 'active',
    hours: 48,
    expiresAt: '2026-12-23T10:30:00Z',
  });
  const demoShare = buildPassShareText(demoPass, PASS_CODE, {
    adminUrl: 'https://admin.example.com/admin?secret=no#frag',
    chatUrl: 'https://chat.example.com/?secret=no#frag',
  });
  assert.match(demoShare, /登录地址：https:\/\/admin\.example\.com\/（网页对话：https:\/\/chat\.example\.com\/）/);
  assert.match(demoShare, /角色：演示管理员/);
  assert.match(demoShare, /有效期：共 48 小时，有效至 /);
  assert.match(demoShare, new RegExp(`通行证：${PASS_CODE}`));
  assert.doesNotMatch(demoShare, /\?|#|高管复试候选人|内部备注不可外发|admin@example\.test/);
});

async function assertPassListStates(t) {
  let attempt = 0;
  const pending = deferred();
  const seenListUrls = [];
  const p1 = makePass({ id: '44444444-4444-4444-8444-444444444444', name: '一号候选' });
  const p2 = makePass({ id: '55555555-5555-4555-8555-555555555555', name: '二号候选', status: 'pending', expiresAt: null });

  const admin = mountEntry(t, {
    html: adminHtml, bundle: getAdminBundle(), url: 'http://127.0.0.1:8080/admin#users?tab=passes',
    fetchImpl: async url => {
      if (url === '/api/me') return json({ id: 'a1', email: 'admin@example.test', role: 'admin' });
      if (url === '/api/auth/config') return json({});
      if (url === '/api/me/profile') return json({ displayName: '正式管理员', avatarUrl: null });
      if (url.startsWith('/api/admin/passes?')) {
        seenListUrls.push(url);
        if (url.includes('offset=1')) return json({ passes: [p2], nextOffset: null });
        if (url.includes('q=nope')) return json({ passes: [], nextOffset: null });
        attempt += 1;
        if (attempt === 1) return pending.promise;
        if (attempt === 2) return json({ message: '通行证服务暂不可用' }, 503);
        if (attempt === 3) return json({ passes: [], nextOffset: null });
        return json({ passes: [p1], nextOffset: 1 });
      }
      if (url.startsWith('/api/admin/passes/')) return json(makeDetail(url.includes(p2.id) ? p2 : p1));
      return json({}, 404);
    },
  });
  await tick();
  assert.match(admin.document.querySelector('.passes-list-body').textContent, /正在加载临时通行证/);

  pending.resolve(json({ passes: [], nextOffset: null }));
  await tick();
  assert.match(admin.document.querySelector('.passes-list-body').textContent, /暂无临时通行证/);

  admin.document.querySelector('#refresh').click();
  await tick();
  assert.match(admin.document.querySelector('.passes-list-body [role=alert]').textContent, /通行证服务暂不可用/);
  admin.document.querySelector('.passes-list-body button.primary').click();
  await tick();
  assert.match(admin.document.querySelector('.passes-list-body').textContent, /暂无临时通行证/);
  admin.document.querySelector('#refresh').click();
  await tick();
  assert.equal(admin.document.querySelectorAll('.passes-table tbody tr').length, 1);
  admin.document.querySelector('[data-action="load-more-passes"]').click();
  await tick();
  assert.equal(admin.document.querySelectorAll('.passes-table tbody tr').length, 2);

  const searchInput = admin.document.querySelector('.passes-filters input[type="search"]');
  searchInput.value = 'nope';
  admin.document.querySelector('.passes-filters').dispatchEvent(new admin.window.Event('submit', { cancelable: true }));
  await tick();
  assert.match(admin.document.querySelector('.passes-list-body').textContent, /没有符合条件的通行证/);
  assert.ok(seenListUrls.some(u => u.includes('q=nope')));
}

async function assertChatTwoPassIsolation(t) {
  const shortExp = new Date(Date.now() + 15 * 60 * 1000).toISOString();
  const extendedExp = new Date(Date.now() + 4 * 3600 * 1000).toISOString();
  let activePassKey = 'A';
  let passAExpires = shortExp;
  const chat = mountEntry(t, {
    html: chatHtml, bundle: getChatBundle(), url: 'http://127.0.0.1:9090/',
    fetchImpl: async (url, init) => {
      if (url === '/api/me') {
        if (!activePassKey) return json({ message: '请登录账号' }, 401);
        return json({
          id: activePassKey === 'A' ? 'ta' : 'tb', email: null, role: 'user', mustChangePassword: false,
          temporaryAccess: {
            id: activePassKey === 'A' ? 'pa' : 'pb',
            name: activePassKey === 'A' ? '访客甲' : '访客乙',
            role: 'user',
            expiresAt: activePassKey === 'A' ? passAExpires : extendedExp,
          },
        });
      }
      if (url === '/api/auth/config') return json({});
      if (url === '/api/me/profile') return json({ displayName: activePassKey === 'A' ? '访客甲' : '访客乙', avatarUrl: null });
      if (url === '/api/logout') { activePassKey = null; return json({ ok: true }); }
      if (url === '/api/login' && init?.method === 'POST') {
        activePassKey = 'B';
        return json({
          id: 'tb', email: null, role: 'user', mustChangePassword: false,
          temporaryAccess: { id: 'pb', name: '访客乙', role: 'user', expiresAt: extendedExp },
        });
      }
      if (url.startsWith('/api/chat/threads')) {
        return json({
          threads: activePassKey === 'A'
            ? [{ id: 'th-a', title: '甲的私有对话', updatedAt: '2026-12-20T08:00:00Z', pinned: false, status: null, requestId: null }]
            : [{ id: 'th-b', title: '乙的私有对话', updatedAt: '2026-12-20T09:00:00Z', pinned: false, status: null, requestId: null }],
        });
      }
      if (url.startsWith('/api/chat/history')) return json({ history: [], requests: [] });
      return json({}, 404);
    },
  });
  await tick();
  assert.match(chat.document.querySelector('.temp-expiry-pill').textContent, /15 分钟后到期/);
  assert.match(chat.document.querySelector('#chat-sidebar').textContent, /甲的私有对话/);

  passAExpires = extendedExp;
  Object.defineProperty(chat.document, 'visibilityState', { value: 'visible', configurable: true });
  chat.document.dispatchEvent(new chat.window.Event('visibilitychange'));
  await tick();
  assert.equal(chat.document.querySelector('.temp-expiry-pill'), null, 'extended pass clears 30-min warning');

  chat.document.querySelector('.chat-account-trigger').click();
  await tick();
  [...chat.document.querySelectorAll('.account-dropdown-item')].find(el => el.textContent.includes('退出登录')).click();
  await tick();
  assert.equal(chat.document.querySelector('.auth-tab[data-mode="pass"]').getAttribute('aria-selected'), 'true');
  chat.document.querySelector('#auth-pass-code').value = PASS_CODE;
  chat.document.querySelector('#credentials').dispatchEvent(new chat.window.Event('submit', { cancelable: true }));
  await tick();
  const sidebarText = chat.document.querySelector('#chat-sidebar').textContent;
  assert.match(sidebarText, /乙的私有对话/);
  assert.doesNotMatch(sidebarText, /甲的私有对话/);
}

test('通行证列表覆盖加载、初空、筛选空态、失败重试、无权与分页；双访客切换隔离且延期清除 30 分钟提醒', async t => {
  await assertPassListStates(t);
  await assertChatTwoPassIsolation(t);
});

test('按生效中筛选时撤销选中通行证正确重选并加载剩余记录，切换选中时取消滞后凭证读取且不卡死按钮', async t => {
  const passA = makePass({ id: '66666666-6666-4666-8666-666666666666', name: '生效甲', status: 'active' });
  const passB = makePass({ id: '77777777-7777-4777-8777-777777777777', name: '生效乙', status: 'active', maskedCode: 'RP-••••-…-BBBB' });
  const { state, fetchImpl: baseFetch } = createAdminPassApiMock([passA, passB]);
  const delayedReveal = deferred();
  let delayFirstReveal = true;
  const admin = mountEntry(t, {
    html: adminHtml, bundle: getAdminBundle(), url: 'http://127.0.0.1:8080/admin#users?tab=passes',
    fetchImpl: async (url, init) => {
      if (url === `/api/admin/passes/${passA.id}/reveal` && delayFirstReveal) {
        delayFirstReveal = false;
        return delayedReveal.promise;
      }
      return baseFetch(url, init);
    },
  });
  await tick();
  stubDialogs(admin.document);

  // 1) Start reveal on passA (delayed), switch to passB -> buttons must NOT be stuck disabled
  admin.document.querySelector('[data-action="reveal-reveal"]').click();
  assert.equal(admin.document.querySelector('[data-action="reveal-reveal"]').disabled, true);
  admin.document.querySelector(`.pass-select[data-pass-id="${passB.id}"]`).click();
  await tick();
  assert.equal(admin.document.querySelector('#pass-detail-title').textContent, '生效乙');
  assert.equal(admin.document.querySelector('[data-action="reveal-reveal"]').disabled, false);

  // Switch back to passA, resolve stale reveal from earlier action -> must be discarded
  admin.document.querySelector(`.pass-select[data-pass-id="${passA.id}"]`).click();
  await tick();
  delayedReveal.resolve(json({ code: PASS_CODE, shareText: `stale ${PASS_CODE}` }));
  await tick();
  assert.equal(admin.document.querySelector('.pass-secret-code'), null, 'stale reveal after reselect must be ignored');
  assert.equal(admin.document.querySelector('[data-action="reveal-reveal"]').disabled, false);

  // 2) Filter by status=active, revoke passA -> list keeps passB and detail cleanly resolves to passB (not stuck loading)
  const statusSelect = admin.document.querySelector('.passes-filters select[name="status"]');
  statusSelect.value = 'active';
  statusSelect.dispatchEvent(new admin.window.Event('change', { bubbles: true }));
  await tick();
  assert.equal(admin.document.querySelectorAll('.passes-table tbody tr').length, 2);

  admin.document.querySelector('[data-action="revoke-pass"]').click();
  admin.document.querySelector('dialog.pass-action-dialog button.danger').click();
  await tick(40);
  assert.equal(admin.document.querySelectorAll('.passes-table tbody tr').length, 1);
  assert.equal(admin.document.querySelector('#pass-detail-title')?.textContent, '生效乙');
  assert.doesNotMatch(admin.document.querySelector('.pass-detail').textContent, /正在加载通行证详情/);
  assert.match(admin.document.querySelector('.user-feedback').textContent, /已撤销「生效甲」/);
  assert.equal(state.passes.find(p => p.id === passA.id).status, 'revoked');
});
