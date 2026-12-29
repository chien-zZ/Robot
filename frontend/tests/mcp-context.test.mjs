import assert from 'node:assert/strict';
import test from 'node:test';
import { baseAuthResponse, json, runChatWorkspace, tick } from './chat-action-helpers.mjs';

const url = 'http://127.0.0.1:9090/?mcp=connected&mcpReturn=attempt&keep=1';
const query = 'approval=TRD-' + 'a'.repeat(32);
const server = { id: 'one', revision: 1, name: '协作中心', connected: false, expiresAt: null, oauth: true };
const threads = ['first', 'second'].map(id => ({ id, title: id, status: 'completed', updatedAt: null, pinned: false, requestId: null }));
const base = '/api/me/mcp';

function setup(window, savedQuery = query) {
  const record = { accountId: 'u1', returnId: 'attempt', threadId: 'second', query: savedQuery, expiresAt: Date.now() + 120000 };
  window.sessionStorage.setItem('echo.mcp.return', JSON.stringify(record));
}

function notify(window) {
  window.dispatchEvent(new window.StorageEvent('storage', { key: 'echo.session.changed', newValue: '1' }));
}

function openManualForm(document) {
  const buttons = document.querySelectorAll('.personal-actions button');
  [...buttons].find(button => button.textContent === '使用令牌').click();
  return tick();
}

function chatResponse(path, history, accountId = 'u1') {
  if (path === '/api/me') return json({ id: accountId, role: 'user' });
  if (path === base) return json({ accountId, servers: [server] });
  if (path.startsWith('/api/chat/history')) {
    history.push(new URL(path, url).searchParams.get('threadId'));
    return json({ history: [], requests: [] });
  }
  return baseAuthResponse(path, { threads }) || json({}, 404);
}

const minute = 60_000;
const maxTimeout = 2 ** 31 - 1;

function grantClock() {
  let now = Date.now();
  const timers = new Set();
  function setup(window) {
    window.Date.now = () => now;
    const { setTimeout, clearTimeout } = window;
    window.setTimeout = (callback, delay, ...args) => {
      if (delay < minute || !delay) return setTimeout(callback, delay, ...args);
      assert.ok(delay <= maxTimeout);
      const handle = { callback, at: now + delay };
      timers.add(handle);
      return handle;
    };
    window.clearTimeout = handle => {
      if (!timers.delete(handle)) clearTimeout(handle);
    };
  }
  async function advance(ms) {
    now += ms;
    for (const timer of [...timers]) {
      if (timer.at <= now && timers.delete(timer)) timer.callback();
    }
    await tick();
  }
  const grant = ms => ({
    ...server, connected: true, expiresAt: new Date(now + ms).toISOString(),
    boundAccount: { id: 'east.42', displayName: '华东销售' },
  });
  return { setup, advance, grant, timers };
}

test('A focused list hides the expired identity during the guarded read and accepts the current grant only', async () => {
  const clock = grantClock();
  const initial = clock.grant(minute);
  const pending = Promise.withResolvers();
  const reads = [];
  const fetch = async (path, init) => {
    if (!path.startsWith(base)) return chatResponse(path, []);
    reads.push([path, init.method || 'GET', init.headers?.['X-Expected-Account-Id'], init.cache]);
    if (reads.length === 2) return pending.promise;
    return json({ accountId: 'u1', servers: [{ ...initial, connected: reads.length === 1 }] });
  };
  await runChatWorkspace(fetch, { url, setup: clock.setup }, async ({ document }) => {
    const content = () => document.querySelector('.personal-connections').textContent;
    assert.match(content(), /已授权.*华东销售.*east\.42/);
    await clock.advance(minute);
    assert.match(content(), /正在更新授权/);
    assert.doesNotMatch(content(), /已授权|华东销售|east\.42/);
    const replacement = { ...clock.grant(minute), boundAccount: { id: 'west.12', displayName: '西区销售' } };
    pending.resolve(json({ accountId: 'u1', servers: [replacement] }));
    await tick();
    assert.match(content(), /已授权.*西区销售.*west\.12/);
    await clock.advance(minute);
    assert.match(content(), /已过期/);
    assert.doesNotMatch(content(), /已授权|西区销售|华东销售|绑定账号/);
    assert.deepEqual(reads, Array(3).fill([base, 'GET', 'u1', 'no-store']));
    assert.equal(clock.timers.size, 0);
  });
});

test('Long grant dates wait in bounded steps and a conflicting server clock cannot cause a read loop', async () => {
  const clock = grantClock();
  const long = clock.grant(maxTimeout + minute);
  let reads = 0;
  const fetch = async path => {
    if (path !== base) return chatResponse(path, []);
    reads++;
    return json({ accountId: 'u1', servers: [long] });
  };
  await runChatWorkspace(fetch, { url, setup: clock.setup }, async ({ document }) => {
    await clock.advance(maxTimeout);
    assert.equal(reads, 1);
    assert.match(document.body.textContent, /已授权.*华东销售/);
    await clock.advance(minute);
    assert.match(document.body.textContent, /待核对/);
    assert.doesNotMatch(document.body.textContent, /已授权|华东销售|east\.42/);
    assert.equal(clock.timers.size, 0);
    await clock.advance(maxTimeout);
    assert.equal(reads, 2);
  });
});

