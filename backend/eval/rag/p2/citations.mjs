import { passageFingerprint } from '../../../knowledge-history.mjs';
import { sourceList } from './evidence.mjs';

const divider = '\n\n资料来源\n';
const reference = /^\[([1-9]\d*)\] \[(.+)\]\((http:\/\/127\.0\.0\.1:\d+)\/\?citation=([a-f0-9]{32}:\d+)&start=(\d+)&end=(\d+)\)$/u;
const markers = /\[\d+\](?:[^\S\n]*\[\d+\])*/gu;
const units = '个工作日|工作日|小时|分钟|毫升|公斤|公里|千克|个月|天|年|月|日|元|周|次|米|张|份|人|晚|株|盘|点|升|克|%';
const decimal = String.raw`[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?`;
const numberPattern = new RegExp('(' + decimal + '|[零〇一二两三四五六七八九十百千万]+)\\s*(' + units + ')?', 'gu');

export function links(answer, origin) {
  const lines = (answer ?? '').split(divider);
  if (lines.length === 1) return [];
  return lines.slice(1).join('\n').split('\n').map((line, index) => {
    const match = reference.exec(line);
    if (!match || match[3] !== origin || +match[1] !== index + 1 || lines.length !== 2) return null;
    const [, , label, , identity, start, end] = match;
    return { identity, label: label.replace(/\\(.)/gu, '$1'), start: +start, end: +end,
      path: '/api/chat?citation=' + identity + '&start=' + start + '&end=' + end };
  });
}

export async function previews(row, http) {
  const result = [];
  for (const link of links(row.answer, row.origin)) {
    const hit = sourceList(row).find(s => s.document_id + ':' + s.ordinal === link?.identity);
    if (!hit) {
      result.push(null);
      continue;
    }
    const response = await http(link.path);
    const entry = { http: response.status };
    if (response.ok) {
      const data = await response.json();
      entry.fingerprint = passageFingerprint(data);
      if (entry.fingerprint === hit.fingerprint) entry.excerpt = data.text.slice(link.start, link.end);
    }
    result.push(entry);
  }
  return result;
}

function verifiedSource(row, link, index) {
  const preview = row.previews[index];
  const hit = sourceList(row).find(s => s.document_id + ':' + s.ordinal === link?.identity);
  if (!hit || preview?.http !== 200 || preview.fingerprint !== hit.fingerprint || passageFingerprint(hit) !== hit.fingerprint ||
      link.start !== 0 || link.end !== hit.text.length || preview.excerpt !== hit.text ||
      !row.calls.some(call => call.visible.includes(hit.id))) return null;
  const location = hit.page ? '第 ' + hit.page + ' 页' : hit.line_start
    ? '第 ' + hit.line_start + '–' + hit.line_end + ' 行' : '第 ' + hit.ordinal + ' 段';
  return link.label === hit.filename + ' · ' + location ? hit : null;
}

const clean = text => text.trim().replace(/^更正：/u, '').replace(/^[。！？；，\s]+|[。！？；，\s]+$/gu, '');
function quantities(text) {
  const result = [];
  for (const [, raw, unit] of text.normalize('NFKC').matchAll(numberPattern)) {
    if (unit || /\d/u.test(raw)) result.push(raw.replaceAll(',', '') + (unit ?? ''));
  }
  return result;
}

const unitOf = value => value.match(new RegExp('(?:' + units + ')$', 'u'))?.[0];
const families = ['天 日 周 小时 分钟 年 月 个月', '毫升 升', '公斤 千克 克', '公里 米'].map(group => group.split(' '));

function mismatch(value, available) {
  if (available.includes(value)) return false;
  const unit = unitOf(value);
  if (!unit || !/\d/u.test(value)) return false;
  return !available.some(other => {
    const sourceUnit = unitOf(other);
    if (!sourceUnit || !/\d/u.test(other)) return true;
    return unit !== sourceUnit && families.some(group => group.includes(unit) && group.includes(sourceUnit));
  });
}

function classify(statement, sources) {
  if (!statement || sources.some(s => !s)) return 'invalid';
  if (!sources.length) return 'uncited';
  const values = quantities(statement);
  const available = sources.flatMap(s => quantities(s.text));
  if (values.some(value => mismatch(value, available))) return 'quantity_mismatch';
  if (sources.length === 1 && clean(sources[0].text.split('\n').slice(1).join('\n')) === statement) return 'exact';
  return 'unknown';
}

export function citationReview(row, item) {
  const body = (row.answer ?? '').split(divider)[0];
  const refs = links(row.answer, row.origin);
  const resolved = refs.map((link, index) => verifiedSource(row, link, index));
  const claims = [], used = new Set(), goldKeys = [];
  let cursor = 0, integrity = 0, gold = 0;
  function add(text, numbers) {
    const statement = clean(text);
    if (!statement && !numbers.length) return;
    const sources = numbers.map(n => resolved[n - 1] ?? null);
    for (const [i, source] of sources.entries()) {
      used.add(numbers[i]);
      if (!source || !statement) continue;
      integrity++;
      if (item.groups.flat().includes(source.key)) {
        gold++;
        goldKeys.push(source.key);
      }
    }
    claims.push({ statement, numbers, quantities: quantities(statement), support: classify(statement, sources),
      adjacent: sources.map(s => s && ({ key: s.key, excerpt: s.text, quantities: quantities(s.text) })) });
  }
  for (const match of body.matchAll(markers)) {
    const parts = clean(body.slice(cursor, match.index)).split(/[。！？；\n]+/u);
    for (const part of parts.slice(0, -1)) add(part, []);
    const numbers = [...match[0].matchAll(/\[(\d+)\]/gu)].map(m => /^[1-9]\d*$/u.test(m[1]) ? Number(m[1]) : 0);
    add(parts.at(-1), numbers);
    cursor = match.index + match[0].length;
  }
  for (const part of body.slice(cursor).split(/[。！？；\n]+/u)) add(part, []);
  const count = claims.reduce((sum, claim) => sum + claim.numbers.length, 0);
  const orphan = refs.filter((_, i) => !used.has(i + 1)).length;
  const complete = item.groups.length > 0 && item.groups.every(group => group.some(key => goldKeys.includes(key)));
  return { claims, count, orphan, integrity, gold, complete,
    exact: claims.length > 0 && claims.every(claim => claim.support === 'exact') && !orphan };
}
