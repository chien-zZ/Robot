import test from 'node:test';
import assert from 'node:assert/strict';
import { traces } from '../src/traces.js';
import { json, setupView } from './execution-test-helpers.mjs';

test('管理台追踪详情展示 MCP 复用证据、分阶段耗时、0 ms 与复用跳过及未测得区分', async t => {
  const ui = setupView(t);
  const traceId = '66666666-6666-4666-8666-666666666666';
  const payload = {
    id: traceId,
    started: 1766040000000,
    ended: 1766040003200,
    platform: 'web',
    slot: 'web',
    outcome: 'completed',
    truncated: false,
    events: [
      {
        id: `${traceId}:1`, at: 1766040000200, stage: 'mcp.attempt', status: 'completed', tool: null, bodyStatus: 'not_captured',
        detail: {
          attempt: 1, ms: 420,
          mcp: {
            queueMs: 0, dnsMs: 12, tcpMs: 28, tlsMs: 64, initializeMs: 150, initializedMs: 36,
            permissionMs: 8, callWaitMs: 112, bodyMs: 4,
            requests: 3, initializations: 1, connections: 1, socketReuses: 2,
            sessionReused: false, stateful: true,
          },
        },
      },
      {
        id: `${traceId}:2`, at: 1766040000700, stage: 'mcp.attempt', status: 'completed', tool: null, bodyStatus: 'not_captured',
        detail: {
          attempt: 1, ms: 96,
          mcp: {
            queueMs: 0, dnsMs: 0, permissionMs: 5, callWaitMs: 88, bodyMs: 2,
            requests: 1, initializations: 0, connections: 0, socketReuses: 1,
            sessionReused: true, stateful: true,
            skipped: ['initializeMs', 'initializedMs', 'tcpMs', 'tlsMs'],
          },
        },
      },
      {
        id: `${traceId}:3`, at: 1766040000850, stage: 'mcp.attempt', status: 'completed', tool: null, bodyStatus: 'not_captured',
        detail: {
          attempt: 1, ms: 104,
          mcp: {
            queueMs: 1, dnsMs: 0, permissionMs: 4, callWaitMs: 95, bodyMs: 3,
            requests: 1, initializations: 0, connections: 0, socketReuses: 1,
            sessionReused: true, stateful: false,
            skipped: ['initializeMs', 'initializedMs', 'tcpMs', 'tlsMs'],
          },
        },
      },
    ],
    execution: {
      attempts: [],
      stages: {},
      timing: { 'mcp.attempt': { ms: 620, measured: 3 } },
      mcp: {
        attempts: [
          {
            eventId: `${traceId}:1`, status: 'completed', attempt: 1, ms: 420,
            queueMs: 0, dnsMs: 12, tcpMs: 28, tlsMs: 64, initializeMs: 150, initializedMs: 36,
            permissionMs: 8, callWaitMs: 112, bodyMs: 4,
            requests: 3, initializations: 1, connections: 1, socketReuses: 2,
            sessionReused: false, stateful: true,
          },
          {
            eventId: `${traceId}:2`, status: 'completed', attempt: 1, ms: 96,
            queueMs: 0, dnsMs: 0, permissionMs: 5, callWaitMs: 88, bodyMs: 2,
            requests: 1, initializations: 0, connections: 0, socketReuses: 1,
            sessionReused: true, stateful: true,
            skipped: ['initializeMs', 'initializedMs', 'tcpMs', 'tlsMs'],
          },
          {
            eventId: `${traceId}:3`, status: 'completed', attempt: 1, ms: 104,
            queueMs: 1, dnsMs: 0, permissionMs: 4, callWaitMs: 95, bodyMs: 3,
            requests: 1, initializations: 0, connections: 0, socketReuses: 1,
            sessionReused: true, stateful: false,
            skipped: ['initializeMs', 'initializedMs', 'tcpMs', 'tlsMs'],
          },
        ],
        totals: {
          ms: { total: 620, measured: 3 },
          queueMs: { total: 1, measured: 3 },
          dnsMs: { total: 12, measured: 3 },
          tcpMs: { total: 28, measured: 1 },
          tlsMs: { total: 64, measured: 1 },
          initializeMs: { total: 150, measured: 1 },
          initializedMs: { total: 36, measured: 1 },
          permissionMs: { total: 17, measured: 3 },
          callWaitMs: { total: 295, measured: 3 },
          bodyMs: { total: 9, measured: 3 },
          requests: { total: 5, measured: 3 },
          initializations: { total: 1, measured: 3 },
          connections: { total: 1, measured: 3 },
          socketReuses: { total: 4, measured: 3 },
          sessionReuses: { total: 2, measured: 3 },
        },
      },
    },
  };

  globalThis.fetch = async () => json(payload);
  await traces(ui, new URLSearchParams({ trace: traceId }));

  const section = ui.view.querySelector('.trace-mcp-section');
  assert.ok(section, 'MCP section should render even without model attempts');
  assert.equal(ui.view.querySelector('.trace-exec-empty'), null);
  assert.match(section.textContent, /已复用连接与会话/);
  assert.match(section.textContent, /620 ms/);
  assert.match(section.textContent, /5 次/);
  assert.match(section.textContent, /4 次/);
  assert.match(section.textContent, /2 \/ 3 次/);
  assert.match(section.textContent, /已测 1\/3 次 · 跳过 2 次/);
  assert.match(section.textContent, /各阶段可能重叠/);

  const cards = section.querySelectorAll('.trace-mcp-attempt');
  assert.equal(cards.length, 3);
  assert.match(cards[0].textContent, /新建 MCP 会话/);
  assert.match(cards[0].textContent, /携带会话（有状态）/);
  assert.equal(cards[0].querySelector('[data-stage="queueMs"]').dataset.state, 'measured');
  assert.match(cards[0].querySelector('[data-stage="queueMs"]').textContent, /0 ms/);

  assert.match(cards[1].textContent, /复用 MCP 会话/);
  assert.equal(cards[1].querySelector('[data-stage="dnsMs"]').dataset.state, 'measured');
  assert.match(cards[1].querySelector('[data-stage="dnsMs"]').textContent, /0 ms/);
  assert.equal(cards[1].querySelector('[data-stage="initializeMs"]').dataset.state, 'skipped');
  assert.match(cards[1].querySelector('[data-stage="initializeMs"]').textContent, /复用跳过/);
  assert.equal(cards[1].querySelector('[data-stage="tcpMs"]').dataset.state, 'skipped');

  assert.match(cards[2].textContent, /无会话编号（无状态）/);

  const timelineText = ui.view.querySelector('.trace-events').textContent;
  assert.match(timelineText, /复用 MCP 会话/);
  assert.match(timelineText, /复用跳过：MCP 初始化、就绪通知、TCP 建连、TLS 握手/);
  assert.doesNotMatch(timelineText, /\[object Object\]|\{"queueMs"/);
});

test('MCP 追踪兼容旧版事件、失败原因、重试序号与未测得阶段且不泄漏英文状态码', async t => {
  const ui = setupView(t);
  const traceId = '77777777-7777-4777-8777-777777777777';
  const payload = {
    id: traceId,
    started: 1766040000000,
    ended: 1766040001200,
    platform: 'web',
    slot: 'web',
    outcome: 'failed',
    truncated: false,
    events: [
      {
        id: `${traceId}:1`, at: 1766040000100, stage: 'mcp.attempt', status: 'completed', tool: null, bodyStatus: 'not_captured',
        detail: { ms: 24 },
      },
      {
        id: `${traceId}:2`, at: 1766040000200, stage: 'mcp.attempt', status: 'session_expired', tool: null, bodyStatus: 'not_captured',
        detail: {
          attempt: 1, ms: 18,
          mcp: {
            dnsMs: 0, requests: 1, initializations: 0, connections: 0, socketReuses: 1,
            sessionReused: true, stateful: true,
            skipped: ['initializeMs', 'initializedMs', 'tcpMs', 'tlsMs'],
          },
        },
      },
      {
        id: `${traceId}:3`, at: 1766040000300, stage: 'mcp.attempt', status: 'timeout', tool: null, bodyStatus: 'not_captured',
        detail: {
          attempt: 2, ms: 500,
          mcp: {
            dnsMs: 4, tcpMs: 11, tlsMs: 22, permissionMs: 3, requests: 1, initializations: 1, connections: 1, socketReuses: 0,
          },
        },
      },
      {
        id: `${traceId}:4`, at: 1766040000900, stage: 'mcp.attempt', status: 'quota', tool: null, bodyStatus: 'not_captured',
        detail: {
          attempt: 1, ms: 3,
          mcp: { permissionMs: 2, requests: 0 },
        },
      },
    ],
    execution: {
      attempts: [],
      stages: {},
      timing: { 'mcp.attempt': { ms: 545, measured: 4 } },
      mcp: {
        attempts: [
          { eventId: `${traceId}:1`, status: 'completed', attempt: null, ms: 24 },
          {
            eventId: `${traceId}:2`, status: 'session_expired', attempt: 1, ms: 18,
            dnsMs: 0, requests: 1, initializations: 0, connections: 0, socketReuses: 1,
            sessionReused: true, stateful: true,
            skipped: ['initializeMs', 'initializedMs', 'tcpMs', 'tlsMs'],
          },
          {
            eventId: `${traceId}:3`, status: 'timeout', attempt: 2, ms: 500,
            dnsMs: 4, tcpMs: 11, tlsMs: 22, permissionMs: 3,
            requests: 1, initializations: 1, connections: 1, socketReuses: 0,
          },
          {
            eventId: `${traceId}:4`, status: 'quota', attempt: 1, ms: 3,
            permissionMs: 2, requests: 0,
          },
        ],
        totals: {
          ms: { total: 545, measured: 4 },
          queueMs: { total: null, measured: 0 },
          dnsMs: { total: 4, measured: 2 },
          tcpMs: { total: 11, measured: 1 },
          tlsMs: { total: 22, measured: 1 },
          initializeMs: { total: null, measured: 0 },
          initializedMs: { total: null, measured: 0 },
          permissionMs: { total: 5, measured: 2 },
          callWaitMs: { total: null, measured: 0 },
          bodyMs: { total: null, measured: 0 },
          requests: { total: 2, measured: 3 },
          initializations: { total: 1, measured: 2 },
          connections: { total: 1, measured: 2 },
          socketReuses: { total: 1, measured: 2 },
          sessionReuses: { total: 1, measured: 1 },
        },
      },
    },
  };

  globalThis.fetch = async () => json(payload);
  await traces(ui, new URLSearchParams({ trace: traceId }));

  const section = ui.view.querySelector('.trace-mcp-section');
  assert.ok(section);
  const cards = section.querySelectorAll('.trace-mcp-attempt');
  assert.equal(cards.length, 4);

  assert.equal(cards[0].dataset.legacy, 'true');
  assert.match(cards[0].textContent, /旧版追踪记录仅包含尝试总耗时/);

  assert.match(cards[1].textContent, /会话已过期/);
  assert.equal(cards[1].querySelector('[data-stage="callWaitMs"]').dataset.state, 'unavailable');
  assert.match(cards[1].querySelector('[data-stage="callWaitMs"]').textContent, /未测得/);
  assert.equal(cards[1].querySelector('[data-stage="initializeMs"]').dataset.state, 'skipped');

  assert.match(cards[2].textContent, /重试 #2/);
  assert.match(cards[2].textContent, /查询超时/);
  assert.match(cards[2].textContent, /未提交业务调用/);

  assert.match(cards[3].textContent, /超出调用额度/);
  assert.match(cards[3].textContent, /POST 0 次/);
  assert.equal(cards[3].querySelector('[data-stage="permissionMs"]').dataset.state, 'measured');
  assert.equal(cards[3].querySelector('[data-stage="dnsMs"]').dataset.state, 'unavailable');

  const timelineText = ui.view.querySelector('.trace-events').textContent;
  assert.match(timelineText, /mcp\.attempt · 会话已过期/);
  assert.match(timelineText, /mcp\.attempt · 查询超时/);
  assert.match(timelineText, /mcp\.attempt · 超出调用额度/);
  assert.doesNotMatch(timelineText, /session_expired|quota/);
});

test('纯旧版 MCP 追踪标明旧版记录并保持总耗时一致', async t => {
  const ui = setupView(t);
  const traceId = '88888888-8888-4888-8888-888888888888';
  globalThis.fetch = async () => json({
    id: traceId,
    started: 1766040000000,
    ended: 1766040000300,
    platform: 'web',
    slot: 'web',
    outcome: 'completed',
    truncated: false,
    events: [
      { id: `${traceId}:1`, at: 1766040000100, stage: 'mcp.attempt', status: 'completed', tool: null, bodyStatus: 'not_captured', detail: { ms: 42 } },
    ],
    execution: {
      attempts: [],
      stages: {},
      timing: { 'mcp.attempt': { ms: 42, measured: 1 } },
      mcp: {
        attempts: [{ eventId: `${traceId}:1`, status: 'completed', attempt: null, ms: 42 }],
        totals: {
          ms: { total: 42, measured: 1 },
          requests: { total: null, measured: 0 },
          sessionReuses: { total: null, measured: 0 },
        },
      },
    },
  });
  await traces(ui, new URLSearchParams({ trace: traceId }));
  const section = ui.view.querySelector('.trace-mcp-section');
  assert.ok(section);
  assert.match(section.textContent, /旧版记录（无阶段明细）/);
  assert.match(section.textContent, /42 ms/);
});

test('MCP 追踪区分本地排队超时与上游查询超时，并兼容缺省与旧版超时记录', async t => {
  const ui = setupView(t);
  const traceId = '99999999-9999-4999-8999-999999999999';
  globalThis.fetch = async () => json({
    id: traceId,
    started: 1766040000000,
    ended: 1766040006200,
    platform: 'web',
    slot: 'web',
    outcome: 'failed',
    truncated: false,
    events: [
      {
        id: `${traceId}:1`, at: 1766040000100, stage: 'mcp.attempt', status: 'timeout', tool: null, bodyStatus: 'not_captured',
        detail: {
          attempt: 1, ms: 5002,
          mcp: { queueMs: 5000, permissionMs: 1, requests: 0, initializations: 0, queueTimeout: true },
        },
      },
      {
        id: `${traceId}:2`, at: 1766040005200, stage: 'mcp.attempt', status: 'timeout', tool: null, bodyStatus: 'not_captured',
        detail: {
          attempt: 2, ms: 820,
          mcp: { queueMs: 0, dnsMs: 8, tcpMs: 22, tlsMs: 41, callWaitMs: 740, requests: 1, initializations: 0, connections: 1, socketReuses: 0 },
        },
      },
      {
        id: `${traceId}:3`, at: 1766040006100, stage: 'mcp.attempt', status: 'timeout', tool: null, bodyStatus: 'not_captured',
        detail: { ms: 300 },
      },
    ],
    execution: {
      attempts: [],
      stages: {},
      timing: { 'mcp.attempt': { ms: 6122, measured: 3 } },
      mcp: {
        attempts: [
          {
            eventId: `${traceId}:1`, status: 'timeout', attempt: 1, ms: 5002,
            queueMs: 5000, permissionMs: 1, requests: 0, initializations: 0, queueTimeout: true,
          },
          {
            eventId: `${traceId}:2`, status: 'timeout', attempt: 2, ms: 820,
            queueMs: 0, dnsMs: 8, tcpMs: 22, tlsMs: 41, callWaitMs: 740,
            requests: 1, initializations: 0, connections: 1, socketReuses: 0,
          },
          { eventId: `${traceId}:3`, status: 'timeout', attempt: null, ms: 300 },
        ],
        totals: {
          ms: { total: 6122, measured: 3 },
          queueMs: { total: 5000, measured: 2 },
          dnsMs: { total: 8, measured: 1 },
          tcpMs: { total: 22, measured: 1 },
          tlsMs: { total: 41, measured: 1 },
          initializeMs: { total: null, measured: 0 },
          initializedMs: { total: null, measured: 0 },
          permissionMs: { total: 1, measured: 1 },
          callWaitMs: { total: 740, measured: 1 },
          bodyMs: { total: null, measured: 0 },
          requests: { total: 1, measured: 2 },
          initializations: { total: 0, measured: 2 },
          connections: { total: 1, measured: 1 },
          socketReuses: { total: 0, measured: 1 },
          sessionReuses: { total: null, measured: 0 },
        },
      },
    },
  });

  await traces(ui, new URLSearchParams({ trace: traceId }));
  const cards = ui.view.querySelectorAll('.trace-mcp-attempt');
  assert.equal(cards.length, 3);

  const localBadge = cards[0].querySelector('.trace-mcp-attempt-head .exec-badge');
  assert.equal(cards[0].dataset.queueTimeout, 'true');
  assert.equal(localBadge.textContent, '本地排队超时');
  assert.equal(localBadge.dataset.tone, 'warn');
  assert.match(cards[0].textContent, /未提交业务调用/);
  assert.equal(cards[0].querySelector('[data-stage="queueMs"]').dataset.state, 'measured');
  assert.equal(cards[0].querySelector('[data-stage="callWaitMs"]').dataset.state, 'unavailable');

  const upstreamBadge = cards[1].querySelector('.trace-mcp-attempt-head .exec-badge');
  assert.equal(cards[1].dataset.queueTimeout, undefined);
  assert.equal(upstreamBadge.textContent, '查询超时');
  assert.equal(upstreamBadge.dataset.tone, 'error');
  assert.doesNotMatch(cards[1].textContent, /本地排队超时/);

  const legacyBadge = cards[2].querySelector('.trace-mcp-attempt-head .exec-badge');
  assert.equal(cards[2].dataset.legacy, 'true');
  assert.equal(legacyBadge.textContent, '查询超时');
  assert.equal(legacyBadge.dataset.tone, 'error');
  assert.doesNotMatch(cards[2].textContent, /本地排队超时/);

  const items = ui.view.querySelectorAll('.trace-events li');
  assert.match(items[0].querySelector('strong').textContent, /mcp\.attempt · 本地排队超时/);
  assert.match(items[0].querySelector('small').textContent, /本地排队超时/);
  assert.match(items[1].querySelector('strong').textContent, /mcp\.attempt · 查询超时/);
  assert.doesNotMatch(items[1].textContent, /本地排队超时/);
  assert.match(items[2].querySelector('strong').textContent, /mcp\.attempt · 查询超时/);
  assert.doesNotMatch(items[2].textContent, /本地排队超时/);
});

test('截断的 MCP 追踪采用服务端总计，区分业务提交、握手与未知计次，且不将未知计次显示为 0', async t => {
  const ui = setupView(t);
  const traceId = '9a9a9a9a-9a9a-49a9-89a9-9a9a9a9a9a9a';
  globalThis.fetch = async () => json({
    id: traceId, started: 1766040000000, ended: 1766040008000, platform: 'web', slot: 'web',
    outcome: 'failed', truncated: true,
    events: [
      {
        id: `${traceId}:1`, at: 1766040000200, stage: 'mcp.attempt', status: 'timeout', tool: null, bodyStatus: 'not_captured',
        detail: {
          attempt: 1, requestAttempt: 3, ms: 410,
          mcp: { handshakeRequests: 1, businessRequests: 0, charged: null, settlement: 'unknown', queueStatus: 'timeout' },
        },
      },
      {
        id: `${traceId}:2`, at: 1766040000800, stage: 'mcp.attempt', status: 'completed', tool: null, bodyStatus: 'not_captured',
        detail: {
          attempt: 2, requestAttempt: 3, ms: 190,
          mcp: { handshakeRequests: 2, businessRequests: 1, charged: 1, settlement: 'settled', queueStatus: 'acquired' },
        },
      },
    ],
    execution: {
      attempts: [], stages: {}, timing: { 'mcp.attempt': { ms: 6000, measured: 512 } },
      mcp: {
        count: 512,
        attemptsTruncated: true,
        unknownCharges: 3,
        statuses: { completed: 509, timeout: 3 },
        queueStatuses: { acquired: 509, timeout: 2, unknown: 1 },
        attempts: [
          {
            eventId: `${traceId}:1`, status: 'timeout', attempt: 1, requestAttempt: 3, ms: 410,
            handshakeRequests: 1, businessRequests: 0, charged: null, settlement: 'unknown', queueStatus: 'timeout',
          },
          {
            eventId: `${traceId}:2`, status: 'completed', attempt: 2, requestAttempt: 3, ms: 190,
            handshakeRequests: 2, businessRequests: 1, charged: 1, settlement: 'settled', queueStatus: 'acquired',
            skipped: ['initializeMs', 'initializedMs'],
          },
        ],
        totals: {
          ms: { total: 6000, measured: 512 },
          businessRequests: { total: 509, measured: 512 },
          handshakeRequests: { total: 14, measured: 512 },
          charged: { total: 509, measured: 509 },
          retries: { total: 12, measured: 512 },
          requests: { total: 523, measured: 512 },
          initializations: { total: 7, measured: 512 },
          connections: { total: 7, measured: 512 },
          socketReuses: { total: 516, measured: 512 },
          sessionReuses: { total: 505, measured: 512 },
        },
      },
    },
  });

  await traces(ui, new URLSearchParams({ trace: traceId }));
  const section = ui.view.querySelector('.trace-mcp-section');
  assert.ok(section);
  const text = section.textContent;
  assert.match(text, /512 次尝试/);
  assert.match(text, /明细仅列前 2 \/ 512 项/);
  assert.match(text, /未知计次 3 次/);
  assert.match(text, /业务提交509 次/);
  assert.match(text, /握手与通知14 次/);
  assert.match(text, /已确认计次509 次已测 509\/512 次 · 未知计次 3 次/);
  assert.match(text, /重试尝试12 次/);
  assert.match(text, /前 2 项跳过 1 次/);
  assert.doesNotMatch(text, /跳过 1\/512 次/);
  assert.match(text, /全局尝试状态.*成功 509.*查询超时 3/);
  assert.match(text, /全局排队状态.*已获名额 509.*超时 2.*未知 1/);

  const cards = section.querySelectorAll('.trace-mcp-attempt');
  assert.equal(cards.length, 2);
  assert.equal(cards[0].dataset.legacy, undefined, '00C-3 accounting-only attempt must not render as legacy');
  assert.match(cards[0].textContent, /请求尝试 #3/);
  assert.match(cards[0].textContent, /排队：超时/);
  assert.match(cards[0].textContent, /结算未知/);
  assert.match(cards[0].textContent, /业务计次 未知/);
  assert.match(cards[0].textContent, /业务提交 0 次/);
  assert.match(cards[0].textContent, /握手通知 1 次/);
  assert.doesNotMatch(cards[0].textContent, /业务计次 0 次/);

  assert.match(cards[1].textContent, /已结算/);
  assert.match(cards[1].textContent, /业务计次 1 次/);

  const timeline = ui.view.querySelector('.trace-events').textContent;
  assert.match(timeline, /请求尝试 #3/);
  assert.match(timeline, /排队：超时 · 结算未知 · 业务计次 未知/);
  assert.match(timeline, /业务提交 1 次 · 握手通知 2 次/);
  assert.doesNotMatch(timeline, /settlement|queueStatus|handshakeRequests|businessRequests/);
});

test('MCP 全部计次未知与旧版无阶段明细并存时均标明未知而非 0 次', async t => {
  const ui = setupView(t);
  const traceId = '9b9b9b9b-9b9b-49b9-89b9-9b9b9b9b9b9b';
  globalThis.fetch = async () => json({
    id: traceId, started: 1766040000000, ended: 1766040000500, platform: 'web', slot: 'web',
    outcome: 'completed', events: [],
    execution: {
      attempts: [], stages: {}, timing: { 'mcp.attempt': { ms: 42, measured: 1 } },
      mcp: {
        count: 1, attemptsTruncated: false, unknownCharges: 1,
        statuses: { completed: 1 }, queueStatuses: { unknown: 1 },
        attempts: [{ eventId: `${traceId}:1`, status: 'completed', attempt: null, ms: 42, requestAttempt: null }],
        totals: {
          ms: { total: 42, measured: 1 },
          requests: { total: null, measured: 0 },
          sessionReuses: { total: null, measured: 0 },
          charged: { total: null, measured: 0 },
        },
      },
    },
  });
  await traces(ui, new URLSearchParams({ trace: traceId }));
  const section = ui.view.querySelector('.trace-mcp-section');
  assert.match(section.textContent, /旧版记录（无阶段明细）/);
  assert.match(section.textContent, /已确认计次未知/);
  assert.doesNotMatch(section.textContent, /已确认计次0 次/);
});
