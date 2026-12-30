import assert from 'node:assert/strict';
import test from 'node:test';
import {
  baseAuthResponse, json, makeHistoryRequest, makePendingAction,
  runChatWorkspace, streamFrames, submitQuestion, tick,
} from './chat-action-helpers.mjs';

const base = '/api/me/mcp';
const makeServer = (overrides = {}) => ({
  id: '22222222-2222-4222-8222-222222222221',
  revision: 2,
  name: '工单协作',
  connected: false,
  expiresAt: null,
  oauth: true,
  ...overrides,
});

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await tick(15);
  }
  return predicate();
}

async function clickByText(root, label) {
  const target = [...root.querySelectorAll('button')].find(node => node.textContent.trim() === label);
  assert.ok(target, `expected button ${label}`);
  target.click();
  await tick(50);
}

test('Workspace header entry opens personal grants on demand without inferring controls from assistant prose', async () => {
  const mcpReads = [];
  const tid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01';
  const fetch = async (url, init) => {
    if (url === base) {
      mcpReads.push(init?.method || 'GET');
      return json({
        accountId: 'u1',
        servers: [
          makeServer({ id: 'srv-exp', name: '日历同步', connected: false, expiresAt: '2020-01-01T00:00:00Z' }),
          makeServer({ id: 'srv-avail', name: '工单协作', connected: false, expiresAt: null, oauth: false }),
        ],
      });
    }
    if (url === '/api/chat' && init?.method === 'POST') {
      const { requestId } = JSON.parse(init.body);
      return streamFrames(
        { type: 'start', id: requestId, threadId: tid },
        { type: 'done', answer: '本次查询使用的个人授权已失效，请在「授权列表」中重新授权。本轮未保存记录。' },
      );
    }
    return baseAuthResponse(url) || json({}, 404);
  };
  await runChatWorkspace(fetch, {}, async ({ window, document }) => {
    const entry = document.querySelector('#chat-header-tools [data-entry="connections"]');
    assert.ok(entry, 'signed-in account should see direct header entry');
    assert.equal(entry.textContent.trim(), '授权列表');
    assert.deepEqual(mcpReads, [], 'must not pre-fetch grants before user opens modal');

    await submitQuestion(window, document, '帮我登记今天的工作跟进');
    assert.deepEqual(mcpReads, [], 'assistant prose must not trigger /api/me/mcp fetch');
    assert.equal(document.querySelector('#messages [data-action="open-connections"]'), null);
    assert.equal(document.querySelector('#messages .web-action-card'), null);

    entry.click();
    const guidance = await waitFor(() => document.querySelector('.personal-guidance'));
    assert.deepEqual(mcpReads, ['GET']);
    assert.equal(document.querySelector('.account-modal-title').textContent, '授权列表');
    assert.ok(guidance);
    assert.equal(guidance.dataset.tone, 'warn');
    assert.match(guidance.textContent, /1 项个人授权已过期/);
    assert.match(document.querySelector('.personal-scope-note').textContent, /服务已开放能力为准.*每次写入需单独确认/);

    const expRow = document.querySelector('.personal-connection[aria-label="日历同步"]');
    assert.ok(expRow.querySelector('button[data-mode="authorize"]').classList.contains('primary'));
    assert.match(expRow.querySelector('.personal-state-hint').textContent, /个人授权已失效/);

    const availRow = document.querySelector('.personal-connection[aria-label="工单协作"]');
    assert.match(availRow.querySelector('.personal-state-hint').textContent, /尚未连接该服务/);
    assert.doesNotMatch(availRow.textContent, /断开|到期/);

    await clickByText(document.querySelector('.personal-connections'), '刷新列表');
    assert.deepEqual(mcpReads, ['GET', 'GET']);
  });
});

test('Personal grant guidance adapts cleanly across active-only, uncertain, available-only, empty and error states', async () => {
  const responses = [
    json({ accountId: 'u1', servers: [makeServer({ id: 'srv-1', name: '知识协作', connected: true })] }),
    json({
      accountId: 'u1',
      servers: [makeServer({ id: 'srv-1', name: '知识协作', connected: true, expiresAt: '2000-01-01T00:00:00Z' })],
    }),
    json({ accountId: 'u1', servers: [makeServer({ id: 'srv-2', name: '审批中心', connected: false })] }),
    json({ accountId: 'u1', servers: [] }),
    json({ message: 'internal-secret' }, 403),
  ];
  const fetch = async url => {
    if (url === base) return responses.shift();
    return baseAuthResponse(url) || json({}, 404);
  };
  await runChatWorkspace(fetch, {}, async ({ document }) => {
    document.querySelector('#chat-header-tools [data-entry="connections"]').click();
    await waitFor(() => document.querySelector('.personal-connection'));

    // 1. Active only -> no warning banner, no state hint clutter
    assert.equal(document.querySelector('.personal-guidance'), null);
    assert.equal(document.querySelector('.personal-state-hint'), null);
    assert.ok(document.querySelector('button[data-mode="authorize"]').classList.contains('secondary'));

    // 2. Uncertain (clock mismatch) -> warn banner + primary reauth + no active identity text
    await clickByText(document.querySelector('.personal-connections'), '刷新列表');
    const uncertainGuidance = await waitFor(() => document.querySelector('.personal-guidance[data-tone="warn"]'));
    assert.ok(uncertainGuidance);
    assert.match(uncertainGuidance.textContent, /1 项个人授权状态待核对/);
    assert.ok(document.querySelector('button[data-mode="authorize"]').classList.contains('primary'));
    assert.doesNotMatch(document.querySelector('.personal-connections').textContent, /已授权/);

    // 3. Available only -> neutral guidance banner
    await clickByText(document.querySelector('.personal-connections'), '刷新列表');
    const availGuidance = await waitFor(() => document.querySelector('.personal-guidance[data-tone="neutral"]'));
    assert.ok(availGuidance);
    assert.match(availGuidance.textContent, /1 项外部服务尚未授权/);

    // 4. Empty list -> neutral guidance without claiming hidden capabilities + refresh remains available
    await clickByText(document.querySelector('.personal-connections'), '刷新列表');
    const emptyNote = await waitFor(() => document.querySelector('.personal-connections .account-modal-note'));
    assert.equal(document.querySelector('.personal-guidance'), null);
    assert.match(emptyNote.textContent, /暂无可授权的服务.*原服务手动办理/);

    // 5. Forbidden -> distinct safe error without retry or raw detail
    await clickByText(document.querySelector('.personal-connections'), '刷新列表');
    const forbiddenAlert = await waitFor(() => document.querySelector('.account-inline-alert'));
    assert.match(forbiddenAlert.textContent, /无权查看授权列表/);
    assert.doesNotMatch(document.body.textContent, /internal-secret/);
    assert.equal(document.querySelector('.personal-refresh-btn'), null);
  });
});