test('Blur, a changed session and modal close cancel grant timers and discard late expiry reads', async () => {
  const clock = grantClock();
  const pending = Promise.withResolvers();
  const signals = [];
  let owner = 'u1';
  const fetch = async (path, init) => {
    if (path !== base) return chatResponse(path, [], owner);
    signals.push(init.signal);
    if (signals.length === 3) return pending.promise;
    return json({ accountId: owner, servers: [clock.grant(minute)] });
  };
  await runChatWorkspace(fetch, { url, setup: clock.setup }, async ({ window, document }) => {
    window.dispatchEvent(new window.Event('blur'));
    assert.equal(clock.timers.size, 0);
    await clock.advance(minute);
    assert.equal(signals.length, 1);
    window.dispatchEvent(new window.Event('focus'));
    await tick();
    await clock.advance(minute);
    owner = 'u2';
    notify(window);
    assert.ok(signals[2].aborted);
    pending.resolve(json({ accountId: 'u1', servers: [clock.grant(minute)] }));
    await tick();
    assert.doesNotMatch(document.body.textContent, /已授权|华东销售/);
    owner = 'u1';
    notify(window);
    await tick();
    assert.match(document.body.textContent, /华东销售/);
    document.querySelector('.account-modal-container button[aria-label]').click();
    await tick();
    assert.equal(clock.timers.size, 0);
    await clock.advance(minute);
    assert.equal(signals.length, 5);
    assert.equal(document.querySelector('.personal-connections'), null);
  });
});

test('A visible but blurred window clears forms and ignores notifications and delayed reads until focus', async () => {
  const pending = Promise.withResolvers();
  const reads = [];
  const fetch = async (path, init) => {
    if (path === base) {
      reads.push(init.signal);
      if (reads.length === 2) return pending.promise;
    }
    return chatResponse(path, []);
  };
  await runChatWorkspace(fetch, { url, setup }, async ({ window, document }) => {
    await openManualForm(document);
    const secret = document.querySelector('#mcp-secret');
    secret.value = 'discard';
    window.dispatchEvent(new window.Event('blur'));
    assert.equal(secret.value, '');
    assert.equal(document.querySelector('.personal-connection'), null);
    notify(window);
    await tick();
    assert.equal(reads.length, 1);
    window.dispatchEvent(new window.Event('focus'));
    window.dispatchEvent(new window.Event('blur'));
    assert.ok(reads[1].aborted);
    pending.resolve(json({ accountId: 'u1', servers: [server] }));
    await tick();
    assert.equal(document.querySelector('.personal-connection'), null);
    window.dispatchEvent(new window.Event('focus'));
    await tick();
    assert.ok(document.querySelector('.personal-connection'));
    assert.equal(document.querySelector('#mcp-secret'), null);
  });
});

test('An account switch while configuration or final identity is pending cannot restore the old context', async () => {
  for (const late of [false, true]) {
    const cfg = Promise.withResolvers();
    const stale = Promise.withResolvers();
    const history = [];
    let account = 'u1', checks = 0;
    const fetch = async path => {
      if (path === '/api/auth/config') return cfg.promise;
      if (path === '/api/me' && ++checks === 2 && late) return stale.promise;
      return chatResponse(path, history, account);
    };
    await runChatWorkspace(fetch, { url, setup }, async ({ window }) => {
      if (!late) account = 'u2';
      cfg.resolve(json({}));
      await tick();
      if (late) {
        assert.deepEqual(history, []);
        account = 'u2';
        notify(window);
        await tick();
        stale.resolve(json({ id: 'u1', role: 'user' }));
        await tick();
      }
      assert.deepEqual(history, ['first']);
      assert.equal(window.location.search, '?keep=1');
      assert.equal(window.sessionStorage.length, 0);
    });
  }
});

test('Thread restoration survives citation exit and list retry but respects a new draft or a deleted thread', async () => {
  for (const scenario of ['retry', 'citation', 'draft', 'deleted']) {
    const history = [];
    let attempts = 0;
    const fetch = async path => {
      if (path.startsWith('/api/chat?citation=')) return json({ filename: '制度', text: '条款' });
      if (path.startsWith('/api/chat/threads')) {
        if (++attempts === 1) return json({}, 503);
        if (scenario === 'deleted') return json({ threads: threads.slice(0, 1) });
      }
      return chatResponse(path, history);
    };
    const saved = scenario === 'citation' ? 'citation=' + 'b'.repeat(32) + '%3A1' : query;
    await runChatWorkspace(fetch, { url, setup: window => setup(window, saved) }, async ({ document }) => {
      document.querySelector('.account-modal-container button[aria-label]').click();
      await tick();
      if (scenario === 'citation') {
        assert.equal(attempts, 0);
        document.querySelector('.citation-back-btn').click();
        await tick();
      }
      assert.deepEqual(history, []);
      if (scenario === 'draft') document.querySelector('.chat-new-thread-btn').click();
      document.querySelector('.sidebar-retry-btn').click();
      await tick();
      assert.equal(attempts, 2);
      assert.deepEqual(history, scenario === 'draft' ? [] : [scenario === 'deleted' ? 'first' : 'second']);
    });
  }
});

test('A successful manual authorization supersedes the callback failure', async () => {
  let writes = 0;
  const fetch = async path => {
    if (path.endsWith('/connect')) {
      writes++;
      return json({ ok: true });
    }
    if (path === base) return json({ accountId: 'u1', servers: [{ ...server, connected: Boolean(writes) }] });
    return chatResponse(path, []);
  };
  await runChatWorkspace(fetch, { url: url.replace('connected', 'failed'), setup }, async ({ document }) => {
    assert.match(document.body.textContent, /授权未完成/);
    await openManualForm(document);
    document.querySelector('#mcp-secret').value = 'synthetic';
    document.querySelector('.personal-connection button[type=submit]').click();
    await tick();
    assert.match(document.querySelector('.personal-connection').textContent, /已授权/);
    assert.doesNotMatch(document.body.textContent, /授权未完成/);
    assert.equal(writes, 1);
  });
});
