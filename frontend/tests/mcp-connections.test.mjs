import assert from 'node:assert/strict';
import test from 'node:test';
import { baseAuthResponse, json, runChatWorkspace, tick } from './chat-action-helpers.mjs';

const base = '/api/me/mcp';
const server = { id: '11111111-1111-4111-8111-111111111111', revision: 3, name: '协作中心', connected: false, expiresAt: null, oauth: true };
const callback = { url: 'http://127.0.0.1:9090/?mcp=connected' };

test('Only a live OAuth row displays its own complete list-supplied account, independent of callback values', async () => {
  const boundAccount = { id: 'east.42', displayName: '华东销售' };
  const active = { ...server, connected: true, boundAccount };
  const others = [
    { connected: false },
    { connected: false, expiresAt: '2001-01-01T00:00:00Z' },
    { oauth: false },
    { boundAccount: undefined },
    { boundAccount: { id: 'invalid', displayName: {} } },
    { boundAccount: { id: ' ', displayName: '不完整' } },
  ].map((fields, index) => ({ ...active, id: 'other-' + index, ...fields }));
  const fetch = async path => path === base
    ? json({ accountId: 'u1', servers: [active, ...others] })
    : baseAuthResponse(path) || json({}, 404);
  const url = callback.url + '&displayName=forged&boundAccount=forged';
  await runChatWorkspace(fetch, { url }, async ({ document, window }) => {
    const rows = [...document.querySelectorAll('.personal-connection')];
    assert.equal(rows.length, others.length + 1);
    assert.match(rows[0].textContent, /绑定账号.*华东销售.*east\.42/);
    for (const row of rows.slice(1)) assert.doesNotMatch(row.textContent, /绑定账号|华东销售|east\.42|不完整/);
    assert.doesNotMatch(document.body.textContent, /forged/);
    assert.equal(window.sessionStorage.length + window.localStorage.length, 0);
  });
});

test('A failed return keeps the surviving identity until refresh, replacement or disconnect', async () => {
  let boundAccount = { id: 'east.42', displayName: '华东销售' };
  const writes = [];
  const fetch = async (path, init) => {
    if (path === base) return json({ accountId: 'u1', servers: [{ ...server, connected: !!boundAccount, boundAccount }] });
    if (path.endsWith('/revoke')) {
      writes.push(JSON.parse(init.body));
      boundAccount = null;
      return json({ ok: true });
    }
    return baseAuthResponse(path) || json({}, 404);
  };
  const setup = window => window.sessionStorage.setItem('echo.mcp.return', JSON.stringify({
    accountId: 'u1', returnId: 'attempt', expiresAt: Date.now() + 60000, threadId: null, query: '',
  }));
  const url = callback.url.replace('connected', 'failed') + '&mcpReturn=attempt';
  await runChatWorkspace(fetch, { url, setup }, async ({ document, window }) => {
    assert.match(document.body.textContent, /授权未完成.*华东销售.*east\.42/);
    window.dispatchEvent(new window.Event('blur'));
    assert.doesNotMatch(document.body.textContent, /华东销售|east\.42/);
    boundAccount = { id: 'west.12', displayName: '西区销售' };
    window.dispatchEvent(new window.Event('focus'));
    await tick();
    assert.match(document.body.textContent, /西区销售.*west\.12/);
    assert.doesNotMatch(document.body.textContent, /华东销售|east\.42/);
    await click(document, '断开');
    await click(document, '确认断开');
    assert.doesNotMatch(document.body.textContent, /绑定账号|西区销售|west\.12/);
    assert.deepEqual(writes, [{ revision: 3, accountId: 'u1' }]);
  });
});

test('Account A cannot render a B or unowned list even when the session is A again', async () => {
  const owners = ['u2', undefined, 'u1'];
  const reads = [];
  const fetch = async (url, init) => {
    if (url !== base) return baseAuthResponse(url) || json({}, 404);
    reads.push([init.headers['X-Expected-Account-Id'], init.cache]);
    const accountId = owners.shift();
    return json({ accountId, servers: [{ ...server, name: accountId === 'u1' ? '自己的服务' : '其他账号的服务' }] });
  };
  await runChatWorkspace(fetch, callback, async ({ document }) => {
    for (let i = 0; i < 2; i++) {
      assert.doesNotMatch(document.body.textContent, /其他账号的服务/);
      assert.match(document.querySelector('.account-inline-alert').textContent, /所属账号/);
      await click(document, '重新加载');
    }
    assert.match(document.querySelector('.personal-connection').textContent, /自己的服务/);
    assert.deepEqual(reads, Array(3).fill(['u1', 'no-store']));
  });
});

