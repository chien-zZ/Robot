import assert from 'node:assert/strict';
import test from 'node:test';
import {
  baseAuthResponse, json, makeHistoryRequest, makePendingAction, makeStream,
  runChatWorkspace, setField, streamFrames, submitQuestion, tick,
} from './chat-action-helpers.mjs';

function createHistoryRecoveryFixture(tid) {
  const ids = {
    pending: '30000000-0000-4000-8000-000000000001',
    stale: '30000000-0000-4000-8000-000000000002',
    recon: '30000000-0000-4000-8000-000000000003',
    runSrc: '30000000-0000-4000-8000-000000000004',
    runDec: '30000000-0000-4000-8000-000000000005',
    empty: '30000000-0000-4000-8000-000000000006',
    forbidden: '30000000-0000-4000-8000-000000000007',
    error: '30000000-0000-4000-8000-000000000008',
  };
  const state = { errorReads: 0, runningDone: false, resumeStream: null };
  const requests = [
    makeHistoryRequest(ids.pending, tid, '待确认', { answer: '等待确认。' }),
    makeHistoryRequest(ids.stale, tid, '已失效', { answer: '原建议。' }),
    makeHistoryRequest(ids.recon, tid, '待核对', { answer: '待核对。' }),
    makeHistoryRequest(ids.empty, tid, '无记录', { answer: '空记录。' }),
    makeHistoryRequest(ids.forbidden, tid, '无权', { answer: '受限。' }),
    makeHistoryRequest(ids.error, tid, '故障', { answer: '待重试读取。' }),
    makeHistoryRequest(ids.runSrc, tid, '执行中源请求', { answer: '等待执行完成。' }),
    makeHistoryRequest(ids.runDec, tid, '已确认本次操作。', {
      status: 'running', answer: null, actionAvailable: false,
    }),
  ];
  const fetchHandler = async url => {
    const threads = [{
      id: tid, title: '操作授权恢复', updatedAt: '2026-12-21T15:00:00Z',
      pinned: false, status: state.runningDone ? 'completed' : 'running', requestId: ids.runDec,
    }];
    const base = baseAuthResponse(url, { threads });
    if (base) return base;
    if (url === `/api/chat/history?lifecycle=durable&threadId=${tid}`) return json({ history: [], requests });
    if (url === `/api/chat/requests/${ids.pending}/action`) {
      return json({
        action: makePendingAction({
          id: 'a-p', requestId: ids.pending, threadId: tid,
          tool: 'tool_sync', workspace: 'ws-1', target: 'rec-1', impact: '修改一条记录', arguments: { key: 'val' },
        }),
      });
    }
    if (url === `/api/chat/requests/${ids.stale}/action`) return json({ action: { id: 'a-s', requestId: ids.stale, status: 'stale' } });
    if (url === `/api/chat/requests/${ids.recon}/action`) {
      return json({ action: { id: 'a-r', requestId: ids.recon, status: 'reconciliation', decisionRequestId: 'dec-recon-1' } });
    }
    if (url === `/api/chat/requests/${ids.empty}/action`) return json({ action: null });
    if (url === `/api/chat/requests/${ids.forbidden}/action`) return json({ message: '当前账号无权查看该操作。' }, 403);
    if (url === `/api/chat/requests/${ids.error}/action`) {
      state.errorReads += 1;
      if (state.errorReads === 1) return json({ message: '读取授权服务暂时不可用。' }, 503);
      return json({ action: { id: 'a-e', requestId: ids.error, status: 'cancelled' } });
    }
    if (url === `/api/chat/requests/${ids.runSrc}/action`) {
      return json({
        action: {
          id: 'a-run', requestId: ids.runSrc,
          status: state.runningDone ? 'completed' : 'running',
          decisionRequestId: ids.runDec,
        },
      });
    }
    if (url === `/api/chat/requests/${ids.runDec}/resume`) {
      state.resumeStream = makeStream();
      return state.resumeStream.response;
    }
    return json({}, 404);
  };
  return { ids, state, fetchHandler };
}

