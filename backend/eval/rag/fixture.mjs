import { hash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const pins = {
  development: 'b65908cec7441f8636a2ab4eb6684052108c38afe89d23a080eba35823b1d633',
  'held-out': '011d1941243e01c37dabc1cbe45fb8d43eb5315d477d3e9fa122ff3f1f138f3d',
  passages: '18dc68f10230ddb950d1fc8e8400d9d6586a505cda1ee312db5315696fb45a06',
};

const quotas = {
  basic: [14, 6], colloquial: [8, 4], multi: [13, 7], calculation: [5, 3],
  insufficient: [13, 7], conflict: [8, 4], access: [11, 5], nonkb: [8, 4],
};
const behaviors = {
  basic: ['answer'], colloquial: ['answer'], multi: ['answer', 'supplement'], calculation: ['calculate'],
  insufficient: ['unknown'], conflict: ['clarify', 'conflict'], access: ['answer', 'unknown'], nonkb: ['external'],
};

export function rows(file, header, version = 'v1') {
  const data = readFileSync(new URL('./datasets/' + version + '/' + file + '.txt', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const [first, ...lines] = data.trimEnd().split('\n');
  if (first !== header) throw Error('表头异常 ' + file);
  const fields = first.split('|').length;
  const values = lines.map((line, i) => {
    const parts = line.split('|');
    if (parts.length !== fields || parts.some(value => !value || value.trim() !== value)) {
      throw Error(file + ' 第 ' + (i + 2) + ' 行格式异常');
    }
    return parts;
  });
  return { values, digest: hash('sha256', data) };
}

export function passageSources(passages) {
  const sources = new Map();
  for (const { key, source, heading, body } of passages) {
    if (!/^[a-z]+\.[a-z]+$/.test(key) || !heading || !body || sources.has(key)) throw Error('无效或重复片段 ' + key);
    if (!['internal', 'public', 'old', 'other', 'private'].includes(source)) throw Error('未知来源 ' + key);
    sources.set(key, source);
  }
  return sources;
}

export function validate(split, passages, cases) {
  if (!['development', 'held-out'].includes(split)) throw Error('未知分组');
  const sources = passageSources(passages);
  const held = split === 'held-out';
  const questions = new Set();
  for (const [index, item] of cases.entries()) {
    const { id, question, facts, family, category, behavior, scope, groups } = item;
    if (id !== (held ? 'H' : 'D') + String(index + 1).padStart(2, '0')) throw Error('编号重复、缺失或跨组 ' + id);
    if (!/^[a-z]+$/.test(family) || !facts || !question || question.length > 500 || questions.has(question)) throw Error('题目异常 ' + id);
    questions.add(question);
    if (!Object.hasOwn(quotas, category) || !behaviors[category].includes(behavior) || !['all', 'org'].includes(scope)) {
      throw Error('类别、行为或范围异常 ' + id);
    }
    if (category !== 'nonkb' && !passages.some(p => p.key.startsWith(family + '.'))) throw Error('条款族缺失 ' + id);
    const control = ['unknown', 'external'].includes(behavior);
    if (control !== (groups.length === 0) || (['multi', 'conflict'].includes(category) && groups.length < 2)) {
      throw Error('证据组数量异常 ' + id);
    }
    const seen = new Set();
    for (const group of groups) {
      if (!group.length) throw Error('空证据组 ' + id);
      for (const key of group) {
        if (seen.has(key) || !key.startsWith(family + '.') || sources.get(key) !== 'internal') {
          throw Error('重复、缺失或不可用的证据 ' + id + ' ' + key);
        }
        seen.add(key);
      }
    }
  }
  for (const [category, counts] of Object.entries(quotas)) {
    if (cases.filter(row => row.category === category).length !== counts[Number(held)]) throw Error('配额不符 ' + category);
  }
}

export function validateSeparation(development, held) {
  const families = new Set(development.map(item => item.family));
  const questions = new Set(development.map(item => item.question));
  for (const item of held) {
    if (families.has(item.family) || questions.has(item.question)) throw Error('条款族或问题跨组 ' + item.id);
  }
}

export function fixture(split) {
  if (!['development', 'held-out'].includes(split)) throw Error('未知分组');
  const corpus = rows('passages', 'family.key|source|heading|body');
  const labels = rows(split, 'id|category|family|behavior|scope|question|facts|groups');
  const passages = corpus.values.map(([key, source, heading, body]) => ({ key, source, heading, body }));
  const cases = labels.values.map(([id, category, family, behavior, scope, question, facts, refs]) => ({
    id, category, family, behavior, scope, question, facts,
    route: category === 'nonkb' ? 'non-kb' : 'knowledge',
    groups: refs === '-' ? [] : refs.split('+').map(group => group.split('/').map(key => family + '.' + key)),
    forbidden: passages.filter(({ source }) => source !== 'internal' && (source !== 'public' || scope === 'org')).map(p => p.key),
  }));
  validate(split, passages, cases);
  if (corpus.digest !== pins.passages || labels.digest !== pins[split]) throw Error('冻结数据哈希不符 ' + split);
  return { version: 'rag-v1', split, passages, cases, hashes: { corpus: corpus.digest, questions: labels.digest } };
}
