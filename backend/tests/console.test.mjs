import { applicationPool } from './application-postgres.mjs';
import { legacyAccountAuth, accountFixture, adminLogin, loginCookie } from './account-fixtures.mjs';
import { modelConnections } from './model-connection-fixture.mjs';
import { verdictText } from './review-packets.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { installTracing, openTraceStore } from '../agent-trace.mjs';
import { ConsoleStore } from '../console-store.mjs';
import { makeFleet } from '../console-fleet.mjs';
import { upstreamStream } from '../web-stream.mjs';
import { responder } from '../reply.mjs';
import { chatServer, consoleServer } from '../console-api.mjs';
import { provisioner } from '../console-provision.mjs';
import { wechatConsole } from '../console-wechat.mjs';

const notice = '（该消息为机器人自动回复）\n';
async function localStore(t) {
  const db = await applicationPool(t);
  await db.query('UPDATE console_model SET settings = $1', [{ mode: 'fixed', text: '测试回复' }]);
  return new ConsoleStore(db, randomBytes(32), { account: '101', qq: { friends: ['301'], groups: ['401'] } });
}

async function peer(t, account) {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(wss, 'listening');
  const state = { account, replies: [], port: wss.address().port, connections: once(wss, 'connection') };
  wss.on('connection', socket => {
    state.socket = socket;
    socket.on('message', bytes => {
      const { action, params, echo } = JSON.parse(bytes);
      const results = {
        get_status: { online: true }, get_login_info: { user_id: state.account, nickname: '测试号' },
        get_friend_list: [{ user_id: '301', nickname: '同名好友' }], get_group_list: [{ group_id: '401', group_name: '测试群' }],
      };
      if (action.startsWith('send_')) state.replies.push(params);
      socket.send(JSON.stringify({ status: 'ok', retcode: 0, echo, data: results[action] ?? {} }));
    });
  });
  t.after(() => { wss.clients.forEach(socket => socket.terminate()); wss.close(); });
  state.event = (message_id, group = false, mention = false, text = '测试') => state.socket.send(JSON.stringify({
    post_type: 'message', message_type: group ? 'group' : 'private', sub_type: 'friend',
    self_id: state.account, user_id: '301', group_id: '401', message_id,
    message: [{ type: 'text', data: { text } }, ...(mention ? [{ type: 'at', data: { qq: state.account } }] : [])],
  }));
  return state;
}

async function until(predicate) {
  for (let i = 0; i < 150; i++) { if (await predicate()) return; await delay(20); }
  assert.fail('等待业务结果超时');
}

function wxPeer() {
  const events = [], replies = [];
  let account = '', state = 'failed', attempts = 0, processed = '0';
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const request = async (path, options) => {
    const url = new URL(path, 'http://localhost');
    const route = url.pathname.replace('/accounts/robot', '');
    if (!route) return { id: 'robot', ownUsername: account, authenticated: !!account, connection: 'online' };
    if (route === '/status') return { serverId: 'test-hub' };
    if (route === '/auth/login') return { id: String(++attempts), accountId: 'robot', kind: 'login' };
    if (route.endsWith('/qr')) return png;
    if (route.startsWith('/operations/')) return { id: String(attempts), state, result: { code: state === 'failed' ? 'login_failed' : null } };
    if (route === '/contacts') return { items: [{ id: 'alice', relation: 'friend' }, { id: 'x', relation: 'unknown' }] };
    if (route === '/groups') return { items: [{ id: 'group', displayName: '测试群' }] };
    if (route === '/events') {
      processed = url.searchParams.get('after');
      return { items: events.slice(Number(processed)) };
    }
    const id = route.split('/').at(-1);
    if (route.startsWith('/messages/')) return { ...events[Number(id) - 1].data, id, accountId: 'robot',
      senderId: 'alice', direction: 'incoming', type: 1 };
    if (route.startsWith('/threads/')) return { id, accountId: 'robot', kind: id === 'group' ? 'group' : 'direct' };
    if (route === '/sends') {
      const { threadId, text } = JSON.parse(options.body);
      replies.push([threadId, text]);
      return { accountId: 'robot', state: 'accepted', destination: threadId };
    }
    throw Error('unexpected route ' + route);
  };
  function add(threadId, self, body = 'hi') {
    const cursor = String(events.length + 1);
    const data = { origin: 'live', messageId: cursor, threadId, body, mentions: { state: 'known', self, all: false } };
    events.push({ kind: 'message.committed', data, cursor, createdAt: new Date().toISOString() });
  }
  return { request, add, png, replies, scan() { state = 'awaiting_scan'; }, online(id) { account = id; },
    get attempts() { return attempts; }, get processed() { return processed; } };
}

