import { hasToolEvidence, toolEvidenceData, toolScalars } from './tool-result.mjs';

const zone = 'Asia/Shanghai';
const formatter = new Intl.DateTimeFormat('sv-SE', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
const dayMs = 86400000;
const terms = new RegExp([
  '今天|今日|今晚|明天|明日|明晚|后天|大后天|昨天|昨日|昨晚|前天',
  String.raw`\b(?:day after tomorrow|day before yesterday|today|tonight|tomorrow|yesterday)\b`,
  String.raw`[上下本这][周週][一二三四五六日天]|\d{1,3}\s*天[前后]`,
].join('|'), 'giu');
const otherContext = /假设|假如|倘若|如果|设想|虚构|历史上|去年|前年|往年|当时|当年|\b(?:pretend|suppose|imagine|if|historically|last year)\b/iu;
const offsets = new Map(Object.entries({
  今天: 0, 今日: 0, 今晚: 0, 明天: 1, 明日: 1, 明晚: 1, 后天: 2, 大后天: 3,
  昨天: -1, 昨日: -1, 昨晚: -1, 前天: -2,
  today: 0, tonight: 0, tomorrow: 1, 'day after tomorrow': 2, yesterday: -1, 'day before yesterday': -2,
}));
const datePatterns = [
  /(?<!\d)(?:(?<year>\d{4})\s*年\s*)?(?<month>\d{1,2})\s*月\s*(?:(?<day>\d{1,2})(?:\s*[日号]|(?=[\s）),，。]|$)))?/gu,
  /(?<![\d.])(?<year>\d{4})[-/.](?<month>\d{1,2})[-/.](?<day>\d{1,2})(?!\d)/gu,
  /\b(?<month>[a-z]+)\s+(?:(?<yearOnly>\d{4})|(?<day>\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(?<year>\d{4}))?)\b/giu,
];
const monthNames = 'january february march april may june july august september october november december'.split(' ');

function offsetFor(term, today) {
  const fixed = offsets.get(term.toLowerCase());
  if (fixed !== undefined) return fixed;
  const days = /^(\d+)\s*天([前后])$/u.exec(term);
  if (days) return Number(days[1]) * (days[2] === '前' ? -1 : 1);
  const weekday = '一二三四五六日天'.indexOf(term.at(-1)) % 7;
  return weekday - (today.getUTCDay() + 6) % 7 + (term[0] === '下' ? 7 : term[0] === '上' ? -7 : 0);
}

const shifted = (today, offset) => new Date(today.getTime() + offset * dayMs).toISOString().slice(0, 10);

export function webCalendar(question, now = Date.now()) {
  const text = question.normalize('NFKC');
  if (otherContext.test(text) || explicitDates(text).some(date => date.year)) return;
  const found = [...new Set([...text.matchAll(terms)].map(match => match[0]))];
  if (!found.length) return;
  const currentDate = formatter.format(new Date(now));
  const today = new Date(currentDate + 'T00:00:00Z');
  return { timeZone: zone, currentDate, relativeDates: found.map(term => ({ term, date: shifted(today, offsetFor(term, today)) })) };
}

export function calendarInstructions(calendar) {
  if (!calendar) return '';
  const dates = calendar.relativeDates.map(({ term, date }) => `${term}为 ${date}`).join('，');
  return `以本轮服务器日历为准。北京时间（${zone}）今天为 ${calendar.currentDate}，${dates}。` +
    '查询词应写明所问的绝对日期。核对正文及其证据所述的适用日期，勿把其他日期的资料当成本轮依据。缺少所问日期的证据时如实说明。' +
    '区分查询基准日与记录中各事件的日期。历史和后续事件的日期须有对应证据，不得当作所问当天的事实。';
}

function explicitDates(text) {
  return datePatterns.flatMap(pattern => [...text.matchAll(pattern)].flatMap(match => {
    const { year, yearOnly, month, day } = match.groups;
    const number = Number(month) || monthNames.indexOf(month.toLowerCase()) + 1;
    if (number < 1 || number > 12 || (!day && !(year ?? yearOnly)) || (day && Number(day) > 31)) return [];
    return [{ year: Number(year ?? yearOnly), month: number, day: Number(day), start: match.index, end: match.index + match[0].length }];
  }));
}

