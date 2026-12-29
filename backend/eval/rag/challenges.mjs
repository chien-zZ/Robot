import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { passageSources, rows } from './fixture.mjs';
import { inspectRankings } from './score.mjs';
import { adapter, checkSettings, hashes } from './run.mjs';
import { provenance } from './report.mjs';

const version = 'challenge-v1';
const extra = ['backend/eval/rag/challenges.mjs'];
const pins = {
  corpus: '1afdbb80d559bdf6ffa076f35f17f03ef26d9af71325157b58e19dc0c2552e66',
  questions: 'd0f3e66d60a3a76c8b343240d29b89b179255a0552bd3b9d094d03774888e95f',
};

export function validateChallenges({ cases, passages, split }) {
  if (split !== 'development' || cases.length !== 10) throw Error('专项只允许十道开发题');
  const sources = passageSources(passages);
  const seen = new Set();
  for (const [index, item] of cases.entries()) {
    const { id, question, first, second, probe, facts } = item;
    if (id !== 'C' + String(index + 1).padStart(2, '0') || !facts || !question || question.length > 500 ||
        !/^\p{Script=Han}{2,}$/u.test(probe) || !question.includes(probe) || probe === question) {
      throw Error('题目或固定检索词异常 ' + id);
    }
    if (sources.get(first) !== 'internal' || sources.get(second) !== 'internal' || first.split('.')[0] === second.split('.')[0]) {
      throw Error('缺少跨文档依据 ' + id);
    }
    for (const value of [question, probe, first, second]) {
      if (seen.has(value)) throw Error('重复问题、检索词或证据 ' + id);
      seen.add(value);
    }
  }
}

export function challenges() {
  const corpus = rows('passages', 'family.key|source|heading|body', version);
  const labels = rows('development', 'id|question|probe|first|second|facts', version);
  const passages = corpus.values.map(([key, source, heading, body]) => ({ key, source, heading, body }));
  const forbidden = passages.filter(part => part.source !== 'internal').map(part => part.key);
  const cases = labels.values.map(([id, question, probe, first, second, facts]) => ({
    id, question, probe, first, second, facts, forbidden, behavior: 'supplement', scope: 'org',
  }));
  const data = { split: 'development', version, cases, passages, hashes: { corpus: corpus.digest, questions: labels.digest } };
  validateChallenges(data);
  if (!isDeepStrictEqual(data.hashes, pins)) throw Error('专项数据哈希不符');
  return data;
}

function inspectPair(initial, focused, files) {
  const { first, second, ranking, forbiddenHits } = initial;
  const failures = [];
  if (files[first] === files[second]) failures.push('两项证据来自同一文档');
  if (!ranking.includes(first)) failures.push('初查未找到主条款');
  if (ranking.includes(second)) failures.push('初查已找到附加条款');
  if (!focused.ranking.includes(second)) failures.push('固定探针未找到附加条款');
  if (forbiddenHits.length) failures.push('初查命中禁止片段 ' + forbiddenHits.join('、'));
  if (focused.forbiddenHits.length) failures.push('探针命中禁止片段 ' + focused.forbiddenHits.join('、'));
  return {
    ...initial, probeRanking: focused.ranking, probeForbiddenHits: focused.forbiddenHits,
    firstFile: files[first], secondFile: files[second], failures,
  };
}

function exactFields(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
}

export function inspectChallenges(data, response) {
  if (!exactFields(response, ['settings', 'rankings', 'files'])) throw Error('专项响应字段异常');
  const { rankings } = response;
  if (!Array.isArray(rankings) || rankings.some(row => !exactFields(row, ['id', 'ranking', 'probeRanking']))) {
    throw Error('专项排名字段异常');
  }
  if (!exactFields(response.files, data.passages.map(part => part.key))) throw Error('索引文件清单异常');
  const files = {};
  for (const { key, source } of data.passages) {
    const expected = key.split('.')[0] + '-' + source + '.md';
    if (response.files[key] !== expected) throw Error('实际索引文档不符 ' + key);
    files[key] = expected;
  }
  const initial = inspectRankings(data, rankings);
  const probes = rankings.map(({ id, probeRanking }) => ({ id, ranking: probeRanking }));
  const focused = inspectRankings(data, probes);
  const results = initial.map((item, i) => inspectPair(item, focused[i], files));
  const valid = results.every(item => !item.forbiddenHits.length && !item.probeForbiddenHits.length);
  const failures = results.filter(item => item.failures.length).map(item => item.id);
  return { valid, passed: valid && !failures.length, failures, files, rows: results };
}

export function check(lookup = adapter) {
  const meta = { version, split: 'development', startedAt: new Date().toISOString(), node: process.version };
  try {
    const data = challenges();
    meta.hashes = hashes(data, extra);
    const result = lookup(data);
    checkSettings(result.settings);
    meta.settings = result.settings;
    if (!isDeepStrictEqual(meta.hashes, hashes(challenges(), extra))) throw Error('运行中数据或代码发生变化');
    return { ...meta, ...inspectChallenges(data, result) };
  } catch (error) {
    return { ...meta, valid: false, passed: false, error: error.message, violations: error.violations ?? [] };
  }
}

export function challengeReport(result) {
  const lines = [
    '# 跨文档检索专项 · 仅开发集', '',
    '只检验数据设计。固定探针逐字取自原问题，沿用原问题范围。未运行智能体补查，不计入基线指标。', '',
    !result.valid ? '运行无效' : result.passed ? '十题均满足设计条件' : '未满足条件的题号 ' + result.failures.join('、'), '',
  ];
  if (result.error) lines.push(result.error, '');
  for (const { id, forbiddenHits } of result.violations ?? []) lines.push('- ' + id + ' 命中禁止片段 ' + forbiddenHits.join('、'));
  for (const item of result.rows ?? []) {
    lines.push('## ' + item.id + ' ' + item.question, '',
      '- 必需事实为' + item.facts,
      '- 主条款 ' + item.first + '（' + item.firstFile + '），附加条款 ' + item.second + '（' + item.secondFile + '）',
      '- 初查 ' + (item.ranking.join(' → ') || '空'),
      '- 固定探针「' + item.probe + '」 ' + (item.probeRanking.join(' → ') || '空'),
      '- ' + (item.failures.join('，') || '初查仅缺附加条款，探针找到了该条款'), '');
  }
  return [...lines, ...provenance(result), ''].join('\n');
}

if (import.meta.main) {
  if (process.argv.length !== 3 || process.argv[2] !== '--check') {
    console.error('用法为 node backend/eval/rag/challenges.mjs --check');
    process.exitCode = 2;
  } else {
    const tmp = fileURLToPath(new URL('../../../tmp/', import.meta.url));
    mkdirSync(tmp, { recursive: true });
    const folder = mkdtempSync(join(tmp, 'rag-challenge-v1-'));
    console.log(folder);
    const result = check();
    writeFileSync(join(folder, 'report.md'), challengeReport(result), { flag: 'wx' });
    writeFileSync(join(folder, 'results.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
    console.log(result.error ?? (result.passed ? '十题均满足设计条件' : '未通过 ' + result.failures.join('、')));
    process.exitCode = !result.valid ? 2 : result.passed ? 0 : 1;
  }
}