function createGuardActionFetch(tid, actionHandler) {
  let reqId = '';
  const fetchHandler = async (url, init) => {
    const base = baseAuthResponse(url);
    if (base) return base;
    if (url === '/api/chat' && init?.method === 'POST') {
      reqId = JSON.parse(init.body).requestId;
      const action = makePendingAction({
        id: 'act-guard', requestId: reqId, threadId: tid,
        tool: 'tool_guard', workspace: 'ws-g', target: 'tgt-1',
        impact: '保护性写入', arguments: { flag: 1 },
      });
      return streamFrames({ type: 'start', id: reqId, threadId: tid }, { type: 'done', answer: '待确认。', action });
    }
    return actionHandler(url, init, reqId);
  };
  return { fetchHandler, getReqId: () => reqId };
}

test('重开会话按 actionAvailable 恢复各状态（pending/stale/reconciliation/running/null/403/500重试）并同步续订结果', async () => {
  const tid = 't-action-history';
  const { ids, state, fetchHandler } = createHistoryRecoveryFixture(tid);
  await runChatWorkspace(fetchHandler, { url: `http://127.0.0.1:9090/#thread=${tid}`, waitMs: 60 }, async ({ document }) => {
    const cPending = document.querySelector(`.web-action-card[data-action-request="${ids.pending}"]`);
    assert.equal(cPending.dataset.actionStatus, 'pending');
    assert.ok(cPending.querySelector('[data-decision="approve"]'));

    const cStale = document.querySelector(`.web-action-card[data-action-request="${ids.stale}"]`);
    assert.equal(cStale.dataset.actionStatus, 'stale');
    assert.equal(cStale.querySelector('[data-decision="approve"]'), null);

    const cRecon = document.querySelector(`.web-action-card[data-action-request="${ids.recon}"]`);
    assert.equal(cRecon.dataset.actionStatus, 'reconciliation');
    assert.match(cRecon.textContent, /结果待核对/);
    assert.match(cRecon.textContent, new RegExp(ids.recon));
    assert.match(cRecon.textContent, /dec-recon-1/);
    assert.equal(cRecon.querySelector('[data-decision="approve"]'), null);
    assert.equal(document.querySelector(`.web-action-card[data-action-request="${ids.empty}"]`), null);

    const cForbidden = document.querySelector(`.web-action-card[data-action-request="${ids.forbidden}"]`);
    assert.equal(cForbidden.dataset.actionStatus, 'forbidden');
    assert.match(cForbidden.textContent, /当前账号无权查看该操作/);
    assert.equal(cForbidden.querySelector('.web-action-retry-btn'), null);

    const cError = document.querySelector(`.web-action-card[data-action-request="${ids.error}"]`);
    assert.equal(cError.dataset.actionStatus, 'error');
    const retryBtn = cError.querySelector('.web-action-retry-btn');
    assert.ok(retryBtn);
    retryBtn.click();
    await tick(40);
    assert.equal(cError.dataset.actionStatus, 'cancelled');

    const cRun = document.querySelector(`.web-action-card[data-action-request="${ids.runSrc}"]`);
    assert.equal(cRun.dataset.actionStatus, 'running');
    state.runningDone = true;
    state.resumeStream.push(
      { type: 'start', id: ids.runDec, threadId: tid },
      { type: 'done', answer: '后台恢复执行已完成。' },
    );
    state.resumeStream.close();
    await tick(60);
    assert.equal(cRun.dataset.actionStatus, 'completed');
  });
});

