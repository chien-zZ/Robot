import { record, traced } from './agent-trace.mjs';
import { randomUUID } from 'node:crypto';
import { problem } from './http-errors.mjs';
import { first, rows, withTransaction } from './storage-query.mjs';
import { ToolError, toolFailure, toolSuccess } from './tool-result.mjs';

const code = { type: 'string', description: '查看提醒返回的 R- 开头提醒编号' };
const text = { type: 'string', description: '用户要求到时提醒的内容' };
const dueAt = { type: 'string', description: '未来时间，ISO 8601，须含 Z 或明确时差；未指定时区使用北京时间' };
const definitions = [
  ['create_reminder', '用户明确要求时，预约在本私聊提醒本人一次；相对日期先调用时间工具。', { text, dueAt }],
  ['list_reminders', '查看本私聊中本人的待办提醒与送达未确认项。', {}],
  ['reschedule_reminder', '按用户要求把一条待办提醒改期；对象不明确时先询问。', { code, dueAt }],
  ['cancel_reminder', '按用户要求取消一条待办提醒；对象不明确时先询问。', { code }],
];
export const reminderTools = definitions.map(([name, description, properties]) => ({
  type: 'function', name, description, strict: true,
  parameters: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false },
}));

const isoTime = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u;
function parseTime(value, now) {
  const date = typeof value === 'string' && value.match(isoTime)?.[1];
  const ms = Date.parse(value);
  if (!date || !Number.isFinite(ms) || new Date(date).toISOString().slice(0, 10) !== date) throw new ToolError('INVALID_REMINDER_TIME', '请输入有效的日期时间，包含时区偏移。');
  if (ms <= now) throw new ToolError('REMINDER_TIME_IN_PAST', '提醒时间必须晚于现在。');
  return ms;
}

const ownerWhere = 'slot=$1 AND platform=$2 AND account=$3 AND chat=$4';
function summary(row) {
  return { code: row.code, dueAt: new Date(Number(row.due)).toISOString(), text: row.text, status: row.state };
}

export class ReminderService {
  constructor(pool, { now = Date.now, interval = 5000 } = {}) {
    this.pool = pool;
    this.now = now;
    this.interval = interval;
  }

  readContext(window, slot, db = this.pool) {
    return first(db, 'SELECT context FROM reminder_follow_up WHERE window_key=$1 AND slot=$2', [window, slot]);
  }

  async replaceContext(window, slot, previous, next, db) {
    const stale = () => problem(409, '提醒上下文已变化，请重新说明。');
    if (previous) {
      const deleted = await db.query('DELETE FROM reminder_follow_up WHERE window_key=$1 AND slot=$2 AND context=$3',
        [window, slot, previous.context]);
      if (!deleted.rowCount) throw stale();
    }
    if (next && !(await db.query('INSERT INTO reminder_follow_up VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
      [window, slot, JSON.stringify(next)])).rowCount) {
      throw stale();
    }
  }

  saveContext(window, slot, context, db = this.pool) {
    return db.query(`INSERT INTO reminder_follow_up VALUES ($1,$2,$3)
      ON CONFLICT(window_key,slot) DO UPDATE SET context=excluded.context`, [window, slot, context]);
  }

  clearContext(window, db = this.pool) {
    return db.query('DELETE FROM reminder_follow_up WHERE window_key=$1', [window]);
  }

  session(event, slot = '', { signal: turnSignal, assertAccess } = {}) {
    const allowed = event.kind === 'friend' && event.account && event.chat === event.sender && event.sender;
    const owner = [slot, event.platform, event.account, event.chat];
    let save;
    let code;
    let identity, followUp;
    let versions = new Map();
    return {
      get code() { return code; },
      get pending() { return Boolean(save); },
      get identity() { return identity; },
      get followUp() { return followUp; },
      versionOf: code => versions.get(code),
      now: this.now,
      run: async (name, args, signal = turnSignal) => {
        if (!allowed) return toolFailure(name, 'PRIVATE_CHAT_REQUIRED', '一次性提醒只支持本人私聊。');
        signal?.throwIfAborted();
        if (assertAccess) await assertAccess();
        signal?.throwIfAborted();
        try {
          if (name === 'list_reminders') {
            const reminders = await rows(this.pool, `SELECT * FROM private_reminders WHERE ${ownerWhere}
              AND state IN ('pending','unconfirmed') ORDER BY due,code`, owner);
            versions = new Map(reminders.map(row => [row.code, row.version]));
            return toolSuccess(name, { reminders: reminders.map(summary) });
          }
          if (save) return toolFailure(name, 'REMINDER_CHANGE_LIMIT', '每条消息只可变更一条提醒。');
          const plan = await this.plan(owner, name, args);
          if (assertAccess) await assertAccess();
          signal?.throwIfAborted();
          save = plan.save;
          code = plan.row.code;
          identity = plan.identity;
          if (name !== 'cancel_reminder') followUp = { code, version: (plan.row.version ?? 0) + 1 };
          return toolSuccess(name, { pending: true, reminder: summary(plan.row) });
        } catch (error) {
          if (error?.status || signal?.aborted) throw error;
          if (error instanceof ToolError) return toolFailure(name, error.code, error.message);
          return toolFailure(name, 'REMINDER_OPERATION_FAILED', '提醒操作失败，请重试。');
        }
      },
      commit: async db => {
        if (!save) return;
        turnSignal?.throwIfAborted();
        if (db) await save(db);
        else if (assertAccess) {
          await withTransaction(this.pool, async client => {
            await assertAccess(client);
            turnSignal?.throwIfAborted();
            await save(client);
            turnSignal?.throwIfAborted();
          });
        } else await save();
        save = undefined;
        return followUp?.code;
      },
    };
  }