test('Suspension clears secrets synchronously and supersedes delayed reads and OAuth navigation', async () => {
  const lateRead = Promise.withResolvers();
  const lateStart = Promise.withResolvers();
  const signals = [];
  const fetch = async (url, init) => {
    if (url === base) {
      signals.push(init.signal);
      if (signals.length === 2) return lateRead.promise;
      return json({ accountId: 'u1', servers: [server] });
    }
    if (url.endsWith('/oauth')) return lateStart.promise;
    return baseAuthResponse(url) || json({}, 404);
  };
  await runChatWorkspace(fetch, callback, async ({ window, document }) => {
    const destinations = [];
    window.__echoNavigate = url => destinations.push(url);
    await click(document, '使用令牌');
    const secret = document.querySelector('#mcp-secret');
    secret.value = 'discard';
    window.dispatchEvent(new window.Event('pagehide'));
    assert.equal(secret.value, '');
    assert.equal(document.querySelector('.personal-connection'), null);
    window.dispatchEvent(new window.PageTransitionEvent('pageshow', { persisted: true }));
    window.dispatchEvent(new window.Event('focus'));
    assert.ok(signals[1].aborted);
    lateRead.resolve(json({ accountId: 'u1', servers: [{ ...server, name: '过时数据' }] }));
    await tick();
    assert.doesNotMatch(document.body.textContent, /过时数据/);
    await click(document, '去授权');
    assert.equal(document.querySelector('#mcp-secret'), null);
    assert.match(document.querySelector('.personal-connections').textContent, /正在更新授权/);
    Object.defineProperty(document, 'visibilityState', { value: 'hidden' });
    document.dispatchEvent(new window.Event('visibilitychange'));
    lateStart.resolve(json({ authorizationUrl: 'https://auth.example.org/start', returnId: 'stale' }));
    await tick();
    assert.deepEqual(destinations, []);
    assert.equal(window.sessionStorage.length, 0);
    assert.equal(document.querySelector('.personal-connection'), null);
  });
});

async function click(document, label) {
  const target = [...document.querySelectorAll('button,.account-dropdown-item')].find(node => node.textContent.trim() === label);
  assert.ok(target, label);
  target.click();
  await tick();
}

test('Only the matching attempt restores an accessible thread and allowlisted navigation on first load', async () => {
  const approval = 'TRD-' + 'a'.repeat(32);
  const returnId = 'nonsecret-attempt';
  const url = callback.url + '&mcpReturn=' + returnId + '&keep=1';
  const threads = ['first', 'second'].map(id => ({ id, title: id, status: 'completed', updatedAt: null, pinned: false, requestId: null }));
  const history = [];
  const fetch = async path => {
    if (path === base) return json({ accountId: 'u1', servers: [server] });
    if (path.endsWith('/oauth')) return json({ returnId, authorizationUrl: 'https://auth.example.org/?state=private' });
    if (path.startsWith('/api/chat/history')) {
      history.push(new URL(path, url).searchParams.get('threadId'));
      return json({ history: [], requests: [] });
    }
    return baseAuthResponse(path, { threads }) || json({}, 404);
  };
  let key, record;
  const start = callback.url + '&approval=' + approval + '&code=private&next=https://untrusted.example/#thread=second';
  await runChatWorkspace(fetch, { url: start }, async ({ window, document }) => {
    const destinations = [];
    window.__echoNavigate = url => destinations.push(url);
    await click(document, '去授权');
    assert.deepEqual(destinations, ['https://auth.example.org/?state=private']);
    assert.equal(document.querySelector('#mcp-secret'), null);
    key = window.sessionStorage.key(0);
    record = JSON.parse(window.sessionStorage.getItem(key));
    assert.deepEqual(record, { accountId: 'u1', threadId: 'second', query: 'approval=' + approval, returnId, expiresAt: record.expiresAt });
    assert.ok(record.expiresAt > Date.now() && record.expiresAt <= Date.now() + 300000);
  });
  async function check(saved, expected, target = url) {
    history.length = 0;
    const setup = window => {
      if (saved) window.sessionStorage.setItem(key, JSON.stringify(saved));
      else Object.defineProperty(window, 'sessionStorage', { get() { throw Error('unavailable'); } });
    };
    await runChatWorkspace(fetch, { url: target, setup }, async ({ window, document }) => {
      assert.deepEqual(history, [expected]);
      assert.equal(window.location.hash, '#thread=' + expected);
      assert.equal(window.location.search, expected === 'second' ? '?keep=1&approval=' + approval : '?keep=1');
      if (saved) assert.equal(window.sessionStorage.length, 0);
      if (target.includes('failed')) assert.match(document.querySelector('.account-inline-alert').textContent, /授权未完成/);
      assert.ok(document.querySelector('.personal-connection'));
    });
  }
  await check(record, 'second');
  await check(record, 'second', url.replace('connected', 'failed'));
  for (const patch of [{ accountId: 'foreign' }, { returnId: 'other' }, { expiresAt: 1 }, { query: 'next=evil' }]) {
    await check({ ...record, ...patch }, 'first');
  }
  await check(null, 'first');
  threads.pop();
  await check({ ...record, query: '' }, 'first');
});