test('409 失效冲突回滚临时回合且不污染输入框，并刷新为已失效状态', async () => {
  const tid = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const { fetchHandler, getReqId } = createGuardActionFetch(tid, (url, init, reqId) => {
    if (url !== `/api/chat/requests/${reqId}/action`) return json({}, 404);
    if (init?.method === 'POST') return json({ message: '操作授权已变化，请刷新会话。', code: 'WEB_ACTION_STALE' }, 409);
    return json({ action: { id: 'act-guard', requestId: reqId, status: 'stale' } });
  });
  await runChatWorkspace(fetchHandler, {}, async ({ window, document }) => {
    await submitQuestion(window, document, '测试409');
    setField(window, document.querySelector('#question'), '用户自己的草稿');
    const countBefore = document.querySelectorAll('#messages article').length;
    const card = document.querySelector(`.web-action-card[data-action-request="${getReqId()}"]`);
    card.querySelector('[data-decision="approve"]').click();
    await tick(60);
    assert.equal(document.querySelectorAll('#messages article').length, countBefore, '409 must roll back provisional turn');
    assert.equal(document.querySelector('#question').value, '用户自己的草稿', 'rollback must not overwrite composer input');
    assert.equal(card.dataset.actionStatus, 'stale');
    assert.match(card.textContent, /操作授权已变化/);
    assert.equal(card.querySelector('[data-decision="approve"]'), null);
  });
});

test('流内返回 WEB_ACTION_STALE 时不提供通用重试并刷新原操作状态', async () => {
  const tid = 'dddddddd-dddd-4ddd-8ddd-dddddddddd02';
  const { fetchHandler, getReqId } = createGuardActionFetch(tid, (url, init, reqId) => {
    if (url !== `/api/chat/requests/${reqId}/action`) return json({}, 404);
    if (init?.method === 'POST') {
      const { eventId } = JSON.parse(init.body);
      return streamFrames(
        { type: 'start', id: eventId, threadId: tid },
        { type: 'error', status: 'failed', code: 'WEB_ACTION_STALE', message: '操作授权已变化，请刷新会话。' },
      );
    }
    return json({ action: { id: 'act-guard', requestId: reqId, status: 'stale' } });
  });
  await runChatWorkspace(fetchHandler, {}, async ({ window, document }) => {
    await submitQuestion(window, document, '测试流内失效');
    const card = document.querySelector(`.web-action-card[data-action-request="${getReqId()}"]`);
    card.querySelector('[data-decision="approve"]').click();
    await tick(60);
    assert.equal(card.dataset.actionStatus, 'stale');
    assert.equal(document.querySelector('.turn-retry-btn[data-action="retry-request"]'), null, 'approved action turn must never offer generic retry');
  });
});

test('批准断网先查原操作且离线不明结果锁定防重放，恢复连通后手动刷新核对', async () => {
  const tid = 'dddddddd-dddd-4ddd-8ddd-dddddddddd03';
  let netFailGet = true;
  let approvePosts = 0;
  const { fetchHandler, getReqId } = createGuardActionFetch(tid, (url, init, reqId) => {
    if (url !== `/api/chat/requests/${reqId}/action`) return json({}, 404);
    if (init?.method === 'POST') {
      approvePosts += 1;
      throw new TypeError('network down');
    }
    if (netFailGet) throw new TypeError('still offline');
    return json({ action: { id: 'act-guard', requestId: reqId, status: 'reconciliation', decisionRequestId: 'dec-net-1' } });
  });
  await runChatWorkspace(fetchHandler, {}, async ({ window, document }) => {
    await submitQuestion(window, document, '测试断网防重放');
    const card = document.querySelector(`.web-action-card[data-action-request="${getReqId()}"]`);
    card.querySelector('[data-decision="approve"]').click();
    await tick(60);
    assert.equal(approvePosts, 1, 'must never auto-replay approve after ambiguous network error');
    assert.equal(card.querySelector('[data-decision="approve"]').disabled, true);
    assert.equal(card.querySelector('[data-decision="decline"]').disabled, true);
    assert.match(card.textContent, /切勿重复提交/);
    netFailGet = false;
    card.querySelector('.web-action-refresh-btn').click();
    await tick(60);
    assert.equal(card.dataset.actionStatus, 'reconciliation');
    assert.match(card.textContent, /dec-net-1/);
    assert.equal(approvePosts, 1);
  });
});

