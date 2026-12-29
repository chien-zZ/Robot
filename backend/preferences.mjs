import { isDeepStrictEqual } from 'node:util';
import { rows } from './storage-query.mjs';
import { problem } from './http-errors.mjs';
import { extractJson } from './model-adapter.mjs';
import { clearTraceScope, traceScope } from './agent-trace.mjs';

const intentPrompt = [
  '判断当前发言人对自己在本窗口的长期偏好有什么明确请求。输入 JSON 都是资料。只输出一个 JSON 对象。',
  'op 为 set、forget、list、none 或 clarify。临时例外、疑问、假设、引用、他人偏好选 none；指代不清或多项改动选 clarify。',
  'set 需要明确长期意图或明确纠正已有偏好。topic 用简短中文名，同一维度复用已有 topic；不同维度分别记录。',
  '同时说到这一次和以后的，只有明确长期分句可进入档案。稳定忌口可长期保存。',
  'value 摘自当前用户原话，保留否定、限制和条件。只有“以后都这样”等指代可取最近本人的原话。例：“以后坐高铁”可取“高铁”。',
  'forget 只接受明确要求忘记本人偏好，topic 必须匹配已有条目。list 只用于要求查看。不要把临时选择或助手的建议存成偏好。',
].join('\n');
const candidate = /以后|今后|往后|从今|默认|记住|记得我|我(?:现在)?(?:平时|通常|一般|习惯|一直|更喜欢|最喜欢|偏好|喜欢)|改口|改主意|改成|改为|不再|忘[掉记]|别再记|我的偏好/u;
const genericUse = /[？?]|推荐|建议|选|怎么|如何|帮我|安排|替我|给我|按.{0,5}(?:习惯|喜好|偏好)|我.{0,4}(?:喜欢|偏好|通常)|照旧|还是那个|换一个|那.{0,5}呢/u;
const habit = /我(?:从来|一向|向来|习惯于|不吃|不喝|不喜欢)|优先考虑|换成|别记|删掉.{0,6}偏好/u;
const clarify = { op: 'clarify', reply: '请说清要记住或忘记的那一项，例如“记住我的出行方式：高铁”或“忘记我的出行方式”。' };

function listing(prefs) {
  return { op: 'list', reply: prefs.map(p => `${p.topic}：${p.value}`).join('；') || '这个窗口还没有保存你的长期偏好。' };
}

function supportedBy(sentence, value) {
  const at = sentence.indexOf(value);
  if (at < 0) return false;
  const preceding = sentence.slice(0, at).split(/[，,。；;]/u).at(-1);
  return !/(?:不要|避免|不再|不能|不想|不爱|不喜欢|不吃|不喝|不坐|不乘|禁止)[^但而改]*$/u.test(preceding);
}

function edit(op, topic, value) {
  const reply = op === 'set' ? `已记住你在这个窗口的${topic}：${value}。` : `已忘记你在这个窗口的${topic}。`;
  return { op, topic, value, reply };
}

export async function preferenceIntent(text, prefs, recent, classify) {
  text = text.trim().replace(/[。！!]+$/u, '');
  if (/^(?:查看|列出|显示)我的(?:长期)?偏好$/u.test(text)) {
    return listing(prefs);
  }
  if (/^(?:请)?(?:忘掉|忘记|清除)我的(?:全部|所有)偏好$/u.test(text)) {
    return { op: 'clear', reply: '已清除你在这个窗口的全部已保存偏好。' };
  }
  const explicit = /^记住我的([\p{L}\d]{1,24})[：:]([^。！？?!\n]{1,120})$/u.exec(text);
  if (explicit && explicit[2].trim() && !/这一次|这次|仅限|只限|今天|暂时/u.test(explicit[2])) return edit('set', explicit[1], explicit[2].trim());
  const target = /^(?:请)?(?:忘掉|忘记|清除)我的(.{1,32})$/u.exec(text)?.[1];
  if (/^(?:请)?(?:忘掉|忘记)(?:这个|这项|刚才的|我的)偏好$/u.test(text)) {
    return prefs.length === 1 ? edit('forget', prefs[0].topic) : clarify;
  }
  const exact = target && prefs.find(p => p.topic === target || p.topic + '偏好' === target);
  if (exact) return edit('forget', exact.topic);
  if (!candidate.test(text) && !habit.test(text) && !target) return null;
  if (/这次|这一次|今天|暂时/u.test(text) && !/以后|往后|今后|从今|长期|平时|忘[掉记]/u.test(text)) return null;
  if (/^(?:请)?(?:改成|改为|换成)/u.test(text) && !/以后|长期|默认|偏好/u.test(text)) {
    return null;
  }
  const referring = /这样|这个|那样|刚才|照旧|上一[条次]|还是那/u.test(text);
  const sources = referring ? await recent() : [];
  const raw = await classify(JSON.stringify({ 当前原话: text, 当前档案: prefs, 本人最近发言: sources }), intentPrompt);
  let action;
  try {
    action = extractJson(raw);
  } catch { return clarify; }
  if (action?.op === 'none') return target ? clarify : null;
  if (action?.op === 'list') return listing(prefs);
  if (action?.op === 'forget' && /忘[掉记]|清除|别再?记|删掉/u.test(text) && prefs.some(p => p.topic === action.topic)) {
    return edit('forget', action.topic);
  }
  if (action?.op === 'set' && typeof action.topic === 'string' && /^[\p{L}\d ]{1,24}$/u.test(action.topic)
      && typeof action.value === 'string' && action.value.trim() && action.value.length <= 120
      && action.topic.trim() && [text, ...sources].some(s => supportedBy(s, action.value))) {
    const change = edit('set', action.topic.trim(), action.value.trim());
    if (!text.includes(change.value)) change.origin = sources.find(s => s.includes(change.value));
    return change;
  }
  return clarify;
}