  async plan(owner, name, args) {
    if (!['create_reminder', 'cancel_reminder', 'reschedule_reminder'].includes(name)) throw new ToolError('UNKNOWN_TOOL', '未知提醒操作。');
    const due = name === 'cancel_reminder' ? undefined : parseTime(args?.dueAt, this.now());
    if (name === 'create_reminder') {
      if (typeof args?.text !== 'string' || !args.text.trim() || args.text.length > 500) throw new ToolError('INVALID_REMINDER_TEXT', '提醒内容应为 1 至 500 字。');
      const row = { code: 'R-' + randomUUID(), due, text: args.text.trim(), state: 'pending' };
      return { row, identity: [name, due, row.text], save: async (db = this.pool) => {
        if (due <= this.now()) throw Error('提醒时间已过，请重新设置。');
        await db.query('INSERT INTO private_reminders(code,slot,platform,account,chat,text,due) VALUES ($1,$2,$3,$4,$5,$6,$7)',
          [row.code, ...owner, row.text, due]);
      } };
    }
    const row = await first(this.pool, `SELECT * FROM private_reminders WHERE ${ownerWhere} AND code=$5 AND state='pending'`,
      [...owner, args?.code ?? '']);
    if (!row) throw new ToolError('REMINDER_NOT_FOUND', '本私聊中找不到这条待办提醒。');
    if ((args.expectedDueAt && summary(row).dueAt !== args.expectedDueAt) ||
      (args.expectedVersion !== undefined && row.version !== args.expectedVersion)) {
      throw new ToolError('REMINDER_CHANGED', '这条提醒的时间已变化，请先查看提醒。');
    }
    const updated = { ...row, due: due ?? row.due, state: due == null ? 'cancelled' : 'pending' };
    const identity = [name, row.code, row.version, Number(row.due), row.text, due ?? null];
    return { row: updated, identity, save: async (db = this.pool) => {
      if (due != null && due <= this.now()) throw Error('新的提醒时间已过，请重新设置。');
      if (!await this.setState(row, updated.state, updated.due, db)) throw Error('提醒状态已变化，请重新查看。');
    } };
  }

  async setState(row, state, due = row.due, db = this.pool) {
    const result = await db.query(`UPDATE private_reminders SET due=$1,state=$2,version=version+1
      WHERE code=$3 AND state='pending' AND version=$4`, [due, state, row.code, row.version]);
    return result.rowCount > 0;
  }

  revokeSlot(slot) {
    return this.pool.query("UPDATE private_reminders SET state='revoked',version=version+1 WHERE slot=$1 AND state='pending'", [slot]);
  }

  async delivered(slot, platform, account, chat) {
    return (await rows(this.pool, `SELECT code,text FROM private_reminders WHERE ${ownerWhere}
      AND state='sent' ORDER BY due DESC,code DESC LIMIT 100`, [slot, platform, account, chat])).reverse();
  }

  async deliverDue(prepare) {
    const due = await rows(this.pool, "SELECT * FROM private_reminders WHERE state='pending' AND due<=$1 ORDER BY due,code", [this.now()]);
    for (const row of due) {
      const item = { ...summary(row), slot: row.slot, platform: row.platform, account: row.account, kind: 'friend', chat: row.chat, sender: row.chat };
      await traced(item.platform, item.slot, null, () => this.deliverItem(item, row, prepare), { capture: false });
    }
  }

  async deliverItem(item, row, prepare) {
    const detail = { code: item.code };
    let send;
    try { send = await prepare(item); }
    catch { record('reminder.delivery', 'prepare_failed', detail); return; }
    if (send === false && await this.setState(row, 'revoked')) record('reminder.delivery', 'revoked', detail);
    if (typeof send !== 'function' || !await this.setState(row, 'unconfirmed')) return;
    // The recipient may have accepted the send even if its response was lost.
    try {
      record('reminder.delivery', 'submitting', detail);
      await send();
      await this.pool.query("UPDATE private_reminders SET state='sent' WHERE code=$1 AND state='unconfirmed'", [row.code]);
      record('reminder.delivery', 'sent', detail);
    } catch {
      record('reminder.delivery', 'unconfirmed', detail);
      console.warn('提醒提交后未获确认，请查看提醒状态');
    }
  }

  start(prepare) {
    if (this.timer) return;
    const tick = () => {
      this.running ??= this.deliverDue(prepare).catch(() => console.warn('到期提醒查询失败'))
        .finally(() => { this.running = undefined; });
    };
    this.timer = setInterval(tick, this.interval);
    this.timer.unref();
    tick();
  }

  async stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.running;
  }
}