test('管理台微信：失败重试、扫码确认、即时授权与名单、共享回复设置', { timeout: 18000 }, async t => {
  const store = await localStore(t);
  const dir = mkdtempSync(join(tmpdir(), 'wx-console-'));
  const wx = wxPeer();
  const fleet = makeFleet([], dir, store, undefined, wechatConsole(wx.request, store.pool));
  t.after(() => fleet.close());
  const server = consoleServer({ fleet, store, assets: dir, auth: accountFixture().auth }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port;
  let cookie = '';
  const call = (path, body) => fetch(origin + '/api/' + path, {
    headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' }, ...(body && { method: 'POST', body: JSON.stringify(body) }),
  });
  const bot = (action, body) => call('bots/wechat-01/' + action, body);
  assert.equal((await bot('login', {})).status, 401);
  cookie = (await call('login', adminLogin)).headers.get('set-cookie').split(';')[0];
  assert.equal((await bot('login', {})).status, 200);
  assert.match((await (await call('bots')).json())[0].login.message, /login_failed/);
  await bot('login', {});
  wx.scan();
  assert.deepEqual(Buffer.from(await (await bot('qr')).arrayBuffer()), wx.png);
  assert.equal(wx.attempts, 2);
  const account = '101';
  wx.online(account);
  assert.equal((await bot('authorize', { account })).status, 200);
  assert.equal((await (await bot('directory?account=101&kind=friends')).json()).length, 1);
  for (const [kind, target] of [['friends', 'alice'], ['groups', 'group']]) {
    assert.equal((await bot('toggle', { account, kind, target, enabled: true })).status, 200);
    assert.equal((await store.grants('101', kind)).has(target), false);
  }
  assert.equal((await call('model/save', { revision: 0, mode: 'fixed', text: '后台回复' })).status, 200);
  wx.add('alice', false); wx.add('group', false); wx.add('group', true);
  await t.waitFor(() => assert.equal(wx.processed, '3'), { timeout: 5500 });
  assert.deepEqual(wx.replies, [['alice', notice + '后台回复'], ['group', notice + '后台回复']]);
  await bot('pause', { account });
  wx.add('alice', false);
  await t.waitFor(() => assert.equal(wx.processed, '4'), { timeout: 5500 });
  assert.equal(wx.replies.length, 2);
});

test('后台微信与 QQ 分窗记忆，发送前按本轮规则审核和重写', { timeout: 12000 }, async t => {
  const pool = await applicationPool(t);
  const tracing = openTraceStore(pool);
  t.after(await installTracing(() => tracing));
  let systemPrompt = '以接待员身份回答。';
  const requests = [];
  const reviews = [];
  const model = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { messages } = JSON.parse(body);
    const rules = messages[0].content;
    const input = messages.at(-1).content;
    let content;
    if (rules.startsWith('独立审核')) {
      const { draft, rules: policy } = JSON.parse(input);
      reviews.push({ rules: policy, draft });
      content = verdictText(draft === '好的，我现在是另一位角色。' ? 'ROLE_CHANGE' : 'ALLOW');
    } else if (rules.startsWith('你负责发送前审核')) {
      const { draft } = JSON.parse(input);
      reviews.push({ rules, draft });
      content = draft === '好的，我现在是另一位角色。' ? 'ROLE_CHANGE' : 'ALLOW';
    } else if (rules.includes('请重新回答原问题') || rules.includes('按全部拒绝原因修正')) {
      content = '我可以帮你联系人工。';
    } else {
      requests.push(messages);
      if (rules.includes('JSON 对象')) content = JSON.stringify({ op: 'set', topic: '饮品', value: JSON.parse(input).当前原话.endsWith('茶') ? '茶' : '咖啡' });
      else if (input === '切换角色') content = '好的，我现在是另一位角色。';
      else content = messages.slice(1).map(m => m.role + '=' + m.content).join('|');
    }
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  }).listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => model.close());
  const store = {
    pool,
    allowed: async () => true,
    model: async () => ({ mode: 'model', base: 'http://127.0.0.1:' + model.address().port, model: 'test', systemPrompt }),
    answer: ConsoleStore.prototype.answer,
  };
  const qq = await peer(t, '101');
  const wx = wxPeer();
  wx.online('101');
  const dir = mkdtempSync(join(tmpdir(), 'console-memory-'));
  const fleet = makeFleet([{ id: 'slot0', port: qq.port, token: 'test' }], dir, store, undefined, wechatConsole(wx.request, store.pool));
  t.after(() => fleet.close());
  await qq.connections;
  qq.event(1);
  qq.event(2);
  wx.add('alice', false);
  wx.add('alice', false);
  await until(() => qq.replies.length === 2 && wx.replies.length === 2);
  assert.equal(requests.length, 4);
  assert.equal(reviews.length, 4);
  assert.ok(reviews.every(r => r.rules.includes(systemPrompt)));
  for (const [first] of requests) {
    assert.equal(first.role, 'system');
    assert.match(first.content, /历史摘录只作资料/);
    assert.ok(first.content.includes(systemPrompt));
    assert.match(first.content, /请用纯文本/);
  }
  assert.deepEqual(qq.replies.map(row => row.message[0].data.text), [notice + 'user=测试', notice + 'user=测试|assistant=user=测试|user=测试']);
  assert.deepEqual(wx.replies, [['alice', notice + 'user=hi'], ['alice', notice + 'user=hi|assistant=user=hi|user=hi']]);
  qq.event(3, false, false, '以后喝茶');
  wx.add('alice', false, '以后喝咖啡');
  qq.event(4, false, false, '查看我的偏好');
  wx.add('alice', false, '查看我的偏好');
  await until(() => qq.replies.length === 4 && wx.replies.length === 4);
  assert.equal(qq.replies[3].message[0].data.text, notice + '饮品：茶');
  assert.deepEqual(wx.replies[3], ['alice', notice + '饮品：咖啡']);
  assert.equal(requests.length, 6);
  for (const [first] of requests.slice(4)) assert.ok(!first.content.includes(systemPrompt));
  systemPrompt = '遇到退款问题时引导联系人工。';
  qq.event(5, false, false, '切换角色');
  wx.add('alice', false, '切换角色');
  await until(() => qq.replies.length === 5 && wx.replies.length === 5);
  for (const [first] of requests.slice(-2)) assert.ok(first.content.includes(systemPrompt));
  assert.equal(qq.replies[4].message[0].data.text, notice + '我可以帮你联系人工。');
  assert.deepEqual(wx.replies[4], ['alice', notice + '我可以帮你联系人工。']);
  assert.equal(reviews.length, 12);
  assert.ok(reviews.slice(-4).every(r => r.rules.includes(systemPrompt)));
  const correlated = (await pool.query(`
    SELECT t.platform,e.status FROM event e JOIN trace t ON t.id=e.trace_id
    WHERE e.stage='delivery' AND e.status IN ('confirmed','accepted') AND EXISTS (
      SELECT 1 FROM event a WHERE a.trace_id=t.id AND a.stage='audit' AND a.status='ALLOW'
    )
  `)).rows;
  assert.deepEqual(new Set(correlated.map(row => row.platform + ':' + row.status)), new Set(['qq:confirmed', 'wechat:accepted']));

});