test('Personal grant uses current revision, optional expiry and server state without storing credentials', async () => {
  const calls = [];
  let connected = false;
  const fetch = async (url, init) => {
    if (url === base) return json({ accountId: 'u1', servers: [{ ...server, connected }] });
    if (url.startsWith(base + '/')) {
      calls.push([url, init.method, JSON.parse(init.body)]);
      connected = url.endsWith('/connect');
      return json({ ok: true });
    }
    return baseAuthResponse(url) || json({}, 404);
  };
  await runChatWorkspace(fetch, {}, async ({ window, document }) => {
    document.querySelector('.chat-account-trigger').click();
    await tick();
    assert.equal([...document.querySelectorAll('.account-dropdown-item')].filter(item => item.textContent === '授权列表').length, 1);
    await click(document, '授权列表');
    assert.equal(document.querySelector('.account-modal-title').textContent, '授权列表');
    await click(document, '使用令牌');
    assert.equal(document.activeElement.id, 'mcp-secret');
    await click(document, '取消');
    assert.equal(document.activeElement.textContent, '使用令牌');
    await click(document, '使用令牌');
    const token = document.querySelector('#mcp-secret');
    token.value = 'synthetic-personal';
    const expiry = '2099-04-25T17:30';
    document.querySelector('#mcp-expiry').value = expiry;
    await click(document, '确认授权');
    assert.equal(token.value, '');
    assert.equal(window.localStorage.length + window.sessionStorage.length, 0);
    assert.match(document.querySelector('.personal-connection').textContent, /已授权/);
    await click(document, '断开');
    await click(document, '确认断开');
    assert.match(document.querySelector('.personal-connection').textContent, /未授权/);
    assert.deepEqual(calls, [
      [`${base}/${server.id}/connect`, 'POST', { accountId: 'u1', revision: 3, secret: 'synthetic-personal', expiresAt: new Date(expiry).toISOString() }],
      [`${base}/${server.id}/revoke`, 'POST', { accountId: 'u1', revision: 3 }],
    ]);
  });
});

test('Callback reloads actual status, supports retry and only navigates to a valid OAuth endpoint', async () => {
  let attempts = 0;
  const requests = [];
  const fetch = async (url, init) => {
    if (url === base) {
      if (++attempts === 1) return json({}, 503);
      return json({ accountId: 'u1', servers: [{ ...server, expiresAt: '2000-01-01T12:00:00Z' }] });
    }
    if (url.endsWith('/oauth')) {
      requests.push(JSON.parse(init.body));
      return json({ authorizationUrl: requests.length === 1 ? 'javascript:bad()' : 'https://auth.example.org/start' });
    }
    return baseAuthResponse(url) || json({}, 404);
  };
  await runChatWorkspace(fetch, callback, async ({ window, document }) => {
    const destinations = [];
    window.__echoNavigate = url => destinations.push(url);
    assert.equal(window.location.search, '');
    await click(document, '重新加载');
    assert.match(document.querySelector('.personal-connection').textContent, /已过期/);
    await click(document, '重新授权');
    await click(document, '前往服务授权');
    assert.deepEqual(destinations, []);
    await click(document, '重新加载');
    await click(document, '重新授权');
    await click(document, '前往服务授权');
    assert.deepEqual(destinations, ['https://auth.example.org/start']);
    assert.deepEqual(requests, [{ accountId: 'u1', revision: 3 }, { accountId: 'u1', revision: 3 }]);
  });
});

