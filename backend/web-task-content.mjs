import { toolEvidenceData } from './tool-result.mjs';
import { resultPathValue, validResultKey } from './task-result-schema.mjs';
import { webCalendar } from './web-calendar.mjs';

// Never harvest fragments from a collection of candidates or an undeclared field.
function* facts(root, schema, value = root, path = []) {
  if (typeof value === 'string' || typeof value === 'number') {
    if (resultPathValue(root, path, schema) !== undefined) yield { path, text: String(value) };
    return;
  }
  if (!value || typeof value !== 'object' || path.length >= 12) return;
  if (Array.isArray(value)) {
    if (value.length === 1) yield* facts(root, schema, value[0], [...path, 0]);
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    if (validResultKey(key)) yield* facts(root, schema, child, [...path, key]);
  }
}

function* evidence(sources, reads) {
  for (const ref of sources) {
    const { result, offer, resultSchema } = reads.get(ref);
    for (const fact of facts(toolEvidenceData(result), offer?.resultSchema ?? resultSchema)) yield { ref, ...fact };
  }
}

// Identifier and numeric tokens must remain intact even when adjacent to prose.
const atoms = /[\p{Script=Latin}\p{N}_+-]+(?:[.:/][\p{Script=Latin}\p{N}_+-]+)*/gu;
const safeText = /^[\p{L}\p{M}\p{N}\p{Zs}\p{Ps}\p{Pe}\p{Pi}\p{Pf}_+，。；：、,.:()!?！？%-]+$/u;
const words = new Intl.Segmenter('und', { granularity: 'word' });
const opaque = token => !/^[a-z]+$/u.test(token);
const maxFragments = 32;

// Lexical witnesses only. Do not treat word overlap as a semantic verdict.
function* fragments(text) {
  const prose = text.replace(atoms, token => opaque(token) ? ' '.repeat(token.length) : token);
  for (const { segment, index, isWordLike } of words.segment(prose)) {
    if (!isWordLike) continue;
    if (segment.length >= 2) yield { index, quote: segment };
    // Adjacent characters also cover scripts where word segmentation may split a phrase.
    if (!/\p{Script=Latin}/u.test(segment)) {
      for (let i = index; i < index + segment.length; i++) {
        const quote = prose.slice(i, i + 2);
        if (/^\p{L}{2}$/u.test(quote)) yield { index: i, quote };
      }
    }
  }
}

export function contentSupport(value, question, sources, reads, calendar) {
  if (typeof value !== 'string' || !value || value.trim() !== value || value.length > 1000) return;
  const dates = calendar?.relativeDates ?? [];
  if (dates.some(item => item.date === value)) return { kind: 'date', dates: dates.filter(item => item.date === value) };
  if (!safeText.test(value)) return;
  const records = [...evidence(sources, reads)];
  const identifiers = new Map();
  for (const record of records) {
    for (const token of record.text.match(atoms) ?? []) {
      if (opaque(token) && !identifiers.has(token)) identifiers.set(token, record);
    }
  }
  const known = new Set([question, ...dates.map(item => item.date)].join('\n').match(atoms));
  const tokens = new Set((value.match(atoms) ?? []).filter(opaque));
  for (const token of tokens) if (!identifiers.has(token) && !known.has(token)) return;
  const witnesses = new Map();
  let end = 0;
  for (const { quote, index } of fragments(value)) {
    if (index < end || witnesses.has(quote)) continue;
    const fact = records.find(item => item.text.includes(quote));
    if (!fact && !question.includes(quote)) continue;
    witnesses.set(quote, fact ? { quote, ref: fact.ref, path: fact.path } : { quote, source: 'user' });
    end = index + quote.length;
    if (witnesses.size >= maxFragments) break;
  }
  const excerpts = [...witnesses.values()];
  const wholeFact = excerpts.some(item => item.ref && records.some(record => record.text === item.quote));
  // An opaque reference alone never supports a descriptive claim.
  if (excerpts.length < 2 && !(wholeFact && tokens.size)) return;
  for (const quote of tokens) {
    const fact = identifiers.get(quote);
    if (fact && excerpts.length < maxFragments) excerpts.push({ quote, ref: fact.ref, path: fact.path });
  }
  if (excerpts.some(item => item.ref)) return { kind: 'text', excerpts };
}

export function contentKind(...args) {
  return contentSupport(...args)?.kind;
}

export function validTaskContent(step, args, outcomes, options) {
  const declarations = options.content?.[step.id];
  if (!declarations) return true;
  const calendar = webCalendar(options.taskGoal);
  return Object.entries(declarations).every(([key, kind]) =>
    contentKind(args[key], options.taskGoal, step.dependsOn, outcomes, calendar) === kind);
}
