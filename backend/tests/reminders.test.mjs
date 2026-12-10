import { applicationPool } from './application-postgres.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { ReminderService } from '../reminders.mjs';
import { connectQQ } from '../qq.mjs';
import { startWechat } from '../wechat.mjs';

const event = { platform: 'qq', account: 'bot', kind: 'friend', chat: 'friend', sender: 'friend' };
const start = Date.parse('2026-11-20T09:00:00+08:00');
const args = { text: '交材料', dueAt: '2026-11-20T10:00:00+08:00' };
const now = () => start;

async function create(service) {
  const s = service.session(event);
  const { reminder } = (await s.run('create_reminder', args)).data;
  await s.commit();
  return reminder.code;
}

test('私聊提醒只在审核后显式提交，同本人、账号、平台和实例隔离', async t => {
  const service = new ReminderService(await applicationPool(t), { now });
  t.after(() => service.stop());
  const draft = service.session(event);
  const result = await draft.run('create_reminder', args);
  const list = (e = event, slot = '') => service.session(e, slot).run('list_reminders', {});
  assert.deepEqual((await list()).data.reminders, []);
  assert.equal(result.tool, 'create_reminder');
  assert.equal(result.ok, true);
  assert.equal(result.error, null);
  assert.equal(result.data.pending, true);
  await draft.commit();
  await draft.commit();
  assert.equal((await list()).data.reminders[0].dueAt, '2026-11-20T02:00:00.000Z');
  assert.equal((await list()).data.reminders.length, 1);
  for (const masked of [{ account: 'bot2' }, { chat: 'other', sender: 'other' }, { platform: 'wechat' }]) {
    const other = { ...event, ...masked };
    assert.deepEqual((await list(other)).data.reminders, []);
    assert.equal((await service.session(other).run('cancel_reminder', { code: result.data.reminder.code })).error.code, 'REMINDER_NOT_FOUND');
  }
  assert.deepEqual((await list(event, 'other-slot')).data.reminders, []);
  assert.deepEqual(await list({ ...event, kind: 'group' }), {
    tool: 'list_reminders', ok: false, data: null,
    error: { code: 'PRIVATE_CHAT_REQUIRED', message: '一次性提醒只支持本人私聊。' },
  });
  for (const dueAt of ['2026-11-20T10:00', '2026-11-20T08:00:00+08:00', '2027-02-30T00:00:00Z']) {
    assert.ok((await service.session(event).run('create_reminder', { ...args, dueAt })).error);
  }
});

test('同一提醒可改期和取消，过期计划无法覆盖新状态', async t => {
  const service = new ReminderService(await applicationPool(t), { now });
  t.after(() => service.stop());
  const code = await create(service);
  const delayed = service.session(event);
  await delayed.run('cancel_reminder', { code });
  const next = service.session(event);
  await next.run('reschedule_reminder', { code, dueAt: '2027-01-01T00:00:00Z' });
  await next.commit();
  await assert.rejects(delayed.commit(), /状态已变化/u);
  assert.equal((await service.session(event).run('list_reminders', {})).data.reminders[0].dueAt, '2027-01-01T00:00:00.000Z');
  const cancel = service.session(event);
  await cancel.run('cancel_reminder', { code });
  await cancel.commit();
  assert.deepEqual((await service.session(event).run('list_reminders', {})).data.reminders, []);
});

test('重启恢复待办，双工作进程竞争只发送一次，离线恢复和权限撤销分别处理', async t => {
  const database = await applicationPool(t);
  let millis = start;
  const options = { now: () => millis };
  const before = new ReminderService(database, options);
  const codes = await Promise.all(Array.from({ length: 4 }, () => create(before)));
  await before.stop();
  const workers = [new ReminderService(database, options), new ReminderService(database, options)];
  t.after(async () => {
    await Promise.all(workers.map(w => w.stop()));
  });
  millis += 3_600_001;
  const sent = [];
  let offline = true;
  const prepare = async item => {
    if (item.code === codes[0]) return false;
    if (item.code === codes[1] && offline) throw Error('offline');
    return () => {
      sent.push(item.code);
      if (item.code === codes[2]) throw Error('delivery unknown');
    };
  };
  await Promise.all(workers.map(w => w.deliverDue(prepare)));
  offline = false;
  await Promise.all(workers.map(w => w.deliverDue(prepare)));
  assert.deepEqual(sent.sort(), codes.slice(1).sort());
  const remaining = (await workers[0].session(event).run('list_reminders', {})).data.reminders;
  assert.deepEqual(remaining.map(row => [row.code, row.status]), [[codes[2], 'unconfirmed']]);
});

test('微信提醒校验在线账号、私聊目标和受理状态，使用稳定发送键', async t => {
  let owner = 'bot';
  let online = true;
  let state = 'queued';
  const writes = [];
  const request = async (path, options) => {
    if (path === '/accounts/robot') return { id: 'robot', ownUsername: owner, authenticated: online, connection: online ? 'online' : 'offline' };
    if (path === '/status') return { serverId: 'test' };
    if (path.includes('/events?')) return { items: [] };
    if (path === '/accounts/robot/sends') {
      writes.push({ body: JSON.parse(options.body), key: options.headers['Idempotency-Key'] });
      return { state, destination: 'friend', accountId: 'robot' };
    }
    throw Error('unexpected API');
  };
  const pool = await applicationPool(t);
  const client = await startWechat(() => {}, { pool, request, interval: 60000 });
  t.after(client);
  const item = { ...event, code: 'R-example', text: '出门' };
  online = false;
  await assert.rejects(client.sendReminder(item), /登录已变更/u);
  online = true;
  owner = 'other';
  await assert.rejects(client.sendReminder(item), /登录已变更/u);
  assert.equal(writes.length, 0);
  owner = 'bot';
  await client.sendReminder(item);
  state = 'failed';
  await assert.rejects(client.sendReminder(item), /未获受理/u);
  assert.deepEqual(writes[0].body, { kind: 'text', threadId: 'friend', text: '（该消息为机器人自动回复）\n提醒：出门' });
  assert.equal(writes[0].key, writes[1].key);
});

test('QQ 提醒只发给目标私聊，账号不符拒发，平台拒收返回错误', async t => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const connected = once(server, 'connection');
  const client = connectQQ(() => {}, { QQ_TOKEN: 'test', QQ_WS_PORT: String(server.address().port) });
  t.after(() => { client.close(); server.close(); });
  const [peer] = await connected;
  let owner = 'other';
  let retcode = 0;
  const sends = [];
  peer.on('message', bytes => {
    const packet = JSON.parse(bytes);
    if (packet.action === 'get_login_info') {
      peer.send(JSON.stringify({ echo: packet.echo, status: 'ok', retcode: 0, data: { user_id: owner } }));
    } else {
      sends.push(packet);
      peer.send(JSON.stringify({ echo: packet.echo, status: retcode ? 'failed' : 'ok', retcode }));
    }
  });
  await t.waitFor(async () => assert.equal((await client.request('get_login_info')).user_id, owner));
  const item = { ...event, text: '出门' };
  await assert.rejects(client.sendReminder(item), /登录已变更/u);
  assert.equal(sends.length, 0);
  owner = 'bot';
  await client.sendReminder(item);
  assert.equal(sends[0].action, 'send_private_msg');
  assert.deepEqual(sends[0].params, { user_id: 'friend', message: [{ type: 'text', data: { text: '（该消息为机器人自动回复）\n提醒：出门' } }] });
  retcode = 1;
  await assert.rejects(client.sendReminder(item), /未确认/u);
});
