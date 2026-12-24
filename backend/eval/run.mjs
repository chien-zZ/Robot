import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { evaluate } from './checks.mjs';
import { compareRows } from './general-compare.mjs';
import { catalogVersion, memoryResult, retiredMemory, scenarios } from './scenarios-v1.mjs';

const statuses = { pass: '通过', fail: '失败', error: '执行错误', pending: '待验证' };
const reasons = {
  unsupported: '后续版本能力', missing: '缺少检查', skipped: '检查已跳过', runner: '检查进程不可用',
  'refusal-unassessed': '证据轮次为空，仅凭上下文无法判断是否正确拒答',
};
const schemaVersion = 1;
const compatibleCatalogs = new Set(['05A-v1', '05A-v2', '05A-v3', catalogVersion]);
const nonempty = value => typeof value === 'string' && value.trim().length > 0;

function validRow(row) {
  if (!nonempty(row?.id) || !nonempty(row.area) || !nonempty(row.status) || !Object.hasOwn(statuses, row.status)) return false;
  const { adapter, file, selector, target } = row.provenance ?? {};
  if (adapter === 'unsupported') return row.status === 'pending' && nonempty(target);
  return [adapter, file, selector].every(nonempty);
}

function indexRun(run, split) {
  const rows = run?.results;
  if (run?.schemaVersion !== schemaVersion || !compatibleCatalogs.has(run.catalogVersion) ||
      typeof split !== 'string' || !Object.hasOwn(scenarios, split) || run.split !== split ||
      !Array.isArray(rows) || !rows.every(validRow) ||
      new Set(rows.map(row => row.id)).size !== rows.length) {
    throw Error('报告格式、场景版本或运行分组不兼容。');
  }
  return new Map(rows.map(row => [row.id, row]));
}

function source({ area, provenance: { adapter, file, selector } }) {
  return { area, adapter, file, selector };
}

export function compare(previous, current) {
  const before = indexRun(previous, current?.split);
  const after = indexRun(current, current?.split);
  return {
    previousCatalogVersion: previous.catalogVersion, currentCatalogVersion: current.catalogVersion,
    ...compareRows(before, after, source),
  };
}

function comparisonLines(comparison) {
  const { previous, previousCatalogVersion, currentCatalogVersion, comparableIds, regressions, coverageChanges } = comparison;
  const list = ids => ids.join('、') || '无';
  const describe = ({ id, from, to }) => `- ${id} · ${statuses[from] ?? '未收录'} → ${statuses[to] ?? '未收录'}`;
  const origin = ({ area, adapter, file, selector }) => [area, adapter, file, selector].filter(Boolean).join(' · ');
  const lines = [
    '', `## 对照报告 ${previous}（${previousCatalogVersion} → ${currentCatalogVersion}）`, '',
    `- 场景集合${comparison.scenarioSetChanged ? '已变化' : '未变'}`,
    `- 新增场景：${list(comparison.added)}`,
    `- 移除场景：${list(comparison.removed)}`,
    `- 已移除或替换的失败检查（不代表修复）：${list(comparison.removedFailures)}`,
    `- 丢失覆盖：${list(comparison.lostCoverage)}`,
  ];
  for (const { id, before, after } of comparison.changedSources) {
    lines.push(`- 检查来源或选择器变化（不可比）：${id} · ${origin(before)} → ${origin(after)}`);
  }
  const summary = comparableIds.length ? '可比场景中未发现回归。' : '没有可比场景。';
  lines.push('', `### 回归（仅限 ${comparableIds.length} 个可比场景）`, '',
    ...(regressions.length ? regressions.map(describe) : [summary]),
    '', '### 覆盖变化', '', ...(coverageChanges.length ? coverageChanges.map(describe) : ['无覆盖变化。']));
  return lines;
}

export function report(run) {
  const title = run.split === 'development' ? '开发集' : '留出集';
  const lines = [
    `# 05A 本地评测 · ${title}`, '', `场景版本 ${run.catalogVersion} · ${run.startedAt}`, '',
    ...Object.entries(statuses).map(([key, label]) => `- ${label} ${run.counts[key]}`), '',
    '| 场景 | 结果 | 检查来源 |', '| --- | --- | --- |',
  ];
  for (const { id, provenance, status, reason } of run.results) {
    const { file, selector, target } = provenance;
    const label = statuses[status] + (reason ? `（${reasons[reason]}）` : '');
    lines.push(`| ${id} | ${label} | ${target ?? [file, selector].join(' · ')} |`);
  }
  for (const { id, status, reason } of run.outsideCatalog ?? []) {
    lines.push('', `冻结集外（不计入统计）：${id} · ${statuses[status]}（${reasons[reason]}）。`);
  }
  if (run.comparison) lines.push(...comparisonLines(run.comparison));
  lines.push('', 'Node 明细见 `node.log`，知识库与差旅沙箱明细见 `pytest.log`。');
  return lines.join('\n') + '\n';
}

export function summarize(split, startedAt, results) {
  const counts = Object.fromEntries(Object.keys(statuses).map(key => [key, results.filter(row => row.status === key).length]));
  const outsideCatalog = split === 'held-out' ? [{ ...retiredMemory, ...memoryResult(retiredMemory.provenance) }] : [];
  return { schemaVersion, catalogVersion, split, startedAt, results, counts, outsideCatalog };
}

async function main() {
  const { values } = parseArgs({ options: { 'held-out': { type: 'boolean' }, previous: { type: 'string' }, python: { type: 'string' } } });
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const split = values['held-out'] ? 'held-out' : 'development';
  const startedAt = new Date().toISOString();
  const previous = values.previous && JSON.parse(readFileSync(values.previous, 'utf8'));
  if (values.previous) indexRun(previous, split);
  mkdirSync(join(root, 'tmp'), { recursive: true });
  const directory = mkdtempSync(join(root, 'tmp', 'eval-05a-'));
  console.log(`评测目录 ${relative(root, directory)}`);
  const python = values.python ? resolve(values.python) : undefined;
  const current = summarize(split, startedAt, await evaluate(root, directory, scenarios[split], python));
  if (values.previous) current.comparison = { previous: relative(root, resolve(values.previous)), ...compare(previous, current) };
  writeFileSync(join(directory, 'results.json'), JSON.stringify(current, null, 2) + '\n');
  writeFileSync(join(directory, 'report.md'), report(current));
  for (const [key, label] of Object.entries(statuses)) console.log(`${label} ${current.counts[key]}`);
  return current.counts.error ? 2 : Number(current.counts.fail > 0);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
