import assert from 'node:assert/strict';
import { mkdtemp, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { turnTools } from '../assistant-tools.mjs';
import { makeFleet } from '../console-fleet.mjs';

test('多实例私聊创建的提醒按原实例投递，到期撤权或换号均不投递', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.UTC(2030, 0, 1) });
  const dueAt = new Date(Date.now() + 3000).toISOString();
  const directory = await mkdtemp(join(tmpdir(), 'fleet-reminders-'));
  const accounts = { first: '101', second: '102' };
  const handlers = {};
  const deliveries = [];
  const allowed = new Set(['first/A', 'first/B', 'second/C']);
  const store = {
    allowed: (slot, event) => allowed.has(slot + '/' + event.chat),
    model: () => ({ mode: 'model' }),
    async answer(_config, question, _history, instructions, options) {
      if (instructions?.startsWith('你负责发送前审核')) return 'ALLOW';
      const tools = turnTools(question, options);
      const result = await tools.run('create_reminder', { text: '交材料', dueAt }, true);
      assert.equal(result.data.pending, true);
      return tools.confirmation('create_reminder', result.data.reminder);
    },
  };
  function connect(handle, { QQ_TOKEN: slot }) {
    handlers[slot] = handle;
    return {
      request: action => action === 'get_status' ? { online: true } : { user_id: accounts[slot] },
      sendReminder: item => deliveries.push([slot, item.slot, item.account, item.chat, item.text]),
      close() {},
    };
  }
  const slots = Object.keys(accounts).map(id => ({ id, token: id }));
  const fleet = makeFleet(slots, directory, store, connect);
  const database = join(directory, 'messages.sqlite3');
  const db = new DatabaseSync(database, { readOnly: true });
  t.after(async () => {
    db.close();
    await unlink(database);
    await rmdir(directory);
  });
  try {
    for (const key of allowed) {
      const [slot, chat] = key.split('/');
      const event = { platform: 'qq', account: accounts[slot], chat, sender: chat, kind: 'friend', id: '1', text: '三秒后提醒我交材料' };
      const replies = [];
      await handlers[slot](event, reply => replies.push(reply));
      assert.match(replies[0], /已创建提醒/u);
    }
    assert.equal(db.prepare("SELECT count(*) AS count FROM private_reminders WHERE state='pending'").get().count, 3);
    allowed.delete('first/B');
    accounts.second = '999';
    t.mock.timers.tick(5000);
  } finally {
    await fleet.close();
  }
  assert.deepEqual(deliveries, [['first', 'first', '101', 'A', '交材料']]);
  const rows = db.prepare('SELECT chat,state FROM private_reminders ORDER BY chat').all();
  assert.deepEqual(rows.map(row => [row.chat, row.state]), [['A', 'sent'], ['B', 'revoked'], ['C', 'revoked']]);
});