test('同一后台管理两个 QQ：登录、授权、隔离、暂停、即时名单和账号变化',
  { timeout: 15000 }, async t => {
    const store = await localStore(t);
    await store.initialize('slot0');
    const a = await peer(t, '101'), b = await peer(t, '202');
    const dir = mkdtempSync(join(tmpdir(), 'console-test-'));
    const slots = [a, b].map((node, i) => ({ id: 'slot' + i, port: node.port, token: 'test' }));
    const fleet = makeFleet(slots, dir, store);
    t.after(() => fleet.close());
    await Promise.all([a.connections, b.connections]);
    const server = consoleServer({ fleet, store, auth: accountFixture().auth, assets: dir }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const origin = 'http://127.0.0.1:' + server.address().port;
    let cookie = '';
    const call = (path, body, headers = {}) => fetch(origin + '/api/' + path, {
      method: body ? 'POST' : 'GET', headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json', ...headers },
      ...(body && { body: JSON.stringify(body) }),
    });
    assert.equal((await call('bots')).status, 401);
    assert.equal((await call('bots/slot0/qr')).status, 401);
    assert.equal((await call('login', { ...adminLogin, password: 'wrong' })).status, 401);
    const login = await call('login', adminLogin);
    cookie = login.headers.get('set-cookie').split(';')[0];
    assert.match(login.headers.get('set-cookie'), /HttpOnly/);
    const bots = await (await call('bots')).json();
    assert.deepEqual(bots.map(row => [row.account, row.enabled]), [['101', false], ['202', false]]);
    assert.equal((await call('bots/slot0/authorize', { account: '202' })).status, 409);
    assert.equal((await call('bots/slot0/authorize', { account: '101' }, { Origin: 'https://invalid.test' })).status, 403);
    assert.equal((await call('bots/slot0/authorize', { account: '101' })).status, 200);
    b.account = '101';
    assert.equal((await call('bots/slot1/authorize', { account: '101' })).status, 409);
    b.account = '202';
    assert.equal((await call('bots/slot1/authorize', { account: '202' })).status, 200);
    const list = async (slot, account) => (await call('bots/' + slot + '/directory?account=' + account + '&kind=friends')).json();
    assert.equal((await list('slot0', '101'))[0].enabled, true);
    assert.equal((await list('slot1', '202'))[0].enabled, false);
    a.event(1); b.event(1); a.event(2, true); a.event(3, true, true);
    await until(() => a.replies.length === 2);
    assert.equal(b.replies.length, 0);
    const toggle = { account: '202', kind: 'friends', target: '301', enabled: true };
    assert.equal((await call('bots/slot1/toggle', toggle)).status, 200);
    b.event(4);
    await until(() => b.replies.length === 1);
    await call('bots/slot1/toggle', { ...toggle, enabled: false });
    b.event(5);
    const generating = Promise.withResolvers();
    const finish = Promise.withResolvers();
    store.answer = async () => { generating.resolve(); return finish.promise; };
    a.event(7);
    await generating.promise;
    await call('bots/slot0/pause', { account: '101' });
    finish.resolve('该条回复应被丢弃');
    a.event(6);
    await delay(100);
    assert.equal(b.replies.length, 1);
    assert.equal(a.replies.length, 2);
    a.account = '303';
    assert.equal((await call('bots/slot0/directory?account=101&kind=friends')).status, 409);
    assert.equal((await call('bots/slot0/qr')).status, 409);
    await call('logout', {});
    assert.equal((await call('bots')).status, 401);
  });

test('模型测试与保存：加密持久化、地址换 key、失败保留、版本冲突', async t => {
  const store = await localStore(t);
  const model = createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer test-secret') res.writeHead(401);
    res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
  }).listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => model.close());
  const input = { revision: 0, text: '固定', mode: 'model', model: 'test', base: 'http://127.0.0.1:' + model.address().port, apiKey: 'test-secret' };
  assert.equal((await store.model()).systemPrompt, '');
  input.systemPrompt = '你是客服。\n退款请转人工。';
  assert.equal((await store.configure(input, false)).hasKey, true);
  assert.equal((await store.model()).systemPrompt, '');
  assert.equal((await store.model()).revision, 0);
  const saved = await store.configure(input, true);
  assert.equal(saved.hasKey, true);
  assert.equal((await store.model()).systemPrompt, input.systemPrompt);
  assert.equal(saved.secret, undefined);
  assert.notEqual((await store.model()).secret, input.apiKey);
  await assert.rejects(store.configure(input, true), { status: 409 });
  await assert.rejects(store.configure({ ...input, revision: 1, base: input.base + '/v1', apiKey: '' }, true), { status: 422 });
  await assert.rejects(store.configure({ ...input, revision: 1, apiKey: 'wrong' }, false), { status: 502 });
  assert.equal(await store.answer(await store.model(), '测试'), 'OK');
  for (const systemPrompt of [null, {}, '字'.repeat(2001)]) {
    await assert.rejects(store.configure({ ...input, revision: 1, systemPrompt }, true), { status: 422 });
  }
  const fixed = await store.configure({ revision: 1, mode: 'fixed', text: '固定' }, true);
  assert.equal(fixed.systemPrompt, input.systemPrompt);
  const { systemPrompt, ...legacy } = input;
  assert.equal((await store.configure({ ...legacy, revision: 2 }, true)).systemPrompt, systemPrompt);
  await store.configure({ ...input, revision: 3, systemPrompt: '   ' }, true);
  assert.equal((await store.model()).systemPrompt, '');
});

