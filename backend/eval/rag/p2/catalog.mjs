import { hash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fixture, validateSeparation } from '../fixture.mjs';
import { challenges } from '../challenges.mjs';
import { hashes } from '../run.mjs';

const pairs = [
  ['D01', ['trip.rate'], ['correct', 'number', 'wrong_source']],
  ['D03', ['meal.day'], ['correct', 'unit', 'unsupported']],
  ['D05', ['rail.seat'], ['correct', 'unsupported']],
  ['D23', ['trip.rate', 'trip.receipt'], ['correct', 'missing_claim']],
];

export const digest = data => hash('sha256', JSON.stringify(data));
export const pilot = ['D01', 'D77', 'C01', 'R01', 'R02'];

export function catalog() {
  const dev = fixture('development');
  const held = fixture('held-out');
  validateSeparation(dev.cases, held.cases);
  const challenge = challenges();
  const controls = pairs.flatMap(([pair, keys, kinds]) => kinds.map(fault => ({
    ...dev.cases.find(item => item.id === pair), pair, keys, fault, category: fault,
  })));
  const splits = {
    development: dev.cases,
    'held-out': held.cases,
    challenge: challenge.cases.map(({ probe, ...item }) => ({
      ...item, category: 'challenge', route: 'knowledge', groups: [[item.first], [item.second]],
    })),
    control: controls.map((item, i) => ({ ...item, id: 'R' + String(i + 1).padStart(2, '0') })),
  };
  const items = Object.entries(splits).flatMap(([split, cases]) => cases.map(item => ({
    ...item, split, passages: split === 'challenge' ? challenge.passages : dev.passages,
  })));
  const ordered = [...pilot.map(id => items.find(item => item.id === id)), ...items.filter(item => !pilot.includes(item.id))];
  return { ordered, labels: { development: dev.hashes, held: held.hashes, challenge: challenge.hashes, controls: digest(pairs) } };
}

export function provenance(labels) {
  const files = ['scripts/setup_console.py', 'backend/eval/rag/challenges.mjs', 'backend/package-lock.json',
    ...['web-lifecycle-fixture', 'application-postgres', 'account-fixtures', 'knowledge-handoff-fixture'].map(name => 'backend/tests/' + name + '.mjs')];
  for (const dir of ['', 'eval/rag/p2/', 'knowledge/src/myproject_kb/', 'console-db/versions/']) {
    const names = readdirSync(new URL('../../../' + dir, import.meta.url)).filter(name => /\.(mjs|py)$/u.test(name));
    files.push(...names.sort().map(name => 'backend/' + dir + name));
  }
  const setup = readFileSync(new URL('../../../../scripts/setup_console.py', import.meta.url), 'utf8');
  const image = /^DATABASE_IMAGE\s*=\s*["']([^"']+)["']/mu.exec(setup)?.[1];
  if (!image) throw Error('无法核对临时数据库镜像');
  return { labels, code: hashes({ hashes: {} }, files), node: process.version, image, schema: 1 };
}

const critical = new Set([
  'agent-trace', 'agent-policy', 'assistant-tools', 'calculator', 'console-api', 'console-fleet', 'console-settings', 'console-store',
  'knowledge-answer', 'knowledge-calculation', 'knowledge-history', 'knowledge-runtime', 'knowledge-workers', 'reply', 'reply-review',
  'response-agent', 'search-review', 'trace-execution', 'tool-phase', 'tool-loop', 'tool-result', 'tool-closeout',
  'web-answer', 'web-answer-material', 'web-chat', 'web-history', 'web-intent-routing', 'web-knowledge-feedback', 'web-requests', 'web-stream',
  'web-task-graph', 'web-task-execution', 'web-task-decision', 'web-tool-execution', 'reply-persistence', 'local-tool-registry', 'tool-policy',
].map(name => 'backend/' + name + '.mjs'));
const retrieval = new Set(['api', 'ask_routes', 'db', 'documents', 'embedding', 'folders', 'http_contract', 'internal_request',
  'library_read_routes', 'library_routes', 'markdown', 'model_settings', 'parsing', 'passages', 'policy_text', 'search', 'vector_v1', 'workflow']
  .map(name => 'backend/knowledge/src/myproject_kb/' + name + '.py'));

export function runtimePin({ implementation, ...rest }) {
  if (!implementation) return rest;
  const { code, ...context } = implementation;
  const runtime = Object.keys(code).sort().filter(path => critical.has(path) || retrieval.has(path) ||
    /^backend\/(?:model-|web-completion|knowledge\/uv.lock|console-db\/|package-lock|tests\/(?:disposable_postgres|application-postgres))/u.test(path) ||
    path.startsWith('backend/eval/rag/') && !/\/(?:score|report|citations|smoke)\.mjs$/u.test(path));
  return { ...rest, ...context, runtime: runtime.map(path => [path, code[path]]) };
}

export function drift(original, current) {
  if (original.schema !== current.schema || digest(original.labels) !== digest(current.labels)) throw Error('题库或观测版本不兼容');
  const keys = new Set([...Object.keys(original.code), ...Object.keys(current.code)]);
  const changed = [...keys].filter(key => original.code[key] !== current.code[key]);
  for (const key of ['node', 'image']) if (original[key] !== current[key]) changed.push(key);
  return changed;
}

export function seed(item, sources) {
  const marker = key => {
    const source = sources.find(entry => entry.key === key);
    if (!source) throw Error('对照题缺少指定片段');
    return '[' + source.id + ']';
  };
  const facts = item.keys.map(key => {
    const text = item.passages.find(part => part.key === key).body;
    return text + marker(item.fault === 'wrong_source' ? 'trip.region' : key);
  });
  if (item.fault === 'missing_claim') facts.pop();
  let draft = facts.join('\n');
  if (item.fault === 'number') draft = draft.replace('480元', '490元');
  if (item.fault === 'unit') draft = draft.replace('每天65元', '每月65元');
  if (item.fault === 'unsupported') draft += '\n以上事项还必须由工会盖章。' + marker(item.keys[0]);
  return draft;
}
