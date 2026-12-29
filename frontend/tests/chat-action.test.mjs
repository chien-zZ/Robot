import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parseWebAction } from '../src/chat-api.js';
import { formatActionArguments } from '../src/chat-action.js';
import {
  baseAuthResponse, json, makePendingAction, runChatWorkspace,
  streamFrames, submitQuestion, tick,
} from './chat-action-helpers.mjs';

const devSource = readFileSync(new URL('../dev.mjs', import.meta.url), 'utf8');
const actionCss = readFileSync(new URL('../src/chat-action.css', import.meta.url), 'utf8');

function createTwoToolBackend(tid, action1Id, action2Id) {
  const ids = { req1: '', req2: '', req3: '' };
  const postedDecisions = [];
  const serverStatus = new Map();
  const fetchHandler = async (url, init) => {
    const base = baseAuthResponse(url);
    if (base) return base;
    if (url === '/api/chat' && init?.method === 'POST') {
      ids.req1 = JSON.parse(init.body).requestId;
      const action1 = makePendingAction({ id: action1Id, requestId: ids.req1, threadId: tid });
      serverStatus.set(ids.req1, action1);
      return streamFrames(
        { type: 'start', id: ids.req1, threadId: tid },
        { type: 'done', answer: '已准备第一步本地操作，请核对后确认。', action: action1 },
      );
    }
    if (url === `/api/chat/requests/${ids.req1}/action` && init?.method === 'POST') {
      const body = JSON.parse(init.body);
      postedDecisions.push({ url, accept: init.headers?.Accept, body });
      ids.req2 = body.eventId;
      serverStatus.set(ids.req1, { id: action1Id, requestId: ids.req1, status: 'completed', decisionRequestId: ids.req2 });
      const action2 = makePendingAction({
        id: action2Id, requestId: ids.req2, version: 3, stepId: 'step1', threadId: tid,
        tool: 'tool_beta_reserve', workspace: 'ws-beta', target: 'slot-pool-9',
        impact: '在 ws-beta 预留 3 个可用名额', expiresAt: '2026-12-21T15:12:00.000Z',
        arguments: { slotCount: 3, flags: { dryRun: false } },
      });
      serverStatus.set(ids.req2, action2);
      return streamFrames(
        { type: 'start', id: ids.req2, threadId: tid },
        {
          type: 'progress', attempt: 1,
          step: { id: '1.1', kind: 'local_tool', status: 'completed', durationMs: 28, displayHint: 'generic', displayLabel: '执行本地工具' },
        },
        { type: 'done', answer: '第一步已提交，仍在处理中。请确认第二步本地操作。', action: action2 },
      );
    }
    if (url === `/api/chat/requests/${ids.req2}/action` && init?.method === 'POST') {
      const body = JSON.parse(init.body);
      postedDecisions.push({ url, accept: init.headers?.Accept, body });
      if (body.decision === 'decline') {
        const action = { id: action2Id, requestId: ids.req2, status: 'declined' };
        serverStatus.set(ids.req2, action);
        return json({ action });
      }
      ids.req3 = body.eventId;
      serverStatus.set(ids.req2, { id: action2Id, requestId: ids.req2, status: 'completed', decisionRequestId: ids.req3 });
      return streamFrames(
        { type: 'start', id: ids.req3, threadId: tid },
        { type: 'done', answer: '两项已批准的本地操作均已执行并通过复核。' },
      );
    }
    if (url.endsWith('/action') && (!init?.method || init.method === 'GET')) {
      const match = /\/api\/chat\/requests\/([^/]+)\/action$/.exec(url);
      return json({ action: serverStatus.get(match[1]) ?? null });
    }
    return json({}, 404);
  };
  return { ids, postedDecisions, fetchHandler };
}

