const change = '^(?:请|帮我)?(?:把(?:(?:刚刚|刚才)的?)?(?:这条|那条)?(?:提醒|定时任务)|把时间)?(?:改到|改成|改为|换到|修改时间为)';
const clock = new RegExp(change + String.raw`\s*(上午|早上|中午|下午|晚上)?\s*([\d零一二两三四五六七八九十]{1,3})\s*`
  + String.raw`(?:[点时](?:\s*(半|\d{1,2})\s*分?)?|[:：](\d{2}))\s*(?:吧)?[。！!？?]?$`, 'u');
const confirm = /^(?:确认(?:修改|改期)?|是的|对|改吧|就这样)[。！!]?$/u;
const beijing = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function parseHour(value) {
  if (/^\d{1,2}$/u.test(value)) return Number(value);
  const digit = character => character === '两' ? 2 : character ? '零一二三四五六七八九'.indexOf(character) : 0;
  if (/^[零一二两三四五六七八九]$/u.test(value)) return digit(value);
  const parts = value.match(/^([二两]?)十([一二三四五六七八九]?)$/u);
  return parts ? (digit(parts[1]) || 1) * 10 + digit(parts[2]) : NaN;
}

function requestedTime(match) {
  const [, period, hours, pointMinutes, colonMinutes] = match;
  let hour = parseHour(hours);
  const minute = pointMinutes === '半' ? 30 : Number(pointMinutes ?? colonMinutes ?? 0);
  if (!Number.isInteger(hour) || minute > 59 || hour > 23 || (period && (hour < 1 || hour > 12))) return;
  if (period === '晚上' && hour === 12) return;
  if (period === '中午') {
    if (hour < 1 || (hour > 2 && hour < 11)) return;
    if (hour <= 2) hour += 12;
  }
  else if (period) hour = hour % 12 + (/下午|晚上/u.test(period) ? 12 : 0);
  return [hour, minute].map(value => String(value).padStart(2, '0')).join(':');
}

async function reschedule(session, item, dueAt) {
  const change = await session.run('reschedule_reminder', {
    code: item.code, dueAt, expectedDueAt: item.dueAt, expectedVersion: session.versionOf?.(item.code),
  });
  if (!change.ok) return { reply: change.error.message, stale: ['REMINDER_CHANGED', 'REMINDER_NOT_FOUND'].includes(change.error.code) };
  const next = beijing.format(new Date(dueAt));
  return { reply: `已把「${item.text}」从北京时间 ${beijing.format(new Date(item.dueAt))} 改到 ${next}。\n编号 ${item.code}` };
}

export async function reminderFollowUp(session, text, previous) {
  if (!session) return;
  const match = text.match(clock);
  const proposal = confirm.test(text) ? previous?.proposal : undefined;
  if (!match && !proposal) return;
  const result = await session.run('list_reminders', {});
  if (!result.ok) return { reply: result.error.message };
  const pending = result.data.reminders.filter(item => item.status === 'pending');
  if (proposal) {
    const item = pending.find(row => row.code === proposal.code && row.dueAt === proposal.original &&
      (proposal.version === undefined || session.versionOf?.(row.code) === proposal.version));
    return item ? reschedule(session, item, proposal.dueAt) : { reply: '这条提醒的状态或时间已变化，请先查看提醒。', stale: true };
  }
  const linked = previous?.code;
  const item = linked ? pending.find(row => row.code === linked) : pending.length === 1 ? pending[0] : undefined;
  if (linked && previous.version !== session.versionOf?.(linked)) {
    return { reply: '这条提醒的状态或时间已变化，请先查看提醒。', stale: true };
  }
  if (!item) {
    if (linked) return { reply: '刚才那条提醒已不在待发送列表中，请查看提醒后再试。' };
    if (pending.length) return { reply: `想改哪一条待发提醒？请带上事项和时间，例如“把${pending[0].text}的提醒改到11点”。` };
    if (/提醒|定时任务/u.test(text)) return { reply: '这个会话里没有待发送的提醒可改期。' };
    return;
  }
  const time = requestedTime(match);
  if (!time) return { reply: '请输入有效的时间，例如“改到上午11点”或“改到14:30”。' };
  const original = beijing.format(new Date(item.dueAt));
  const dueAt = `${original.slice(0, 10)}T${time}:00+08:00`;
  if (Date.parse(dueAt) <= session.now()) {
    return { reply: `按原日期计算，新时间已经过去。请带上「${item.text}」提醒的事项和新的日期时间再试。` };
  }
  if (linked) return reschedule(session, item, dueAt);
  return {
    reply: `是把「${item.text}」从北京时间 ${original} 改到 ${time} 吗？请回复“确认”。`,
    proposal: { code: item.code, original: item.dueAt, dueAt, version: session.versionOf?.(item.code) },
  };
}
