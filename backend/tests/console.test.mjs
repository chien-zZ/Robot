import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { WebSocketServer } from 'ws';
import { ConsoleStore } from '../console-store.mjs';
import { makeFleet } from '../console-fleet.mjs';
import { consoleServer } from '../console-api.mjs';
import { provisioner } from '../console-provision.mjs';

const settingsFile = new URL('../../.qq-console/settings.json', import.meta.url);
async function localStore(t) {
  const settings = JSON.parse(readFileSync(settingsFile, 'utf8'));
  const db = new pg.Client({ host: '127.0.0.1', port: settings.databasePort,
    database: 'qq_console', user: 'postgres', password: settings.databasePassword });
  await db.connect();
  t.after(() => db.end());
  for (const table of ['console_robots', 'console_grants', 'console_model']) {
    await db.query('CREATE TEMP TABLE ' + table + ' (LIKE public.' + table + ' INCLUDING ALL)');
  }
  await db.query('INSERT INTO console_model(settings) VALUES ($1)', [{ mode: 'fixed', text: '测试回复' }]);
  // The temporary schema belongs to a single connection, so serialize its queries.
  let idle = Promise.resolve();
  const query = (...args) => {
    const result = idle.then(() => db.query(...args));
    idle = result.catch(() => {});
    return result;
  };
  return new ConsoleStore({ query, connect: async () => ({ query, release() {} }) }, randomBytes(32),
    { account: '101', qq: { friends: ['301'], groups: ['401'] } });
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
  state.event = (message_id, group = false, mention = false) => state.socket.send(JSON.stringify({
    post_type: 'message', message_type: group ? 'group' : 'private', sub_type: 'friend',
    self_id: state.account, user_id: '301', group_id: '401', message_id,
    message: [{ type: 'text', data: { text: '测试' } }, ...(mention ? [{ type: 'at', data: { qq: state.account } }] : [])],
  }));
  return state;
}

async function until(predicate) {
  for (let i = 0; i < 150; i++) { if (await predicate()) return; await delay(20); }
  assert.fail('等待业务结果超时');
}

test('同一后台管理两个 QQ：登录、授权、隔离、暂停、即时名单和账号变化',
  { skip: !existsSync(settingsFile), timeout: 15000 }, async t => {
    const store = await localStore(t);
    await store.initialize('slot0');
    const a = await peer(t, '101'), b = await peer(t, '202');
    const dir = mkdtempSync(join(tmpdir(), 'console-test-'));
    const slots = [a, b].map((node, i) => ({ id: 'slot' + i, port: node.port, token: 'test' }));
    const fleet = makeFleet(slots, dir, store);
    t.after(() => fleet.close());
    await Promise.all([a.connections, b.connections]);
    const server = consoleServer({ fleet, store, password: 'test-password', assets: dir }).listen(0, '127.0.0.1');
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
    assert.equal((await call('login', { password: 'wrong' })).status, 401);
    const login = await call('login', { password: 'test-password' });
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

test('模型测试与保存：加密持久化、地址换 key、失败保留、版本冲突', { skip: !existsSync(settingsFile) }, async t => {
  const store = await localStore(t);
  const model = createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer test-secret') res.writeHead(401);
    res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
  }).listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => model.close());
  const input = { revision: 0, text: '固定', mode: 'model', model: 'test', base: 'http://127.0.0.1:' + model.address().port, apiKey: 'test-secret' };
  assert.equal((await store.configure(input, false)).hasKey, true);
  assert.equal((await store.model()).revision, 0);
  const saved = await store.configure(input, true);
  assert.equal(saved.hasKey, true);
  assert.equal(saved.secret, undefined);
  assert.notEqual((await store.model()).secret, input.apiKey);
  await assert.rejects(store.configure(input, true), { status: 409 });
  await assert.rejects(store.configure({ ...input, revision: 1, base: input.base + '/v1', apiKey: '' }, true), { status: 422 });
  await assert.rejects(store.configure({ ...input, revision: 1, apiKey: 'wrong' }, true), { status: 502 });
  assert.equal(await store.answer(await store.model(), '测试'), 'OK');
});

test('删除仅解除目标实例的授权，重新接入时仍能读取账号名单', { skip: !existsSync(settingsFile) }, async t => {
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

test('删除中断持久化，重启可继续清理；已变更的账号不会被误删', async () => {
  const root = mkdtempSync(join(tmpdir(), 'console-delete-'));
  const dir = join(root, '.qq-console');
  const id = 'qq-01';
  mkdirSync(dir);
  mkdirSync(join(root, 'scripts'));
  copyFileSync(new URL('../../scripts/setup_console.py', import.meta.url), join(root, 'scripts/setup_console.py'));
  const settings = join(dir, 'settings.json');
  const readSlots = () => JSON.parse(readFileSync(settings, 'utf8')).slots;
  writeFileSync(settings, JSON.stringify({ slots: [{ id, port: 23101, token: 'test' }], databasePort: 25433, databasePassword: 'test' }));
  const store = { binding: async () => ({ account: '101', enabled: true }), forgetBinding: async () => {} };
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
  const fleet = makeFleet([{ id: 'slot' }, { id: 'empty' }], dir, { binding: async () => ({}) }, offline);
  t.after(() => fleet.close());
  assert.deepEqual(await fleet.qr('slot'), image);
  const expired = new Date(Date.now() - 180000);
  utimesSync(join(dir, 'slot', 'cache', 'qrcode.png'), expired, expired);
  assert.equal((await fleet.describe('slot')).awaitingScan, false);
  await assert.rejects(fleet.qr('slot'), { status: 503 });
  await assert.rejects(fleet.qr('absent'), { status: 404 });
  await assert.rejects(fleet.qr('empty'), { status: 503 });
});
