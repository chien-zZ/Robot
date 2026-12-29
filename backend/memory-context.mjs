// All inputs are ordered, accepted turns from one authorized conversation.
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const common = new Set('的 了 是 和 有 吗 呢 那 我 你 我们 多少 什么 这个 那个 最初 当时 现在 最后 最先 之前 后来'.split(' '));
const memberPrefix = /^\[群成员 [0-9a-f]+\] /u;
const decision = /改为|改成|改订|调整|取消|更正|决定|定为|定在|约定|确认|以.+为准/u;
const noteSources = new WeakMap();

export function memoryNote(content, userSources = []) {
  const message = { role: 'user', content };
  noteSources.set(message, userSources);
  return message;
}

export function userTextSources(message) {
  return noteSources.get(message) ?? (message.role === 'user' && typeof message.content === 'string' ? [message.content] : []);
}

function words(text) {
  const segments = segmenter.segment(text.replace(memberPrefix, '').slice(0, 1500).normalize('NFKC').toLowerCase());
  return [...new Set(Array.from(segments).filter(s => s.isWordLike && !common.has(s.segment)).map(s => s.segment))].slice(0, 32);
}

function clip(text, limit, terms = []) {
  if (text.length <= limit) return text;
  const prefix = text.match(memberPrefix)?.[0] ?? '';
  const body = text.slice(prefix.length);
  const found = terms.map(term => body.indexOf(term)).filter(index => index >= 0);
  const width = limit - prefix.length - 2;
  const start = found.length ? Math.max(0, Math.min(Math.min(...found) - Math.floor(width / 3), body.length - width)) : 0;
  return prefix + (start ? '…' : '') + body.slice(start, start + width) + (start + width < body.length ? '…' : '');
}

function evidence(rows, terms) {
  if (!terms.length) return [];
  const matches = rows.map(row => {
    const text = (row.question.replace(memberPrefix, '') + ' ' + row.reply).normalize('NFKC').toLowerCase();
    return { row, terms: terms.filter(term => text.includes(term)) };
  });
  const weights = new Map(terms.map(term => {
    const count = matches.filter(match => match.terms.includes(term)).length;
    return [term, Math.log(1 + rows.length / (1 + count))];
  }));
  const ranked = matches.filter(hit => hit.terms.length).map(hit => ({
    ...hit, score: hit.terms.reduce((sum, term) => sum + weights.get(term), 0),
  })).sort((a, b) => b.score - a.score || b.row.turn - a.row.turn);
  if (!ranked.length) return [];
  // Reserve space for both ends of a relevant timeline, including repeated revisions.
  const relevant = ranked.filter(hit => hit.score >= ranked[0].score * 0.6);
  const timeline = relevant.toSorted((a, b) => a.row.turn - b.row.turn);
  const selected = [...new Set([timeline[0], timeline.at(-1), ...ranked])].slice(0, 5);
  return selected.sort((a, b) => a.row.turn - b.row.turn).map(({ row, terms }) => ({
    来源: row.turn, 用户: clip(row.question, 300, terms), 助手: clip(row.reply, 220, terms),
  }));
}

function digest(rows) {
  const summaries = [];
  // Keep a decision and an open item per chronological block, with source and speaker intact.
  const size = Math.ceil(rows.length / 6);
  for (let i = 0; i < rows.length; i += size) {
    const block = rows.slice(i, i + size);
    const change = block.findLast(r => decision.test(r.question));
    const pending = block.findLast(r => /待定|未确定|尚未|待确认|还没/u.test(r.question));
    const selected = block.filter(r => r === change || r === pending);
    for (const row of selected.length ? selected : [block.at(-1)]) {
      summaries.push({ 来源: row.turn, 用户: clip(row.question, 100), 助手: clip(row.reply, 75) });
    }
  }
  return summaries;
}

export function buildContext(rows, question) {
  const query = words(question);
  const terms = query.length || !rows.length ? query : words(rows.at(-1).question);
  const recent = [];
  let remaining = 4800;
  let split = rows.length;
  while (split > 0 && recent.length < 16) {
    const row = rows[split - 1];
    const length = row.question.length + row.reply.length;
    if (length > remaining && recent.length) break;
    const q = length <= remaining ? row.question : clip(row.question, Math.max(3300, remaining - row.reply.length), terms);
    const a = length <= remaining ? row.reply : clip(row.reply, remaining - q.length, terms);
    recent.unshift({ role: 'user', content: q }, { role: 'assistant', content: a });
    remaining -= length;
    split--;
  }
  if (!split) return recent;
  const archive = rows.slice(0, split);
  const notes = { 分段摘要: digest(archive), 相关原文: evidence(archive, terms) };
  const userSources = [...notes.分段摘要, ...notes.相关原文].map(note => note.用户);
  return [memoryNote('本窗口较早的聊天资料（来源按时间递增）\n' + JSON.stringify(notes), userSources), ...recent];
}
