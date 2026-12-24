import { mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compare } from './run.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const splits = { development: '开发集', 'held-out': '留出集' };
const statuses = { pass: '通过', fail: '失败', error: '执行错误', pending: '待验证' };
const areas = new Map(Object.entries({
  knowledge: '知识', memory: '记忆', tools: '工具', travel: '差旅', future: '后续能力',
}));
const measurements = {
  cost: null,
  latency: null,
  recovery: null,
  reasons: {
    cost: '05A 未记录调用用量或费用',
    latency: '05A 仅记录运行开始时间，未测量响应耗时',
    recovery: '05A 未记录恢复尝试及成功次数，无法计算恢复率',
  },
};

function load(path, seen) {
  if (/^(?:[\\/]{2}|[a-z][\w+.-]*:\/\/)/i.test(path) || basename(path) !== 'results.json') {
    throw Error('请逐一指定本地 results.json 路径。');
  }
  const file = realpathSync(path);
  if (/^[\\/]{2}/.test(file) || !statSync(file).isFile()) throw Error('输入必须是本地文件。');
  if (seen.has(file)) throw Error('重复输入同一文件。');
  seen.add(file);
  const run = JSON.parse(readFileSync(file, 'utf8'));
  const timestamp = run?.startedAt;
  if (typeof timestamp !== 'string' || !Number.isFinite(Date.parse(timestamp)) ||
      new Date(timestamp).toISOString().replace('.000Z', 'Z') !== timestamp.replace('.000Z', 'Z')) {
    throw Error('startedAt 必须是有效的 05A UTC 时间。');
  }
  if (!Array.isArray(run.results) || !run.results.length) throw Error('缺少有效的场景列表。');
  const outsideCatalog = run.outsideCatalog === undefined ? [] : run.outsideCatalog;
  if (!Array.isArray(outsideCatalog) || outsideCatalog.some(row => row?.status !== 'pending')) {
    throw Error('冻结集外只能包含待验证项。');
  }
  // Validate even a single run through 05A, including duplicate IDs across both lists.
  const all = { ...run, results: [...run.results, ...outsideCatalog] };
  compare(all, all);
  const select = ({ id, area, status, provenance, reason }) => ({ id, area, status, provenance, reason });
  return {
    source: relative(root, file).replaceAll('\\', '/'),
    schemaVersion: run.schemaVersion, catalogVersion: run.catalogVersion, split: run.split, startedAt: timestamp,
    results: run.results.map(select), outsideCatalog: outsideCatalog.map(select),
  };
}

function counts(rows) {
  const total = rows.length;
  const values = { pass: 0, fail: 0, error: 0, pending: 0 };
  for (const row of rows) values[row.status]++;
  return { total, measured: values.pass + values.fail, ...values };
}

function summarize(run, index, sorted) {
  const previous = sorted[index - 1];
  const groups = Object.entries(Object.groupBy(run.results, row => row.area));
  return {
    ...run, counts: counts(run.results), measurements,
    areas: Object.fromEntries(groups.map(([area, rows]) => [area, counts(rows)])),
    comparison: previous ? { previous: previous.source, ...compare(previous, run) } : null,
  };
}

export function consolidate(paths) {
  if (!paths.length) throw Error('请至少提供一个本地 results.json 路径。');
  const seen = new Set();
  const groups = { development: [], 'held-out': [] };
  for (const path of paths) {
    try {
      const run = load(path, seen);
      groups[run.split].push(run);
    } catch (error) {
      throw Error(`${path}：${error.message}`, { cause: error });
    }
  }
  for (const split of Object.keys(groups)) {
    groups[split].sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
    groups[split] = groups[split].map(summarize);
  }
  return { schemaVersion: 1, report: '05B', splits: groups };
}

const cell = value => String(value).replace(/[\r\n]+/g, ' ').replaceAll('|', '&#124;').replaceAll('<', '&lt;');
const list = ids => ids.map(cell).join('、') || '无';
const areaLabel = area => areas.get(area) ?? cell(area);
const origin = ({ adapter, file, selector, target }) => [adapter, file, selector, target].filter(Boolean).map(cell).join(' · ');

function changes(diff) {
  if (!diff) return ['本组首份报告，无前次对照。'];
  const lines = [
    `与同组前次报告 ${cell(diff.previous)} 对照，共 ${diff.comparableIds.length} 个可比场景。`, '',
    `- 回归（通过 → 失败）：${diff.comparableIds.length ? list(diff.regressions.map(row => row.id)) : '无可比场景'}`,
    `- 新增场景：${list(diff.added)}；移除场景：${list(diff.removed)}`,
    `- 丢失覆盖：${list(diff.lostCoverage)}`,
    `- 已移除或替换的失败检查（不能认定已修复）：${list(diff.removedFailures)}`,
  ];
  for (const { id, before, after } of diff.changedSources) {
    const describe = item => `${areaLabel(item.area)} · ${origin(item)}`;
    lines.push(`- 来源变化（不可比）：${cell(id)} · ${describe(before)} → ${describe(after)}`);
  }
  return lines;
}

function runLines(run) {
  const lines = [
    `### ${run.startedAt} · ${run.catalogVersion}`, '', `输入文件：${cell(run.source)}`, '',
    '| 领域 | 实测 / 总数 | 通过 | 失败 | 执行错误 | 待验证 |', '| --- | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const [name, c] of [['本次合计', run.counts], ...Object.entries(run.areas)]) {
    lines.push(`| ${areaLabel(name)} | ${c.measured} / ${c.total} | ${c.pass} | ${c.fail} | ${c.error} | ${c.pending} |`);
  }
  lines.push('', ...changes(run.comparison), '');
  for (const row of run.outsideCatalog) {
    const reason = row.reason === 'refusal-unassessed' ? '证据轮次为空，无法判断是否正确拒答' : row.reason;
    lines.push(`冻结集外待验证（不计入统计）：${cell(row.id)} · ${cell(reason ?? '未提供原因')} · ${origin(row.provenance)}`, '');
  }
  lines.push('<details>', '<summary>查看场景及检查来源</summary>', '',
    '| 场景 | 领域 | 结果 | 适配器 · 文件 · 选择器或目标 |', '| --- | --- | --- | --- |');
  for (const row of run.results) {
    const result = statuses[row.status] + (row.reason ? `（${cell(row.reason)}）` : '');
    lines.push(`| ${cell(row.id)} | ${areaLabel(row.area)} | ${result} | ${origin(row.provenance)} |`);
  }
  return [...lines, '', '</details>', ''];
}

export function markdown(data) {
  const lines = [
    '# 05B 离线评测汇总', '',
    '实测覆盖按通过与失败之和计数。执行错误和待验证仅计入总数。各组按时间升序排列，只比较同组相邻两次运行。', '',
    '## 所有运行均缺少的测量', '',
    ...Object.values(measurements.reasons).map(reason => `- 未测量（null）：${reason}。`), '',
  ];
  for (const [split, label] of Object.entries(splits)) {
    const runs = data.splits[split];
    lines.push(`## ${label}（${runs.length} 次）`, '');
    if (!runs.length) lines.push('未提供本组报告。', '');
    for (const run of runs) lines.push(...runLines(run));
  }
  return lines.join('\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const data = consolidate(process.argv.slice(2));
    const content = markdown(data);
    mkdirSync(join(root, 'tmp'), { recursive: true });
    const directory = mkdtempSync(join(root, 'tmp', 'eval-05b-'));
    writeFileSync(join(directory, 'report.json'), JSON.stringify(data, null, 2) + '\n');
    writeFileSync(join(directory, 'report.md'), content);
    console.log(`汇总目录 ${directory}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
