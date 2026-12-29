import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nodeResults, resolveOutcome } from './checks.mjs';
import { scenarios } from './scenarios-v1.mjs';

const version = 'clock-coverage-v1';
const file = 'backend/tests/web-answer.test.mjs';
const cases = [
  {
    historicalId: 'tool-mixed-clock-results',
    id: 'tool-clock-mixed-verified-output-v1',
    description: '保留同批三个取时调用的编号及成功或错误结果，最终回复仅含已核实的北京时间。',
    provenance: { adapter: 'node:test', file, selector: '同轮取时成功时仅回答已核实的时间并保留所有调用编号' },
  },
  {
    historicalId: 'tool-limit-rounds',
    id: 'tool-clock-bounded-closeout-v1',
    description: '模型持续重复请求取时时限制上游请求次数，已有取时结果但缺少最终答复时返回通用失败提示。',
    provenance: { adapter: 'node:test', file, selector: '控制自定义工具轮数，已取时但缺少最终答复时保留通用失败提示' },
  },
];
const labels = { pass: '通过', fail: '失败', pending: '待验证', error: '执行错误' };
const reasons = { missing: '缺少检查', skipped: '检查已跳过', runner: '检查进程不可用' };

function readHistory(root, path) {
  const raw = readFileSync(path);
  const report = JSON.parse(raw.toString('utf8'));
  const { schemaVersion, catalogVersion, split, startedAt, results } = report;
  if (schemaVersion !== 1 || catalogVersion !== '05A-v4' || split !== 'development' || !Array.isArray(results)) {
    throw Error(`需要 05A-v4 开发集的格式版本 1 报告（${path}）。`);
  }
  const rows = cases.map(({ historicalId }) => {
    const [row, duplicate] = results.filter(item => item?.id === historicalId);
    const original = scenarios.development.find(item => item.id === historicalId);
    if (!row || duplicate || row.area !== original.area || !Object.hasOwn(labels, row.status) ||
        !['adapter', 'file', 'selector'].every(key => row.provenance?.[key] === original.provenance[key])) {
      throw Error(`历史检查来源或状态无效（${path}，${historicalId}）。`);
    }
    return row;
  });
  const sha256 = createHash('sha256').update(raw).digest('hex');
  return { path: relative(root, resolve(path)), schemaVersion, catalogVersion, split, startedAt, sha256, rows };
}

function statusLabel({ status, reason }) {
  return labels[status] + (reason ? `（${reasons[reason] ?? reason}）` : '');
}

function markdown(report) {
  const { history, results } = report;
  const lines = [
    '# 05A 取时覆盖补充评测', '', `补充版本 \`${version}\`，运行时间 ${report.startedAt}。`, '',
    '可比检查 0 项。历史和本次执行使用不同编号与选择器，历史状态沿用原报告。', '',
    '## 历史记录', '',
    `- 早期报告 \`${history.previous.path}\``, `- 后续报告 \`${history.current.path}\``, '',
    '| 历史编号 | 早期状态 | 后续状态 | 原检查文件与选择器 |', '| --- | --- | --- | --- |',
  ];
  for (const previous of history.previous.rows) {
    const current = history.current.rows.find(row => row.id === previous.id);
    const { file, selector } = previous.provenance;
    lines.push(`| ${previous.id} | ${statusLabel(previous)} | ${statusLabel(current)} | \`${file}\` · ${selector} |`);
  }
  lines.push('', '## 本次执行', '');
  for (const { id, historicalId, description, provenance, ...outcome } of results) {
    lines.push(`- \`${id}\` · ${statusLabel(outcome)}。${description}`,
      `  对应历史编号 \`${historicalId}\`。当前检查 \`${provenance.file}\` · ${provenance.selector}。`);
  }
  lines.push('', '逐项执行记录见 `node.log`，输入摘要与来源见 `results.json`。', '');
  return lines.join('\n');
}

async function main(args) {
  if (args.length !== 2) throw Error('用法：node backend/eval/clock-coverage-v1.mjs <早期 results.json> <后续 results.json>');
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const [previous, current] = args.map(path => readHistory(root, path));
  const startedAt = new Date().toISOString();
  mkdirSync(join(root, 'tmp'), { recursive: true });
  const directory = mkdtempSync(join(root, 'tmp', 'eval-clock-coverage-'));
  const found = await nodeResults(root, cases, log => writeFileSync(join(directory, 'node.log'), log));
  const results = cases.map(item => ({ ...item, ...resolveOutcome(item, found) }));
  const report = {
    schemaVersion: 1, catalogVersion: version, startedAt, history: { previous, current }, comparableIds: [], comparableCount: 0, results,
  };
  writeFileSync(join(directory, 'results.json'), JSON.stringify(report, null, 2) + '\n');
  writeFileSync(join(directory, 'report.md'), markdown(report));
  console.log(`评测目录 ${relative(root, directory)}`);
  for (const result of results) console.log(`${result.id} · ${statusLabel(result)}`);
  console.log('可比检查 0 项');
  if (results.some(({ status }) => status !== 'pass' && status !== 'fail')) return 2;
  return Number(results.some(({ status }) => status === 'fail'));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