function matches(date, iso) {
  const [year, month, day] = iso.split('-').map(Number);
  return (Number.isNaN(date.year) || date.year === year) && date.month === month && (Number.isNaN(date.day) || date.day === day);
}

const clean = text => String(text ?? '').normalize('NFKC').replace(/https?:\/\/[^\s<>)]+/gu, '');

const eventContext = /[上下][一次回个]|最近|最[早晚后新]|先前|过去|历史|曾经|首次|后续|此前|未来|随后|时间线|\b(?:last|previous|next|prior|history|timeline|upcoming)\b/iu;
const eventKey = ({ year, month, day }) => [year || '', month, day].join('-');

function recordedDates(results) {
  const records = new Set();
  for (const result of results) {
    if (!hasToolEvidence(result)) continue;
    for (const value of toolScalars(toolEvidenceData(result))) {
      for (const date of explicitDates(clean(value))) {
        const { year, month, day } = date;
        if (!day || day > new Date(Date.UTC(year || 2000, month, 0)).getUTCDate()) continue;
        records.add(eventKey(date));
        records.add(eventKey({ month, day }));
      }
    }
  }
  return records;
}

function recordedEvents(text, dates, { localEvidence = [], mcpEvidence = [] }) {
  // The audit checks what happened. Here only distinguish a dated series or a separate event from an answer for the target day.
  const records = recordedDates([...localEvidence, ...mcpEvidence.map(item => item.result)]);
  const keys = dates.map(eventKey);
  if (!keys.every(key => records.has(key))) return false;
  const timeline = new Set(keys).size > 1;
  return dates.every(({ start, end }) => {
    const before = text.slice(Math.max(0, start - 40), start).split(/[。；;，,\n]/u).at(-1);
    const after = text.slice(end, end + 40).split(/[。；;，,\n]/u)[0];
    const clause = before + ' ' + after;
    return !clause.match(terms) && (timeline || eventContext.test(clause));
  });
}

export function calendarConflict(calendar, answer, evidence = {}) {
  if (!calendar) return false;
  const text = clean(answer);
  const today = new Date(calendar.currentDate + 'T00:00:00Z');
  const dates = explicitDates(text);
  const standalone = [];
  for (const date of dates) {
    const before = text.slice(Math.max(0, date.start - 24), date.start);
    const after = text.slice(date.end, date.end + 24);
    const preceding = [...before.matchAll(terms)].at(-1);
    const following = [...after.matchAll(terms)][0];
    const left = preceding && before.slice(preceding.index + preceding[0].length);
    const right = following && after.slice(0, following.index);
    const labels = [];
    if (preceding && /^(?:[\s(*_`:为是的就正即恰好]|日期|is|exactly|'s date)*$/iu.test(left)) labels.push(preceding[0]);
    if (following && /^(?:[ \t(*_`是为就正即恰好]|is|exactly)*$/iu.test(right)) labels.push(following[0]);
    if (labels.length) {
      if (labels.some(label => !matches(date, shifted(today, offsetFor(label, today))))) return true;
    } else if (!/(?:发布于|更新于|刊登于|此前|往年|历史上|published\s+(?:on\s+)?|updated\s+(?:on\s+)?)[\s：:]*$/iu.test(before)) {
      standalone.push(date);
    }
  }
  if (!standalone.length || dates.some(date => calendar.relativeDates.some(({ date: target }) => matches(date, target)))) return false;
  return !recordedEvents(text, standalone, evidence);
}

export function staleCalendarEvidence(calendar, entries) {
  if (!calendar) return false;
  const dates = entries.flatMap(({ title, excerpt }) => explicitDates(clean(`${title ?? ''}\n${excerpt ?? ''}`)));
  return dates.length > 0 && !dates.some(date =>
    matches(date, calendar.currentDate) || calendar.relativeDates.some(({ date: target }) => matches(date, target)));
}
