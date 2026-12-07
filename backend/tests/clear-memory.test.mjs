import { accountFixture, adminLogin } from './account-fixtures.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { consoleServer } from '../console-api.mjs';
import { makeFleet } from '../console-fleet.mjs';
import { conversationId, conversationMemory } from '../conversation.mjs';
import { replyRuntime } from '../reply.mjs';

const event = { platform: 'qq', account: '123', kind: 'friend', chat: '456', sender: '456', id: '1', text: '周五见' };
const key = changes => JSON.stringify(conversationId({ ...event, ...changes }));

test('管理接口仅清理已确认的当前账号会话，包括群内各成员的偏好', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'clear-memory-'));
  const client = { close() {}, request(action) {
    return { get_status: { online: true }, get_login_info: { user_id: event.account },
      get_friend_list: [{ user_id: event.chat }], get_group_list: [{ group_id: event.chat }] }[action];
  } };
  const wechat = { slot: 'wx', current: async () => ({ account: event.account }), directoryList: async () => [{ id: event.chat }],
    request: async () => ({ authenticated: false }) };
  const fleet = makeFleet([{ id: 'qq' }], dir, { grants: () => new Set() }, () => client, wechat);
  t.after(() => fleet.close());
  const db = new DatabaseSync(join(dir, 'messages.sqlite3'));
  t.after(() => db.close());
  const memory = conversationMemory(db);
  const windows = [key({}), key({ kind: 'group' }), key({ platform: 'wechat' }), key({ account: '789' }), key({ chat: 'other' })];
  for (const window of windows) {
    for (const member of ['a', 'b']) {
      const pref = { op: 'set', topic: '饮品', value: '茶' };
      memory.applyPreference(window, member, '', 'source', [], pref);
      memory.remember(window, '旧问题' + windows.indexOf(window) + member, '旧回答', member, [pref]);
    }
  }
  const server = consoleServer({ fleet, auth: accountFixture().auth }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port;
  let cookie = '';
  const post = (path, body) => fetch(origin + '/api/' + path, {
    method: 'POST', headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const payload = { account: event.account, kind: 'groups', target: event.chat, confirmed: true };
  const clear = (slot, changes) => post('bots/' + slot + '/clear-memory', { ...payload, ...changes });
  const history = (slot, changes) => {
    const query = new URLSearchParams({ account: event.account, kind: 'groups', target: event.chat, ...changes });
    return fetch(origin + '/api/bots/' + slot + '/history?' + query, { headers: { Cookie: cookie } });
  };
  assert.equal((await history('qq')).status, 401);
  assert.equal((await clear('qq')).status, 401);
  cookie = (await post('login', adminLogin)).headers.get('set-cookie').split(';')[0];
  for (const [changes, status] of [[{ confirmed: false }, 422], [{ account: '789' }, 409], [{ target: 'other' }, 422], [{ kind: 'typo' }, 422]]) {
    assert.equal((await clear('qq', changes)).status, status);
    if (!Object.hasOwn(changes, 'confirmed')) assert.equal((await history('qq', changes)).status, status);
  }
  for (const [slot, kind, index] of [['qq', 'friends', 0], ['qq', 'groups', 1], ['wx', 'friends', 2]]) {
    const result = await history(slot, { kind });
    assert.deepEqual(await result.json(), ['a', 'b'].map(member => ({ question: '旧问题' + index + member, reply: '旧回答' })));
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM conversation_turns').get().n, 10);
  assert.equal((await clear('qq')).status, 200);
  assert.deepEqual(await (await history('qq')).json(), []);
  assert.equal((await clear('qq')).status, 200);
  assert.equal((await clear('wx', { kind: 'friends' })).status, 200);
  for (const window of windows) {
    const remaining = [windows[1], windows[2]].includes(window) ? 0 : 2;
    for (const table of ['conversation_turns', 'preferences']) {
      assert.equal(db.prepare('SELECT count(*) AS n FROM ' + table + ' WHERE window=?').get(window).n, remaining);
    }
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM preference_turns').get().n, 6);
});

test('清理与在途回复顺序执行，下一条从空记忆开始，重投旧消息仍去重', async () => {
  const runtime = replyRuntime(':memory:');
  const config = { qq: { friends: [event.chat] }, reply: { mode: 'model' } };
  const seen = [];
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const handle = runtime.handler(config, async (text, current, history) => {
    seen.push(history);
    started.resolve();
    await finish.promise;
    return '收到';
  });
  const send = async () => {};
  const first = handle(event, send);
  await started.promise;
  const clear = runtime.clearMemory(event, async () => {});
  const next = handle({ ...event, id: '2' }, send);
  finish.resolve();
  await Promise.all([first, clear, next]);
  await handle(event, send);
  assert.deepEqual(seen, [[], []]);
});
