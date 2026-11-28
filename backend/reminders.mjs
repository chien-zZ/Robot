import { record, traced } from './agent-trace.mjs';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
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

const ownerWhere = 'slot=? AND platform=? AND account=? AND chat=?';
function summary(row) {
  return { code: row.code, dueAt: new Date(row.due).toISOString(), text: row.text, status: row.state };
}

export class ReminderService {
  constructor(database, { now = Date.now, interval = 5000 } = {}) {
    this.ownsDatabase = typeof database === 'string';
    this.db = this.ownsDatabase ? new DatabaseSync(database) : database;
    this.now = now;
    this.interval = interval;
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS private_reminders (
        code TEXT PRIMARY KEY, slot TEXT NOT NULL, platform TEXT NOT NULL, account TEXT NOT NULL, chat TEXT NOT NULL,
        text TEXT NOT NULL, due INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'pending', version INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS private_reminder_due ON private_reminders(state,due);`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS reminder_follow_up (
      window TEXT NOT NULL, slot TEXT NOT NULL, context TEXT NOT NULL, PRIMARY KEY(window, slot)
    )`);
    this.takeContext = this.db.prepare('DELETE FROM reminder_follow_up WHERE window=? AND slot=? RETURNING context');
    this.saveContext = this.db.prepare('INSERT OR REPLACE INTO reminder_follow_up(window,slot,context) VALUES (?,?,?)');
    this.restoreContext = this.db.prepare('INSERT OR IGNORE INTO reminder_follow_up(window,slot,context) VALUES (?,?,?)');
    this.clearContext = this.db.prepare('DELETE FROM reminder_follow_up WHERE window=?');
  }

  session(event, slot = '') {
    const allowed = event.kind === 'friend' && event.account && event.chat === event.sender && event.sender;
    const owner = [slot, event.platform, event.account, event.chat];
    let save;
    let code;
    let operation;
    return {
      get code() { return code; },
      get pending() { return Boolean(save); },
      now: this.now,
      run: (name, args) => {
        if (!allowed) return toolFailure(name, 'PRIVATE_CHAT_REQUIRED', '一次性提醒只支持本人私聊。');
        try {
          if (name === 'list_reminders') {
            const rows = this.db.prepare(`SELECT * FROM private_reminders WHERE ${ownerWhere} AND state IN ('pending','unconfirmed') ORDER BY due`);
            return toolSuccess(name, { reminders: rows.all(...owner).map(summary) });
          }
          if (save) return toolFailure(name, 'REMINDER_CHANGE_LIMIT', '每条消息只可变更一条提醒。');
          const plan = this.plan(owner, name, args);
          save = plan.save;
          code = plan.row.code;
          operation = name;
          return toolSuccess(name, { pending: true, reminder: summary(plan.row) });
        } catch (error) {
          if (error instanceof ToolError) return toolFailure(name, error.code, error.message);
          return toolFailure(name, 'REMINDER_OPERATION_FAILED', '提醒操作失败，请重试。');
        }
      },
      commit() {
        if (!save) return;
        save();
        save = undefined;
        return operation === 'cancel_reminder' ? undefined : code;
      },
    };
  }

  plan(owner, name, args) {
    const db = this.db;
    if (!['create_reminder', 'cancel_reminder', 'reschedule_reminder'].includes(name)) throw new ToolError('UNKNOWN_TOOL', '未知提醒操作。');
    const due = name === 'cancel_reminder' ? undefined : parseTime(args?.dueAt, this.now());
    if (name === 'create_reminder') {
      if (typeof args?.text !== 'string' || !args.text.trim() || args.text.length > 500) throw new ToolError('INVALID_REMINDER_TEXT', '提醒内容应为 1 至 500 字。');
      const row = { code: 'R-' + randomUUID(), due, text: args.text.trim(), state: 'pending' };
      return { row, save: () => {
        if (due <= this.now()) throw Error('提醒时间已过，请重新设置。');
        db.prepare('INSERT INTO private_reminders(code,slot,platform,account,chat,text,due) VALUES (?,?,?,?,?,?,?)')
          .run(row.code, ...owner, row.text, due);
      } };
    }
    const row = db.prepare(`SELECT * FROM private_reminders WHERE ${ownerWhere} AND code=? AND state='pending'`).get(...owner, args?.code ?? '');
    if (!row) throw new ToolError('REMINDER_NOT_FOUND', '本私聊中找不到这条待办提醒。');
    const updated = { ...row, due: due ?? row.due, state: due == null ? 'cancelled' : 'pending' };
    return { row: updated, save: () => {
      if (due != null && due <= this.now()) throw Error('新的提醒时间已过，请重新设置。');
      const statement = db.prepare("UPDATE private_reminders SET due=?,state=?,version=version+1 WHERE code=? AND state='pending' AND version=?");
      if (!statement.run(updated.due, updated.state, row.code, row.version).changes) throw Error('提醒状态已变化，请重新查看。');
    } };
  }

  revokeSlot(slot) {
    this.db.prepare("UPDATE private_reminders SET state='revoked',version=version+1 WHERE slot=? AND state='pending'").run(slot);
  }

  delivered(slot, platform, account, chat) {
    return this.db.prepare(`SELECT code, text FROM private_reminders WHERE ${ownerWhere}
      AND state='sent' ORDER BY due DESC, code DESC LIMIT 100`).all(slot, platform, account, chat).reverse();
  }

  async deliverDue(prepare) {
    const rows = this.db.prepare("SELECT * FROM private_reminders WHERE state='pending' AND due<=? ORDER BY due").all(this.now());
    const claim = this.db.prepare("UPDATE private_reminders SET state=? WHERE code=? AND version=? AND state='pending'");
    for (const row of rows) {
      const item = { ...summary(row), slot: row.slot, platform: row.platform, account: row.account, kind: 'friend', chat: row.chat, sender: row.chat };
      await traced(item.platform, item.slot, null, () => this.deliverItem(item, row, claim, prepare), { capture: false });
    }
  }

  async deliverItem(item, row, claim, prepare) {
    const detail = { code: item.code };
    let send;
    try { send = await prepare(item); }
    catch { record('reminder.delivery', 'prepare_failed', detail); return; }
    if (send === false && claim.run('revoked', row.code, row.version).changes) record('reminder.delivery', 'revoked', detail);
    if (typeof send !== 'function' || !claim.run('unconfirmed', row.code, row.version).changes) return;
    // A disconnected client may already have accepted the send. Keep the claim across restarts.
    try {
      record('reminder.delivery', 'submitting', detail);
      await send();
      this.db.prepare("UPDATE private_reminders SET state='sent' WHERE code=?").run(row.code);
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
    if (this.ownsDatabase && this.db.isOpen) this.db.close();
  }
}