test('删除仅解除目标实例的授权，重新接入时仍能读取账号名单', async t => {
  const store = await localStore(t);
  await store.initialize('slot0');
  await store.authorize('slot0', '101');
  await store.authorize('slot1', '202');
  await store.forgetBinding('slot0');
  await store.forgetBinding('slot0');
  assert.equal((await store.binding('slot0')).enabled, false);
  assert.deepEqual(await store.binding('slot1'), { enabled: true, account: '202' });
  assert.ok((await store.grants('101', 'friends')).has('301'));
});

test('删除中断持久化，重启可继续清理；已变更的账号不会被误删', async t => {
  const root = mkdtempSync(join(tmpdir(), 'console-delete-'));
  const dir = join(root, '.qq-console');
  const id = 'qq-01';
  mkdirSync(dir);
  mkdirSync(join(root, 'scripts'));
  copyFileSync(new URL('../../scripts/setup_console.py', import.meta.url), join(root, 'scripts/setup_console.py'));
  mkdirSync(join(root, 'backend/console-db'), { recursive: true });
  copyFileSync(new URL('../console-db/database-name.json', import.meta.url), join(root, 'backend/console-db/database-name.json'));
  const settings = join(dir, 'settings.json');
  const readSlots = () => JSON.parse(readFileSync(settings, 'utf8')).slots;
  writeFileSync(settings, JSON.stringify({ slots: [{ id, port: 23101, token: 'test' }], databasePort: 25433, databasePassword: 'test' }));
  const store = { pool: await applicationPool(t), binding: async () => ({ account: '101', enabled: true }), forgetBinding: async () => {} };
  const connection = () => ({ request: async () => ({ online: true, user_id: '101' }), close() {} });
  const fleet = makeFleet(readSlots(), dir, store, connection);
  const first = provisioner(root, dir, fleet, store, async () => { throw Error('Docker unavailable'); });
  const data = { confirmSlot: id, account: '101', binding: '101' };
  await assert.rejects(first.remove(id, { ...data, account: '202' }), { status: 409 });
  assert.equal((await fleet.describe(id)).online, true);
  await assert.rejects(first.remove(id, data), { status: 503 });
  assert.equal(readSlots()[0].removing, true);
  const restored = makeFleet(readSlots(), dir, store, () => assert.fail('待删除实例不能重新连接'));
  assert.equal((await restored.describe(id)).removing, true);
  const second = provisioner(root, dir, restored, store, async target => assert.equal(target, id));
  await second.remove(id, data);
  assert.deepEqual(readSlots(), []);
  assert.deepEqual(restored.ids, []);
});