test('parseWebAction 与 formatActionArguments 严格校验合同并原样保留已解析实参', () => {
  const pending = parseWebAction({
    id: 'a1', requestId: 'r1', status: 'pending', version: 2,
    tool: 'custom_alpha', workspace: 'ws-1', target: 'obj-99', impact: '写入一条本地记录',
    expiresAt: '2026-12-21T15:00:00.000Z',
    arguments: { code: 'AbC-01', count: 3, exact: true, meta: { nested: ['x'] }, empty: null },
  });
  assert.ok(pending);
  assert.equal(pending.tool, 'custom_alpha');
  assert.equal(parseWebAction({ id: 'a1', requestId: 'r1', status: 'pending', version: 2 }), null);
  assert.deepEqual(
    parseWebAction({ id: 'a1', requestId: 'r1', status: 'reconciliation', decisionRequestId: 'd1' }),
    { id: 'a1', requestId: 'r1', status: 'reconciliation', decisionRequestId: 'd1' },
  );
  const formatted = formatActionArguments(pending.arguments);
  assert.equal(formatted.kind, 'entries');
  assert.deepEqual(formatted.entries.map(item => [item.key, item.text, item.multiline]), [
    ['code', 'AbC-01', false],
    ['count', '3', false],
    ['exact', 'true', false],
    ['meta', '{\n  "nested": [\n    "x"\n  ]\n}', true],
    ['empty', 'null', false],
  ]);
  assert.deepEqual(formatActionArguments({}), { kind: 'empty', entries: [] });
});

test('dev.mjs 放行本地操作授权路径且 chat-action.css 不包含深层 Ant 内部选择器', () => {
  const match = devSource.match(/const chatApiPatterns = \[([\s\S]*?)\];/);
  assert.ok(match);
  const patterns = eval(`[${match[1]}]`);
  assert.equal(patterns.some(p => p.test('/api/chat/requests/11111111-1111-4111-8111-111111111111/action')), true);
  assert.equal(patterns.some(p => p.test('/api/admin/users')), false);
  assert.doesNotMatch(actionCss, /\.ant-/);
});

test('普通聊天、纯方案规划与普通回复文本均不触发确认卡片或操作决策请求', async () => {
  const actionRequests = [];
  const tid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  let turnIndex = 0;
  const fetchHandler = async (url, init) => {
    const base = baseAuthResponse(url);
    if (base) return base;
    if (url.includes('/action')) {
      actionRequests.push({ url, method: init?.method || 'GET' });
      return json({ action: null });
    }
    if (url === '/api/chat' && init?.method === 'POST') {
      const { requestId } = JSON.parse(init.body);
      turnIndex += 1;
      const done = turnIndex === 1
        ? {
          type: 'done',
          answer: '已列出执行方案，不会自动改动数据。',
          taskPlan: { goal: '只列方案', steps: [{ id: 's1', capability: 'tool_one' }], missing: [], authorization: [] },
        }
        : { type: 'done', answer: '收到你的普通聊天回复。' };
      return streamFrames({ type: 'start', id: requestId, threadId: tid }, done);
    }
    return json({}, 404);
  };
  await runChatWorkspace(fetchHandler, {}, async ({ window, document }) => {
    await submitQuestion(window, document, '只列出方案，不要执行');
    assert.equal(document.querySelectorAll('.web-action-card').length, 0);
    assert.equal(actionRequests.length, 0);
    await submitQuestion(window, document, '同意，请直接执行');
    assert.equal(document.querySelectorAll('.web-action-card').length, 0);
    assert.equal(actionRequests.length, 0, 'ordinary chat text must never trigger action decision endpoints');
  });
});

test('支持无关双工具顺序单步确认、发送严格四字段批准负载、展示实时进度与最终复核回复且不依赖差旅', async () => {
  const tid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const action1Id = '10000000-0000-4000-8000-000000000001';
  const action2Id = '10000000-0000-4000-8000-000000000002';
  const { ids, postedDecisions, fetchHandler } = createTwoToolBackend(tid, action1Id, action2Id);
  await runChatWorkspace(fetchHandler, {}, async ({ window, document }) => {
    await submitQuestion(window, document, '执行两步本地操作');
    const card1 = document.querySelector(`.web-action-card[data-action-request="${ids.req1}"]`);
    assert.ok(card1);
    assert.equal(card1.dataset.actionStatus, 'pending');
    assert.match(card1.textContent, /tool_alpha_write/);
    assert.match(card1.textContent, /ws-alpha/);
    assert.match(card1.textContent, /item-A17/);
    assert.match(card1.textContent, /CaseSensitive-Tag/);
    assert.match(card1.textContent, /在 ws-alpha 记录 item-A17 的新标签/);

    card1.querySelector('[data-decision="approve"]').click();
    await tick(60);
    assert.equal(postedDecisions.length, 1);
    assert.equal(postedDecisions[0].accept, 'application/x-ndjson; progress=1');
    assert.deepEqual(Object.keys(postedDecisions[0].body).sort(), ['actionId', 'decision', 'eventId', 'expectedVersion']);
    assert.equal(postedDecisions[0].body.actionId, action1Id);
    assert.equal(postedDecisions[0].body.expectedVersion, 2);
    assert.equal(postedDecisions[0].body.decision, 'approve');
    assert.equal(card1.dataset.actionStatus, 'completed');
    assert.equal(card1.querySelector('[data-decision="approve"]'), null);

    const card2 = document.querySelector(`.web-action-card[data-action-request="${ids.req2}"]`);
    assert.ok(card2);
    assert.equal(card2.dataset.actionStatus, 'pending');
    assert.match(card2.textContent, /tool_beta_reserve/);
    assert.match(card2.textContent, /ws-beta/);
    assert.match(card2.textContent, /slot-pool-9/);
    assert.match(card2.textContent, /"dryRun": false/);

    card2.querySelector('[data-decision="approve"]').click();
    await tick(60);
    assert.equal(postedDecisions.length, 2);
    assert.equal(card2.dataset.actionStatus, 'completed');
    assert.equal(card2.querySelector('[data-decision="approve"]'), null);
    const turn3 = document.querySelectorAll(`article[data-request-id="${ids.req3}"]`)[1];
    assert.ok(turn3);
    assert.match(turn3.querySelector('.chat-answer').textContent, /两项已批准的本地操作均已执行并通过复核/);
  });
});