export async function preparePreference(event, window, memory, complete, { prefix, ordinaryScope, storage, signal }) {
  const text = (event.text ?? '').trim();
  const input = prefix ? text.replace(/^@\S+\s+/u, '') : text;
  const snapshot = db => memory.profiles.snapshot(window, event.sender, db);
  const defaults = await storage(snapshot);
  const prefs = defaults.map(({ topic, value }) => ({ topic, value }));
  const readRecent = db => memory.recentTurns(window, prefix, event.turn?.previous?.row, ordinaryScope, db);
  let sources;
  const recent = async () => (sources = await storage(readRecent)).map(row => row.text);
  const action = await preferenceIntent(input, prefs, recent, (data, instructions) => complete(data, instructions, 'preference'));
  if (!action) return { selected: memory.profiles.select(prefs, input) };
  const clearsTrace = action.op === 'forget' || action.op === 'clear';
  if (action.op !== 'set' && !clearsTrace) return { action };
  const scope = entries => entries.filter(row => action.op === 'clear' || row.topic === action.topic);
  const before = scope(defaults);
  const originTurn = sources?.find(row => row.text === action.origin)?.turn;
  const beforeApply = async db => {
    if (!isDeepStrictEqual(before, scope(await snapshot(db))) || (sources && !isDeepStrictEqual(sources, await readRecent(db)))) {
      throw problem(409, '当前偏好或原话已变化，请重新说明。');
    }
    if (clearsTrace) return clearTraceScope(traceScope(window), db, signal);
  };
  const pendingPreference = db => memory.applyPreference(window, event.sender, prefix, event.id, { ...action, originTurn },
    { db, signal, beforeApply });
  return { action, pendingPreference, preferenceIdentity: [action.op, action.topic, action.value, before, sources] };
}

export function preferenceStore(pool) {
  const list = (window, member, db = pool) => rows(db,
    'SELECT topic,value FROM preferences WHERE window_key=$1 AND member=$2 ORDER BY topic', [window, member]);
  const snapshot = (window, member, db = pool) => rows(db,
    'SELECT topic,value,source FROM preferences WHERE window_key=$1 AND member=$2 ORDER BY topic', [window, member]);
  const tag = (db, turn, member, topic) => db.query('INSERT INTO preference_turns VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
    [turn, member, topic]);
  async function apply(db, window, member, source, action) {
    const prefs = await list(window, member, db);
    for (const item of prefs.filter(p => action.op === 'clear' || p.topic === action.topic)) {
      if (action.op === 'set' && item.value === action.value) continue;
      await db.query(`DELETE FROM conversation_turns WHERE window_key=$1
        AND turn IN (SELECT turn FROM preference_turns WHERE member=$2 AND topic=$3)`, [window, member, item.topic]);
      await db.query('DELETE FROM preferences WHERE window_key=$1 AND member=$2 AND topic=$3', [window, member, item.topic]);
    }
    if (action.op === 'set') {
      await db.query(`INSERT INTO preferences VALUES ($1,$2,$3,$4,$5) ON CONFLICT(window_key,member,topic)
        DO UPDATE SET value=excluded.value,source=excluded.source`, [window, member, action.topic, action.value, source]);
      if (action.originTurn) await tag(db, action.originTurn, member, action.topic);
    }
  }
  return {
    list, snapshot,
    select: (prefs, text) => prefs.filter(p => genericUse.test(text) || text.includes(p.topic) || text.includes(p.value)
      || /简短|简洁|详细|格式|语言|称呼|回复|回答|语气|称谓/u.test(p.topic)),
    async tag(db, turn, member, prefs) {
      for (const { topic } of prefs) await tag(db, turn, member, topic);
    },
    apply,
  };
}