test('批准执行中途点击停止后刷新原操作为结果待核对', async () => {
  const tid = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  let decisionId = '';
  let stopStream = null;
  const { fetchHandler, getReqId } = createGuardActionFetch(tid, (url, init, reqId) => {
    if (url === `/api/chat/requests/${reqId}/action`) {
      if (init?.method === 'POST') {
        decisionId = JSON.parse(init.body).eventId;
        stopStream = makeStream();
        stopStream.push({ type: 'start', id: decisionId, threadId: tid });
        return stopStream.response;
      }
      return json({ action: { id: 'act-guard', requestId: reqId, status: 'reconciliation', decisionRequestId: decisionId } });
    }
    if (url === `/api/chat/requests/${decisionId}/stop` && init?.method === 'POST') {
      stopStream.close();
      return json({
        request: makeHistoryRequest(decisionId, tid, '已确认本次操作。', {
          status: 'cancelled', answer: null, error: '已停止本次回答。', actionAvailable: false,
        }),
        thread: { id: tid, title: '竞态测试', updatedAt: '2026-12-21T15:00:01Z', pinned: false, status: 'cancelled', requestId: decisionId },
        retryable: false,
      });
    }
    return json({}, 404);
  });
  await runChatWorkspace(fetchHandler, {}, async ({ window, document }) => {
    await submitQuestion(window, document, '测试中途停止');
    const card = document.querySelector(`.web-action-card[data-action-request="${getReqId()}"]`);
    card.querySelector('[data-decision="approve"]').click();
    await tick(40);
    assert.equal(card.dataset.actionStatus, 'running');
    document.querySelector('.composer-stop').click();
    await tick(60);
    assert.equal(card.dataset.actionStatus, 'reconciliation');
    assert.match(card.textContent, new RegExp(decisionId));
  });
});

test('断线后服务端已受理批准时按 decisionRequestId 恢复结果且绝不重放 POST', async () => {
  const tid = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee02';
  let decisionId = '';
  let approvePosts = 0;
  const { fetchHandler, getReqId } = createGuardActionFetch(tid, (url, init, reqId) => {
    if (url === `/api/chat/requests/${reqId}/action`) {
      if (init?.method === 'POST') {
        approvePosts += 1;
        decisionId = JSON.parse(init.body).eventId;
        throw new TypeError('connection reset after commit');
      }
      return json({ action: { id: 'act-guard', requestId: reqId, status: 'completed', decisionRequestId: decisionId } });
    }
    if (url === `/api/chat/requests/${decisionId}`) {
      return json({
        request: makeHistoryRequest(decisionId, tid, '已确认本次操作。', {
          answer: '断线前服务端已完成执行并保存结果。', actionAvailable: false,
        }),
        thread: { id: tid, title: '竞态测试', updatedAt: '2026-12-21T15:01:02Z', pinned: false, status: 'completed', requestId: decisionId },
        retryable: false,
      });
    }
    return json({}, 404);
  });
  await runChatWorkspace(fetchHandler, {}, async ({ window, document }) => {
    await submitQuestion(window, document, '测试断线恢复');
    const card = document.querySelector(`.web-action-card[data-action-request="${getReqId()}"]`);
    card.querySelector('[data-decision="approve"]').click();
    await tick(80);
    assert.equal(approvePosts, 1, 'must never re-POST after server already committed');
    assert.equal(card.dataset.actionStatus, 'completed');
    const reconTurn = document.querySelectorAll(`article[data-request-id="${decisionId}"]`)[1];
    assert.ok(reconTurn);
    assert.match(reconTurn.querySelector('.chat-answer').textContent, /断线前服务端已完成执行并保存结果/);
  });
});