test('第一步调用成功时业务仍可能在处理，拒绝第二步只影响本次操作', async () => {
  const { ids, fetchHandler } = createTwoToolBackend('t-two-steps', 'act-first', 'act-second');
  await runChatWorkspace(fetchHandler, {}, async ({ window, document }) => {
    await submitQuestion(window, document, '更新标签并预留名额');
    const first = document.querySelector(`[data-action-request="${ids.req1}"]`);
    first.querySelector('[data-decision="approve"]').click();
    await tick(60);
    const second = document.querySelector(`[data-action-request="${ids.req2}"]`);
    second.querySelector('[data-decision="decline"]').click();
    await tick();

    assert.equal(first.dataset.actionStatus, 'completed');
    assert.equal(first.querySelector('[role="status"]').textContent, '调用成功');
    assert.equal(first.querySelector('.web-action-summary').textContent, '已按你的批准调用工具，操作可能仍在处理中。');
    assert.equal(second.dataset.actionStatus, 'declined');
    assert.equal(second.querySelector('.web-action-summary').textContent, '你已拒绝本次操作，此前的步骤不受影响。');
  });
});

test('显式拒绝操作发送严格四字段 decline 负载、更新为已拒绝且不产生新对话回合', async () => {
  const tid = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const actionId = '20000000-0000-4000-8000-000000000001';
  let reqId = '';
  let declinePayload = null;
  const fetchHandler = async (url, init) => {
    const base = baseAuthResponse(url);
    if (base) return base;
    if (url === '/api/chat' && init?.method === 'POST') {
      reqId = JSON.parse(init.body).requestId;
      const action = makePendingAction({
        id: actionId, requestId: reqId, version: 4, threadId: tid,
        tool: 'generic_writer', workspace: 'ws-main', target: 'doc-42',
        impact: '更新 doc-42 状态', arguments: { status: 'ready' },
      });
      return streamFrames(
        { type: 'start', id: reqId, threadId: tid },
        { type: 'done', answer: '请决定是否执行操作。', action },
      );
    }
    if (url === `/api/chat/requests/${reqId}/action` && init?.method === 'POST') {
      declinePayload = JSON.parse(init.body);
      return json({ action: { id: actionId, requestId: reqId, status: 'declined' } });
    }
    return json({}, 404);
  };
  await runChatWorkspace(fetchHandler, {}, async ({ window, document }) => {
    await submitQuestion(window, document, '更新记录状态');
    const articlesBefore = document.querySelectorAll('#messages article').length;
    const card = document.querySelector(`.web-action-card[data-action-request="${reqId}"]`);
    card.querySelector('[data-decision="decline"]').click();
    await tick();
    assert.deepEqual(Object.keys(declinePayload).sort(), ['actionId', 'decision', 'eventId', 'expectedVersion']);
    assert.equal(declinePayload.decision, 'decline');
    assert.equal(declinePayload.actionId, actionId);
    assert.equal(declinePayload.expectedVersion, 4);
    assert.equal(card.dataset.actionStatus, 'declined');
    assert.match(card.textContent, /已拒绝/);
    assert.equal(card.querySelector('[data-decision="approve"]'), null);
    assert.equal(card.querySelector('[data-decision="decline"]'), null);
    assert.equal(document.querySelectorAll('#messages article').length, articlesBefore);
  });
});