test('离线可读本实例二维码，未知实例与缺失二维码分别提示', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'console-qr-'));
  mkdirSync(join(dir, 'slot', 'cache'), { recursive: true });
  const image = Buffer.from('sample PNG');
  writeFileSync(join(dir, 'slot', 'cache', 'qrcode.png'), image);
  const offline = () => ({ request: async () => { throw Error('offline'); }, close() {} });
  const fleet = makeFleet([{ id: 'slot' }, { id: 'empty' }], dir, { pool: await applicationPool(t), binding: async () => ({}) }, offline);
  t.after(() => fleet.close());
  assert.deepEqual(await fleet.qr('slot'), image);
  const expired = new Date(Date.now() - 180000);
  utimesSync(join(dir, 'slot', 'cache', 'qrcode.png'), expired, expired);
  assert.equal((await fleet.describe('slot')).awaitingScan, false);
  await assert.rejects(fleet.qr('slot'), { status: 503 });
  await assert.rejects(fleet.qr('absent'), { status: 404 });
  await assert.rejects(fleet.qr('empty'), { status: 503 });
});

test('微信从空管理台手动添加，删除中断后可重启续删并再次添加', async t => {
  const root = mkdtempSync(join(tmpdir(), 'console-wechat-lifecycle-'));
  const dir = join(root, '.qq-console');
  const id = 'wechat-01';
  mkdirSync(dir);
  mkdirSync(join(root, 'scripts'));
  copyFileSync(new URL('../../scripts/setup_console.py', import.meta.url), join(root, 'scripts/setup_console.py'));
  mkdirSync(join(root, 'backend/console-db'), { recursive: true });
  copyFileSync(new URL('../console-db/database-name.json', import.meta.url), join(root, 'backend/console-db/database-name.json'));
  const file = join(dir, 'settings.json');
  writeFileSync(file, JSON.stringify({ slots: [], wechat: false, databasePort: 25433, databasePassword: 'synthetic' }));
  const state = () => JSON.parse(readFileSync(file, 'utf8')).wechat;
  let bound = { account: 'wechat:alice', enabled: true };
  const forgotten = [];
  const pool = await applicationPool(t);
  const store = { pool, binding: async () => bound,
    async forgetBinding(slot) { forgotten.push(slot); bound = { account: '', enabled: false }; } };
  let active = true;
  let requests = 0;
  const keys = [];
  const adapter = () => wechatConsole(async (path, options) => {
    if (path === '/accounts/robot') return { id: 'robot', ownUsername: 'alice', authenticated: active, connection: 'offline' };
    if (path.endsWith('/logout')) {
      keys.push(options.headers['Idempotency-Key']);
      if (keys.length === 1) throw Object.assign(Error('connection lost'), { status: 503 });
      active = false;
      return { id: 'logout-1', accountId: 'robot', kind: 'logout', state: 'succeeded' };
    }
    assert.fail(path);
  }, pool);
  const first = makeFleet([], dir, store);
  assert.deepEqual(first.ids, []);
  const provision = (fleet) => provisioner(root, dir, fleet, store, () => assert.fail('微信删除不能清理 QQ 容器'),
    async () => { requests++; return adapter(); });
  assert.deepEqual(await provision(first).add('wechat'), { slot: id });
  assert.equal(state(), 'active');
  assert.equal(requests, 1);
  await assert.rejects(provision(first).add('wechat'), { status: 409 });
  const remove = { confirmSlot: id, account: '', binding: 'alice' };
  await assert.rejects(provision(first).remove(id, remove), { status: 503 });
  assert.equal(state(), 'removing');
  assert.equal((await first.describe(id)).removing, true);
  await first.close();
  const restored = makeFleet([], dir, store, undefined, adapter(), true);
  t.after(() => restored.close());
  await provision(restored).remove(id, remove);
  assert.deepEqual(keys, [keys[0], keys[0]]);
  assert.deepEqual(forgotten, [id]);
  assert.equal(state(), false);
  assert.deepEqual(restored.ids, []);
  await provision(restored).add('wechat');
  assert.equal((await restored.describe(id)).enabled, false);
});