test('An OAuth response after an account change cannot navigate or reveal the previous token', async () => {
  const pending = Promise.withResolvers();
  let account = 'original';
  const fetch = async url => {
    if (url === '/api/me') return json({ id: account, role: 'user' });
    if (url === base) return json({ accountId: account, servers: [{ ...server, connected: true }] });
    if (url.endsWith('/oauth')) return pending.promise;
    return baseAuthResponse(url) || json({}, 404);
  };
  await runChatWorkspace(fetch, callback, async ({ window, document }) => {
    const destinations = [];
    window.__echoNavigate = url => destinations.push(url);
    await click(document, '重新授权');
    const field = document.querySelector('#mcp-secret');
    field.value = 'discard';
    await click(document, '前往服务授权');
    assert.equal(field.value, '');
    account = 'other';
    pending.resolve(json({ authorizationUrl: 'https://auth.example.org/start' }));
    await tick();
    assert.deepEqual(destinations, []);
    assert.match(document.querySelector('.account-inline-alert').textContent, /登录账号已变化/);
  });
});

test('Stale personal grant requires fresh list and never resubmits credentials on retry', async () => {
  let writes = 0;
  const fetch = async url => {
    if (url === base) return writes ? json({}, 403) : json({ accountId: 'u1', servers: [server] });
    if (url.endsWith('/connect')) {
      writes++;
      return json({ message: 'synthetic-secret' }, 409);
    }
    return baseAuthResponse(url) || json({}, 404);
  };
  await runChatWorkspace(fetch, callback, async ({ document }) => {
    await click(document, '使用令牌');
    document.querySelector('#mcp-secret').value = 'synthetic-secret';
    await click(document, '确认授权');
    assert.match(document.body.textContent, /服务配置已更新/);
    assert.doesNotMatch(document.body.textContent, /synthetic-secret/);
    await click(document, '重新加载');
    assert.match(document.body.textContent, /无权查看/);
    assert.equal(document.querySelector('.personal-connection'), null);
    assert.equal(writes, 1);
  });
});

test('An open form stays bound to the original chat account after a cross-tab session switch', async () => {
  let current = 'original';
  const submissions = [];
  const fetch = async (url, init) => {
    if (url === '/api/me') return json({ id: current, role: 'user', email: current + '@example.test' });
    if (url === base) return json({ accountId: current, servers: [server] });
    if (url.endsWith('/connect')) {
      const body = JSON.parse(init.body);
      submissions.push(body.accountId);
      return body.accountId === current ? json({ ok: true }) : json({}, 409);
    }
    return baseAuthResponse(url) || json({}, 404);
  };
  await runChatWorkspace(fetch, callback, async ({ document }) => {
    await click(document, '使用令牌');
    document.querySelector('#mcp-secret').value = 'synthetic-personal';
    current = 'another';
    await click(document, '确认授权');
    assert.deepEqual(submissions, ['original']);
    assert.match(document.querySelector('.account-inline-alert').textContent, /账号/);
    assert.equal(document.querySelector('#mcp-secret'), null);
    await click(document, '重新加载');
    assert.match(document.querySelector('.account-inline-alert').textContent, /核对授权列表所属账号/);
    assert.equal(document.querySelector('.personal-connection'), null);
    assert.deepEqual(submissions, ['original']);
  });
});

