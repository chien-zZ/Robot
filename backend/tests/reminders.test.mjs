import { applicationPool } from './application-postgres.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { ReminderService } from '../reminders.mjs';

const event = { platform: 'web', account: 'web-chat', kind: 'friend', chat: 'friend', sender: 'friend' };
const start = Date.parse('2026-11-20T09:00:00+08:00');
const args = { text: '交材料', dueAt: '2026-11-20T10:00:00+08:00' };
const now = () => start;

async function create(service) {
  const s = service.session(event);
  const { reminder } = (await s.run('create_reminder', args)).data;
  await s.commit();
  return reminder.code;
}

test('提醒只在审核后显式提交，按本人账号隔离', async t => {
  const service = new ReminderService(await applicationPool(t), { now });
  t.after(() => service.stop());
  const draft = service.session(event);
  const result = await draft.run('create_reminder', args);
  const list = (e = event, slot = 'web-chat') => service.session(e, slot).run('list_reminders', {});
  assert.deepEqual((await list()).data.reminders, []);
  assert.equal(result.tool, 'create_reminder');
  assert.equal(result.ok, true);
  assert.equal(result.error, null);
  assert.equal(result.data.pending, true);
  await draft.commit();
  await draft.commit();
  assert.equal((await list()).data.reminders[0].dueAt, '2026-11-20T02:00:00.000Z');
  assert.equal((await list()).data.reminders.length, 1);
  for (const masked of [{ account: 'bot2' }, { chat: 'other', sender: 'other' }]) {
    const other = { ...event, ...masked };
    assert.deepEqual((await list(other)).data.reminders, []);
    assert.equal((await service.session(other).run('cancel_reminder', { code: result.data.reminder.code })).error.code, 'REMINDER_NOT_FOUND');
  }
  assert.deepEqual((await list(event, 'other-slot')).data.reminders, []);
  assert.deepEqual(await list({ ...event, sender: 'other' }), {
    tool: 'list_reminders', ok: false, data: null,
    error: { code: 'PRIVATE_CHAT_REQUIRED', message: '一次性提醒只支持本人会话。' },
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

test('重启后并发处理到期提醒，只在本人网页展示一次', async t => {
  const database = await applicationPool(t);
  const service = new ReminderService(database, { now });
  const code = await create(service);
  const other = { ...event, sender: 'other', chat: 'other' };
  const draft = service.session(other);
  await draft.run('create_reminder', { ...args, dueAt: '2027-01-01T00:00:00Z' });
  await draft.commit();
  const workers = [1, 2].map(() => new ReminderService(database, { now: () => start + 3_600_001 }));
  await Promise.all(workers.map(worker => worker.deliverDue()));
  await workers[0].deliverDue();
  assert.deepEqual(await workers[0].delivered(event.chat), [{ code, text: args.text }]);
  assert.deepEqual(await workers[1].delivered(other.chat), []);
  assert.equal((await workers[1].session(other).run('list_reminders', {})).data.reminders.length, 1);
});
