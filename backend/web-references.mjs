import MarkdownIt from 'markdown-it';

// Normalize only citation tokens. Full-text normalization could change an excerpt or URL.
function citationMarkers(text) {
  return text.replace(/[\[［][ \t　]*([SＳ]?[\d０-９]+)[ \t　]*[\]］]/gu, (_, id) => '[' + id.normalize('NFKC') + ']');
}

const sourceRow = /^[ \t]*(?:[-*+][ \t]+)?\[(\d+)\][ \t:：]*([^\[\]\r\n]*?)((?:\[S?\d+\][ \t]*)+)[。.]?$/u;
const sourceHeading = /^[\s#*]*(?:(?:参考|搜索|网页|资料)?来源|参考(?:链接|资料|文献)|sources?|references?)[\s*：:]*$/iu;

function listRows(lines) {
  const rows = new Set();
  let previous;
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    if (!/^\s*\[\d+\]\s+\S/u.test(line)) {
      previous = undefined;
      continue;
    }
    if (previous !== undefined) rows.add(previous).add(index);
    previous = index;
  }
  return rows;
}

function resolveNumbers(draft, numbers, bind, positions) {
  const ids = new Set(positions.values());
  const lines = draft.split(/\r?\n/u);
  const rows = new Map();
  for (const [index, line] of lines.entries()) {
    const row = sourceRow.exec(line);
    if (!row) continue;
    const [, number, label, targets] = row;
    if (!label && !targets.includes('S')) continue; // Adjacent numeric citations.
    const [id, other] = new Set(targets.match(/S?\d+/gu));
    if (other || !ids.has(id) || unsupportedLinks(label, {})) return '';
    bind(number, id);
    rows.set(index, id);
    lines[index] = label + '[' + id + ']';
  }
  if ([...numbers.values()].includes(null)) return '';
  const list = listRows(lines);
  const resolved = lines.map((line, index) => line.replace(/\[(\d+)\](?!\()/gu, (marker, number, offset) => {
    if (!line.slice(0, offset).trim() && list.has(index)) return marker;
    const id = numbers.size ? numbers.get(number) : positions.get(number);
    return ids.has(id) ? '[' + id + ']' : marker;
  }).replace(/(\[S\d+\])(?:[ \t]*\1)+/gu, '$1'));

  // Drop a redundant model bibliography only when the body retains every bound reference.
  let end = resolved.length;
  while (end && (rows.has(end - 1) || !resolved[end - 1].trim())) end--;
  if (end && sourceHeading.test(resolved[end - 1])) end--;
  const body = resolved.slice(0, end).join('\n').trim();
  if (rows.size && body && [...rows].every(([index, id]) => index >= end && body.includes('[' + id + ']'))) return body;
  return resolved.join('\n').replace(/\n\n(?:搜索|网页)来源\n((?:\[S\d+\]\s*)+)$/u, '\n\n$1').trim();
}

// A numbered marker is a proposed citation. Only an approved S reference can render it.
function resolveDraft(draft, evidence) {
  const numbers = new Map();
  const links = new Map();
  for (const { url, id, callId } of evidence) {
    if (!callId) continue;
    links.set(url, links.has(url) ? null : id);
  }
  draft = citationMarkers(draft);
  if (!links.size) return draft;
  const bind = (number, id) => {
    if (numbers.has(number) && numbers.get(number) !== id) numbers.set(number, null);
    else numbers.set(number, id);
  };
  for (const [url, id] of [...links].sort(([left], [right]) => right.length - left.length)) {
    if (!id) continue;
    const escaped = RegExp.escape(url);
    const link = new RegExp('\\[([^\\]\\n]*)\\]\\(' + escaped + '\\)(?:\\[(\\d+)\\](?!\\())?', 'gu');
    const literal = new RegExp('(?<![\\w./=])' + escaped + '(?=\\[(?:S)?\\d+\\]|[\\s)\\]。，、；）！？]|[.,;!?](?=\\s|$)|$)', 'gu');
    draft = draft.replace(link, (original, label, alias) => {
      if (alias) bind(alias, id);
      if (/^S\d+$/u.test(label)) return label === id ? '[' + id + ']' : original;
      if (/^\d+$/u.test(label)) bind(label, id);
      else if (label !== url) return label + '[' + id + ']';
      return '[' + id + ']';
    }).replace(literal, '[' + id + ']');
  }
  const positions = new Map(evidence.filter(item => links.get(item.url) === item.id)
    .map(item => [String(item.position ?? item.id.slice(1)), item.id]));
  return resolveNumbers(draft, numbers, bind, positions);
}

// Match the Web renderer, including auto-linked domains and Markdown reference links.
const markdown = new MarkdownIt({ html: false, breaks: true, linkify: true });
markdown.linkify.set({ fuzzyLink: true });
markdown.validateLink = url => /^https?:\/\//iu.test(url);

// Keep Markdown examples byte-for-byte intact when translating citations in the surrounding prose.
function protectCode(text) {
  const saved = [];
  let prefix = '\uE000';
  while (text.includes(prefix)) prefix += '\uE000';
  const mask = value => prefix + (saved.push(value) - 1) + '\uE001';
  const lines = text.split('\n');
  for (const block of markdown.parse(text, {})) {
    if (!['code_block', 'fence'].includes(block.type)) continue;
    for (let i = block.map[0]; i < block.map[1]; i++) lines[i] = mask(lines[i]);
  }
  const masked = lines.join('\n').replace(/(?<!\x60)(\x60+)(?!\x60)[\s\S]*?(?<!\x60)\1(?!\x60)/gu, mask);
  const restore = value => value.replace(new RegExp(prefix + '(\\d+)\uE001', 'gu'), (_, index) => saved[index]);
  return { masked, restore };
}

export function citationText(text) {
  return /[\x60~]|^(?:    |\t)/mu.test(text) ? protectCode(text).masked : text;
}

export function referenceDraft(text, evidence) {
  const { masked, restore } = protectCode(text);
  return restore(resolveDraft(masked, evidence));
}

export function exactTarget(url) {
  const { links } = renderedReferences(url);
  return links.length === 1 && links[0] === markdown.normalizeLink(url);
}

function renderedReferences(text) {
  const links = [];
  const numbered = [];
  let label = '';
  let prose = '', inLink = false;
  for (const block of markdown.parse(text, {})) {
    for (const token of block.children ?? []) {
      if (token.type === 'link_open') {
        links.push(token.attrGet('href'));
        inLink = true;
        label = '';
      } else if (token.type === 'link_close') {
        const number = label.trim().normalize('NFKC');
        if (/^\d+$/u.test(number)) numbered.push([number, links.at(-1)]);
        inLink = false;
      } else if (inLink && ['text', 'code_inline'].includes(token.type)) label += token.content;
      else if (token.type === 'softbreak' || token.type === 'hardbreak') prose += '\n';
      else if (!inLink && token.type === 'text') {
        prose += token.content;
        // Explicit www hosts may use a suffix outside the parser's built-in list.
        for (const [domain] of token.content.matchAll(/(?<![\w./])www\.[\w.-]+\.[a-z]{2,}(?:\/[^\s<>，。]*)?/giu)) links.push('http://' + domain);
      }
    }
    prose += '\n';
  }
  return { links, prose, numbered };
}

export function unsupportedLinks(draft, { question = '', sources = [], allowEvidence = false }) {
  const provided = new Set([question, ...sources].flatMap(text => renderedReferences(text).links));
  const { links, prose, numbered } = renderedReferences(draft);
  if (links.some(link => !provided.has(link))) return true;
  if (numbered.some(([number, href]) => !sources[Number(number) - 1] || markdown.normalizeLink(sources[Number(number) - 1]) !== href)) return true;
  if (/\]\(\s*(?!https?:\/\/)[^\s)]+/iu.test(prose)) return true;
  const normalized = citationMarkers(prose);
  if ((!allowEvidence || normalized !== prose) && /\[S\d+\]/u.test(normalized)) return true;
  if (/https?:\/\//iu.test(prose)) return true;
  const lines = normalized.split('\n');
  for (const index of listRows(lines)) lines[index] = lines[index].replace(/^\s*\[\d+\]/u, '');
  const body = lines.join('\n');
  for (const [, number] of body.matchAll(/\[(\d+)\]/gu)) {
    if (!sources[Number(number) - 1]) return true;
  }
  return /\n\n(?:网页|搜索)来源\n/u.test(citationText(draft)) && !sources.length;
}

export function renderReferences(draft, entries, question, limit) {
  if (unsupportedLinks(draft, { question, allowEvidence: true })) return;
  const urls = [...new Set(entries.map(entry => entry.url))];
  const numbers = new Map(entries.map(({ id, url }) => [id, urls.indexOf(url) + 1]));
  const { masked, restore } = protectCode(draft);
  if (/\[R\d+\]/u.test(masked)) return;
  const markers = [...masked.matchAll(/\[(S\d+)\]/gu)].map(match => match[1]);
  const visible = [...renderedReferences(draft).prose.matchAll(/\[(S\d+)\]/gu)].map(match => match[1]);
  if (markers.join() !== visible.join() || markers.some(id => !numbers.has(id))) return;
  const body = restore(masked.replace(/\[(S\d+)\]/gu, (_, id) => '[' + numbers.get(id) + ']'));
  if (!urls.length) return body;
  const footer = urls.map((url, index) => '[' + (index + 1) + '] ' + url).join('\n');
  const text = body + '\n\n搜索来源\n' + footer;
  if (text.length > limit || unsupportedLinks(text, { question, sources: urls })) return;
  const links = renderedReferences(text).links.slice(-urls.length);
  if (urls.every((url, index) => links[index] === markdown.normalizeLink(url))) return text;
}