test('Mixed grants are ordered by status and replacement targets only the chosen service', async () => {
  const expiresAt = '2099-01-01T00:00:00Z';
  const active = { ...server, id: 'a', name: '库存查询', connected: true, expiresAt, oauth: false, revision: 8 };
  const expired = { ...server, id: 'b', name: '会议预订', expiresAt: '2001-01-01T00:00:00Z' };
  const writes = [];
  const fetch = async (url, init) => {
    if (url === base) return json({ accountId: 'u1', servers: [server, expired, active] });
    if (init?.method === 'POST') {
      writes.push([url, JSON.parse(init.body)]);
      if (url === base + '/b/connect') Object.assign(expired, { connected: true, expiresAt: null });
      return json({ ok: true });
    }
    return baseAuthResponse(url) || json({}, 404);
  };
  await runChatWorkspace(fetch, callback, async ({ document }) => {
    const rows = () => [...document.querySelectorAll('.personal-connection')];
    assert.deepEqual(rows().map(node => node.getAttribute('aria-label')), [active.name, expired.name, server.name]);
    assert.match(rows()[0].textContent, /已授权.*2099.*到期/);
    assert.match(rows()[1].textContent, /已过期.*2001.*到期/);
    assert.doesNotMatch(rows()[2].textContent, /断开|到期/);
    assert.match(document.querySelector('.account-modal-body').textContent, /每次写入需单独确认/);
    await click(rows()[0], '重新授权');
    assert.doesNotMatch(rows()[0].textContent, /前往服务授权/);
    assert.match(rows()[0].textContent, /替换/);
    const field = document.querySelector('#mcp-secret');
    field.value = 'discard';
    await click(document, '取消');
    assert.equal(field.value, '');
    assert.deepEqual(writes, []);
    await click(rows()[0], '重新授权');
    document.querySelector('#mcp-secret').value = 'first';
    await click(document, '确认授权');
    await click(rows()[1], '重新授权');
    assert.match(rows()[0].textContent, /前往服务授权/);
    document.querySelector('#mcp-secret').value = 'second';
    await click(document, '确认授权');
    assert.match(rows()[0].textContent, /会议预订已授权/);
    assert.match(rows()[1].textContent, /库存查询已授权/);
    assert.match(rows()[2].textContent, /协作中心未授权/);
    assert.deepEqual(writes, [
      [base + '/a/connect', { accountId: 'u1', revision: 8, secret: 'first' }],
      [base + '/b/connect', { accountId: 'u1', revision: 3, secret: 'second' }],
    ]);
  });
});

test('Expired disconnect is cancellable and missing acknowledgement prompts a read-only retry', async () => {
  const writes = [];
  const fetch = async (url, init) => {
    if (url === base) return json({ accountId: 'u1', servers: [{ ...server, expiresAt: '2000-01-01T00:00:00Z' }] });
    if (init?.method === 'POST') {
      writes.push([url, JSON.parse(init.body)]);
      return json({});
    }
    return baseAuthResponse(url) || json({}, 404);
  };
  await runChatWorkspace(fetch, callback, async ({ document }) => {
    await click(document, '断开');
    assert.match(document.querySelector('.personal-connection').textContent, /仅移除回声中的授权.*签发方/);
    assert.equal(document.activeElement.textContent, '取消');
    await click(document, '取消');
    assert.equal(document.activeElement.textContent, '断开');
    assert.deepEqual(writes, []);
    await click(document, '断开');
    await click(document, '确认断开');
    assert.match(document.querySelector('.account-inline-alert').textContent, /无法确认操作结果/);
    await click(document, '重新加载');
    assert.match(document.querySelector('.personal-connection').textContent, /已过期/);
    assert.deepEqual(writes, [[base + '/' + server.id + '/revoke', { accountId: 'u1', revision: 3 }]]);
  });
});

test('Temporary users cannot open personal authorizations through the menu or callback', async () => {
  const calls = [];
  const fetch = async url => {
    if (url === '/api/me') {
      const temporaryAccess = { id: 'pass', role: 'user', name: '访客', expiresAt: '2099-01-01T00:00:00Z' };
      return json({ id: 'guest', role: 'user', temporaryAccess });
    }
    if (url.startsWith(base)) calls.push(url);
    return baseAuthResponse(url) || json({}, 404);
  };
  await runChatWorkspace(fetch, callback, async ({ document }) => {
    document.querySelector('.chat-account-trigger').click();
    await tick();
    const menu = document.querySelector('.account-dropdown-root').textContent;
    assert.match(menu, /临时访客/);
    assert.doesNotMatch(menu, /授权列表|外部服务/);
    assert.equal(document.querySelector('.account-modal-title'), null);
    assert.deepEqual(calls, []);
  });
});