test('Stale server action offers neutral reauthorization entry point while pending, reconciliation and temp accounts stay guarded', async () => {
  const tid = 't-stale-entry';
  const ids = {
    stale: '40000000-0000-4000-8000-000000000001',
    pending: '40000000-0000-4000-8000-000000000002',
    recon: '40000000-0000-4000-8000-000000000003',
  };
  let mcpReads = 0;
  const makeFetch = account => async url => {
    if (url === '/api/me') return json(account);
    if (url === base) {
      mcpReads += 1;
      return json({ accountId: account.id, servers: [makeServer({ id: 'srv-exp', name: '项目看板', expiresAt: '2020-01-01T00:00:00Z' })] });
    }
    const threads = [{ id: tid, title: '操作核对', updatedAt: '2026-12-30T10:00:00Z', pinned: false, status: 'completed', requestId: ids.recon }];
    const baseResp = baseAuthResponse(url, { threads });
    if (baseResp) return baseResp;
    if (url === `/api/chat/history?lifecycle=durable&threadId=${tid}`) {
      return json({
        history: [],
        requests: [
          makeHistoryRequest(ids.stale, tid, '更新状态'),
          makeHistoryRequest(ids.pending, tid, '待确认操作'),
          makeHistoryRequest(ids.recon, tid, '结果待核对'),
        ],
      });
    }
    if (url === `/api/chat/requests/${ids.stale}/action`) return json({ action: { id: 'a-stale', requestId: ids.stale, status: 'stale' } });
    if (url === `/api/chat/requests/${ids.pending}/action`) {
      return json({ action: makePendingAction({ id: 'a-pend', requestId: ids.pending, threadId: tid }) });
    }
    if (url === `/api/chat/requests/${ids.recon}/action`) {
      return json({ action: { id: 'a-rec', requestId: ids.recon, status: 'reconciliation', decisionRequestId: 'dec-1' } });
    }
    return json({}, 404);
  };

  await runChatWorkspace(
    makeFetch({ id: 'u1', email: 'u@example.test', role: 'user' }),
    { url: `http://127.0.0.1:9090/#thread=${tid}`, waitMs: 60 },
    async ({ document }) => {
      const staleCard = document.querySelector(`.web-action-card[data-action-request="${ids.stale}"]`);
      const pendingCard = document.querySelector(`.web-action-card[data-action-request="${ids.pending}"]`);
      const reconCard = document.querySelector(`.web-action-card[data-action-request="${ids.recon}"]`);
      assert.ok(staleCard.querySelector('[data-action="open-connections"]'));
      assert.match(staleCard.querySelector('.web-action-guidance-text').textContent, /若涉及个人授权过期或变更.*避免重复提交/);
      assert.doesNotMatch(staleCard.querySelector('.web-action-guidance-text').textContent, /重新发起请求/);
      assert.equal(pendingCard.querySelector('[data-action="open-connections"]'), null);
      assert.equal(reconCard.querySelector('[data-action="open-connections"]'), null);
      assert.match(reconCard.textContent, /切勿重新发起/);
      assert.equal(mcpReads, 0);

      staleCard.querySelector('[data-action="open-connections"]').click();
      const row = await waitFor(() => document.querySelector('.personal-connection'));
      assert.equal(mcpReads, 1);
      assert.equal(document.querySelector('.account-modal-title').textContent, '授权列表');
      assert.match(row.textContent, /项目看板/);
    },
  );

  // Temporary account must see neither header entry nor stale card entry and never query /api/me/mcp
  mcpReads = 0;
  await runChatWorkspace(
    makeFetch({ id: 'guest', role: 'user', temporaryAccess: { id: 'p1', role: 'user', name: '访客', expiresAt: '2099-01-01T00:00:00Z' } }),
    { url: `http://127.0.0.1:9090/#thread=${tid}`, waitMs: 60 },
    async ({ document }) => {
      assert.equal(document.querySelector('#chat-header-tools [data-entry="connections"]'), null);
      const staleCard = document.querySelector(`.web-action-card[data-action-request="${ids.stale}"]`);
      assert.equal(staleCard.querySelector('[data-action="open-connections"]'), null);
      assert.equal(mcpReads, 0);
    },
  );
});