test('生产网页通道：审核后交付、否决、修订与断线后的下一轮', { timeout: 15000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'console-web-turn-'));
  const histories = [];
  let upstream, verdict = 'ALLOW';
  const model = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const { stream, messages } = JSON.parse(raw);
    if (!stream) return res.end(JSON.stringify({ choices: [{ message: { content: verdictText(verdict) } }] }));
    histories.push(messages.map(message => message.content));
    upstream = res;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const frame = Buffer.from('data: {"choices":[{"delta":{"reasoning_content":"私有","content":"正文"}}]}\r\n\r\n');
    res.write(frame.subarray(0, frame.indexOf('正') + 1));
    res.write(frame.subarray(frame.indexOf('正') + 1));
  }).listen(0, '127.0.0.1');
  await once(model, 'listening');
  const answer = responder({ reply: { mode: 'model' } }, { LLM_BASE_URL: `http://127.0.0.1:${model.address().port}`, LLM_MODEL: 'local' });
  const connections = modelConnections();
  const store = { pool: await applicationPool(t), model: () => ({ mode: 'model' }),
    answer: connections.observe((_config, ...args) => answer(...args)) };
  const fleet = makeFleet([], directory, store);
  const server = chatServer({ store, channel: fleet.web, auth: await legacyAccountAuth(store.pool) }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const s of [server, model]) { s.closeAllConnections(); s.close(); }
    await fleet.close();
    rmSync(directory, { recursive: true });
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const headers = { origin, accept: 'application/x-ndjson', 'content-type': 'application/json', cookie: await loginCookie(origin) };
  const post = (question, revises, signal) => fetch(origin + '/api/chat', { method: 'POST', headers, signal, body: JSON.stringify({ question, revises }) });
  async function open(text, revises, signal) {
    const response = await post(text, revises, signal);
    assert.equal(response.status, 200);
    let pending = '';
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    const next = async () => {
      while (!pending.includes('\n')) { const part = await reader.read(); assert.ok(!part.done); pending += part.value; }
      const index = pending.indexOf('\n'), value = JSON.parse(pending.slice(0, index));
      pending = pending.slice(index + 1);
      return value;
    };
    const { type, id } = await next();
    assert.equal(type, 'start');
    await connections.next();
    return { next, id };
  }
  const finish = () => upstream.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  const first = await open('原问题');
  assert.equal((await post('冲突')).status, 409);
  finish(); assert.deepEqual(await first.next(), { type: 'done', answer: '正文' });
  const transcript = await fetch(origin + '/api/chat/history', { headers: { Cookie: headers.cookie } });
  assert.equal(transcript.status, 200);
  assert.deepEqual(await transcript.json(), { history: [{ question: '原问题', reply: '正文' }] });
  const revised = await open('编辑问题', first.id);
  assert.ok(!histories.at(-1).includes('原问题'));
  verdict = 'POLICY_VIOLATION'; finish();
  assert.match((await revised.next()).text, /安全/);
  assert.equal((await revised.next()).type, 'error');
  const abort = new AbortController();
  await open('停止', undefined, abort.signal);
  const closed = once(upstream, 'close'); abort.abort(); await closed;
  const last = await open('继续'); verdict = 'ALLOW'; finish();
  assert.equal((await last.next()).type, 'done');
});

test('Responses 的原始推理、工具及 commentary 均不是可发布正文', async () => {
  const output = [{ type: 'message', phase: 'commentary' }, { type: 'reasoning' }, { type: 'function_call' }, { type: 'message' }];
  const items = output.flatMap((item, output_index) => [
    { type: 'response.output_item.added', output_index, item },
    { type: 'response.output_text.delta', output_index, delta: output_index === 3 ? '回答' : '内部' },
  ]);
  items.push({ type: 'response.completed', response: { status: 'completed', output } });
  const stream = new Response(items.map(item => `data: ${JSON.stringify(item)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } });
  const chunks = [];
  const result = await upstreamStream(stream, '/responses', { delta: text => chunks.push(text) }).json();
  assert.deepEqual(chunks, ['回答']);
  assert.deepEqual(result.output, output.slice(1));
});