test('A failed callback retry is aborted on close and cannot replace a later empty list', async () => {
  const delayed = Promise.withResolvers();
  let signal;
  const fetch = async (url, init) => {
    if (url === base) {
      if (signal) return json({ accountId: 'u1', servers: [] });
      signal = init.signal;
      return delayed.promise;
    }
    return baseAuthResponse(url) || json({}, 404);
  };
  await runChatWorkspace(fetch, { url: callback.url.replace('connected', 'failed') }, async ({ document }) => {
    await click(document, '重新加载');
    assert.match(document.querySelector('.account-modal-body').textContent, /正在加载授权列表/);
    document.querySelector('.account-modal-container button[aria-label]').click();
    await tick();
    assert.ok(signal.aborted);
    document.querySelector('.chat-account-trigger').click();
    await tick();
    await click(document, '授权列表');
    delayed.resolve(json({ accountId: 'u1', servers: [server] }));
    await tick();
    assert.match(document.querySelector('.account-modal-body').textContent, /暂无可授权的服务/);
    assert.equal(document.querySelector('.personal-connection'), null);
  });
});

test('Failed OAuth callback clears its marker, shows safe feedback and retries only the list', async () => {
  const requests = [];
  const fetch = async (url, init) => {
    if (url.startsWith(base)) {
      requests.push([url, init?.method || 'GET']);
      return json({ accountId: 'u1', servers: [server] });
    }
    if (url.startsWith('/api/chat/history')) return json({ history: [], requests: [] });
    const threads = [{ id: 't1', title: '原对话', status: 'completed', updatedAt: '2026-12-26T10:00:00Z', pinned: false, requestId: 'r1' }];
    return baseAuthResponse(url, { threads }) || json({}, 404);
  };
  const url = 'http://127.0.0.1:9090/?mcp=failed&other=keep#thread=t1';
  await runChatWorkspace(fetch, { url }, async ({ window, document }) => {
    assert.equal(window.location.search, '?other=keep');
    assert.equal(window.location.hash, '#thread=t1');
    assert.match(document.querySelector('.account-inline-alert').textContent, /授权未完成/);
    assert.deepEqual(requests, []);
    await click(document, '重新加载');
    assert.equal(document.querySelector('.account-inline-alert'), null);
    assert.match(document.querySelector('.personal-connection').textContent, /未授权/);
    assert.deepEqual(requests, [[base, 'GET']]);
  });
});

test('Same-name grants retain distinct IDs and accessible names through selection and confirmation', async () => {
  const first = { ...server, connected: true };
  const second = { ...first, id: '11111111-1111-4111-8111-111111111112' };
  const unique = { ...first, id: 'other-id', name: '库存' };
  const writes = [];
  const fetch = async url => {
    if (url === base) return json({ accountId: 'u1', servers: [first, second, unique] });
    if (url.startsWith(base + '/')) {
      writes.push(url);
      return json({ ok: true });
    }
    return baseAuthResponse(url) || json({}, 404);
  };
  await runChatWorkspace(fetch, callback, async ({ document }) => {
    function row(item) {
      const region = document.querySelector(`.personal-connection[aria-label="${item.name} ${item.id}"]`);
      assert.ok(region?.textContent.includes(item.id));
      return region;
    }
    const single = document.querySelector('.personal-connection[aria-label="库存"]');
    assert.doesNotMatch(single.textContent, /other-id/);
    for (const item of [first, second]) {
      for (const button of row(item).querySelectorAll('button')) assert.ok(button.getAttribute('aria-label').includes(item.id));
    }
    await click(row(first), '重新授权');
    assert.ok(row(first).querySelector('#mcp-secret'));
    await click(document, '取消');
    await click(row(second), '断开');
    await click(row(second), '确认断开');
    assert.deepEqual(writes, [`${base}/${second.id}/revoke`]);
  });
});

test('Rejected local expiry clears typed credentials even on repeated attempts without posting', async () => {
  const writes = [];
  const fetch = async (url, init) => {
    if (init?.method === 'POST') writes.push(url);
    if (url === base) return json({ accountId: 'u1', servers: [server] });
    return baseAuthResponse(url) || json({}, 404);
  };
  await runChatWorkspace(fetch, callback, async ({ document, window }) => {
    await click(document, '使用令牌');
    function type(field, value) {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(field, value);
      field.dispatchEvent(new window.Event('input', { bubbles: true }));
    }
    type(document.querySelector('#mcp-expiry'), '2000-01-01T12:00');
    for (const value of ['first-secret', 'second-secret']) {
      const field = document.querySelector('#mcp-secret');
      type(field, value);
      await click(document, '确认授权');
      assert.match(document.querySelector('.account-inline-alert').textContent, /将来的到期时间/);
      assert.equal(field.value, '');
      assert.equal(document.querySelector('#mcp-secret').value, '');
    }
    assert.deepEqual(writes, []);
  });
});

test('Grant 401 preserves temporary session routing without reflecting untrusted details', async () => {
  for (const code of ['TEMPORARY_SESSION_EXPIRED', 'UNRECOGNIZED']) {
    const fetch = async url => {
      if (url === base) return json({ accountId: 'u1', servers: [server] });
      if (url.endsWith('/connect')) return json({ code, message: 'raw-secret' }, 401);
      return baseAuthResponse(url) || json({}, 404);
    };
    await runChatWorkspace(fetch, callback, async ({ document }) => {
      await click(document, '使用令牌');
      document.querySelector('#mcp-secret').value = 'raw-secret';
      await click(document, '确认授权');
      assert.equal(document.querySelector('#login').hidden, false);
      assert.equal(document.querySelector('#auth-pass-code').closest('.login-field').hidden, code === 'UNRECOGNIZED');
      assert.match(document.querySelector('#login-error').textContent, /过期/);
      assert.doesNotMatch(document.body.textContent, /raw-secret|UNRECOGNIZED/);
    });
  }
});

test('Invalid grant lists, service failure and network loss have distinct safe feedback and read-only retry', async () => {
  const reads = [];
  const responses = [
    json({ accountId: 'u1', servers: [server, { ...server, name: 'raw-detail' }] }),
    json({ accountId: 'u1', servers: [{ ...server, connected: 'raw-detail' }] }),
    new Response('raw-detail'),
    json({ message: 'raw-detail' }, 503),
    null,
    json({ accountId: 'u1', servers: [server] }),
  ];
  const fetch = async (url, init) => {
    if (url !== base) return baseAuthResponse(url) || json({}, 404);
    reads.push(init?.method || 'GET');
    const response = responses.shift();
    if (!response) throw Error('raw-detail');
    return response;
  };
  await runChatWorkspace(fetch, callback, async ({ document }) => {
    for (const message of [/格式异常/, /格式异常/, /格式异常/, /无法加载授权列表/, /网络连接中断/]) {
      assert.match(document.querySelector('.account-inline-alert').textContent, message);
      assert.doesNotMatch(document.body.textContent, /raw-detail/);
      assert.equal(document.querySelector('.personal-connection'), null);
      await click(document, '重新加载');
    }
    assert.ok(document.querySelector('.personal-connection'));
    assert.deepEqual(reads, Array(6).fill('GET'));
  });
});

test('Personal grant reload distinguishes 503 MCP_OAUTH_RETRY from rejected credentials and generic 503 and recovers on retry', async () => {
  const reads = [];
  const responses = [
    json({ message: 'raw-oauth-detail', code: 'MCP_OAUTH_RETRY', retryable: true }, 503),
    json({ accountId: 'u1', servers: [{ ...server, connected: true, expiresAt: '2099-01-01T00:00:00Z' }] }),
    json({ accountId: 'u1', servers: [{ ...server, connected: false, expiresAt: '2000-01-01T00:00:00Z' }] }),
    json({ message: 'raw-generic-503' }, 503),
  ];
  const fetch = async (url, init) => {
    if (url !== base) return baseAuthResponse(url) || json({}, 404);
    reads.push(init?.method || 'GET');
    return responses.shift();
  };
  await runChatWorkspace(fetch, callback, async ({ document }) => {
    const alert = () => document.querySelector('.account-inline-alert')?.textContent || '';
    assert.match(alert(), /自动续期未完成/);
    assert.doesNotMatch(alert(), /无法加载授权列表|已失效|raw-oauth-detail/);
    assert.equal(document.querySelector('.personal-connection'), null);

    await click(document, '重新加载');
    assert.equal(document.querySelector('.account-inline-alert'), null);
    assert.match(document.querySelector('.personal-connection').textContent, /已授权/);

    await click(document, '刷新列表');
    assert.match(document.querySelector('.personal-connection').textContent, /已过期.*个人授权已失效/);

    await click(document, '刷新列表');
    assert.match(alert(), /无法加载授权列表/);
    assert.doesNotMatch(alert(), /自动续期|raw-generic-503/);
    assert.deepEqual(reads, Array(4).fill('GET'));
  });
});
