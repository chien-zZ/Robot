import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { compareRows, measured } from './general-compare.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const group = 'durable-web';
const catalogs = new Set(['00A-v2', '00A-v3']);
const axes = { overall: 'status', task: 'taskStatus', overhead: 'overheadStatus' };
const unavailable = { missing: '缺失', unsupported: '不支持', not_applicable: '不适用' };
const labels = { pass: '通过', fail: '失败', error: '执行错误', ...unavailable };
const axisLabels = { overall: '总体', task: '任务', overhead: '开销', execution: '执行' };
const counterLabels = { intentCalls: '意图模型调用', answerCalls: '回答模型调用', tools: '工具执行', writes: '业务写入净变化',
  latencyMs: '响应耗时（毫秒）', costUsd: '费用（美元）' };
const nonempty = value => typeof value === 'string' && Boolean(value.trim());
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const local = path => !/^(?:[\\/]{2}|[a-z][\w+.-]*:\/\/)/iu.test(path);

function index(run) {
  if (run?.schemaVersion !== 1 || !catalogs.has(run.catalogVersion) ||
    (Object.hasOwn(run, 'group') && run.group !== group) || Object.hasOwn(run, 'split') ||
    !nonempty(run.startedAt) || !Number.isFinite(Date.parse(run.startedAt)) || !Array.isArray(run.results) || !run.results.length) {
    throw Error('报告格式、目录版本或运行分组不兼容。');
  }
  const rows = new Map();
  for (const row of run.results) {
    const p = row?.provenance;
    if (rows.has(row?.id)) throw Error(`重复场景编号 ${row.id}`);
    if (!nonempty(row?.id) || !nonempty(row.question) || !object(row.expected?.task) || !object(row.expected?.overhead) ||
      ![p?.adapter, p?.probe, p?.catalog, p?.selector, p?.protocol, p?.defaultMode].every(nonempty) ||
      typeof p.binding !== 'boolean' || ![true, false, null].includes(p.travelStep) ||
      (p.upload != null && !nonempty(p.upload.filename)) || !Object.values(axes).every(key => Object.hasOwn(labels, row[key]))) {
      throw Error(`缺少有效编号、预期、来源或分项结果 ${row?.id ?? ''}`);
    }
    rows.set(row.id, row);
  }
  return rows;
}

function source({ question, expected, provenance: p }) {
  const { adapter, probe, catalog, fixture, transport, selector, protocol, binding, defaultMode, travelStep } = p;
  return { adapter, file: p.file ?? probe, probe, catalog, fixture, transport, selector, protocol, binding, defaultMode, travelStep,
    uploadFilename: p.upload?.filename ?? null, question, expected };
}

function summarizeAxis(rows, key) {
  const counts = { total: rows.length, measured: 0, ...Object.fromEntries(Object.keys(labels).map(status => [status, 0])) };
  for (const row of rows) {
    counts[row[key]]++;
    if (measured(row[key])) counts.measured++;
  }
  return counts;
}

function counter(rows, key, byKind = false) {
  const counts = { measured: 0, missing: 0, unsupported: 0, not_applicable: 0 };
  const kinds = new Map();
  let total = 0;
  for (const row of rows) {
    const value = row.observed?.[key];
    const entries = object(value) && byKind ? Object.entries(value) : [['', value]];
    const valid = byKind ? object(value) && entries.every(([, item]) => Number.isSafeInteger(item) && (key === 'writes' || item >= 0))
      : Number.isFinite(value) && value >= 0;
    if (!valid) {
      counts[Object.hasOwn(unavailable, value?.state) ? value.state : 'missing']++;
      continue;
    }
    counts.measured++;
    for (const [name, item] of entries) {
      total += item;
      if (byKind) kinds.set(name, (kinds.get(name) ?? 0) + item);
    }
  }
  return { ...counts, total: counts.measured ? total : null, ...(byKind && { byKind: counts.measured ? Object.fromEntries(kinds) : null }) };
}

export function summarize(run, previous, paths = {}) {
  const after = index(run);
  const before = previous && index(previous);
  const identity = ({ catalogVersion, startedAt, runtime }, rows) => ({ catalogVersion, startedAt, runtime, rows });
  if (previous && isDeepStrictEqual(identity(run, after), identity(previous, before))) throw Error('重复输入同一次运行。');
  const rows = run.results;
  const metrics = Object.fromEntries(Object.entries(axes).map(([axis, key]) => [axis, summarizeAxis(rows, key)]));
  const counters = Object.fromEntries(['intentCalls', 'answerCalls', 'tools', 'writes'].map(key =>
    [key, counter(rows, key, key === 'tools' || key === 'writes')]));
  const comparison = before ? Object.fromEntries(Object.entries(axes).map(([axis, key]) =>
    [axis, compareRows(before, after, source, row => row?.[key])])) : null;
  const measurements = { latencyMs: counter(rows, 'latencyMs'), costUsd: counter(rows, 'costUsd'),
    liveModelQuality: { state: 'unsupported', status: 'pending', reason: '脚本模型仅评估运行行为，真实模型质量待验证。' } };
  return { ...run, group, metrics, report: { schemaVersion: 1, ...paths, previousVersion: previous?.catalogVersion ?? null,
    counters, measurements, comparison } };
}

const cell = value => String(value).replace(/[\r\n]+/gu, ' ').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('|', '&#124;');
const list = values => values.map(cell).join('、') || '无';
const json = value => cell(JSON.stringify(value) ?? '缺失');

export function markdown(run) {
  const { current, previous, comparison, counters, measurements, previousVersion } = run.report;
  const lines = ['# 00A 通用智能体评测', '', `${run.catalogVersion} · ${cell(run.startedAt)}`, '', `输入 ${cell(current)}`, '',
    '| 分项 | 实测 / 总数 | 通过 | 失败 | 执行错误 | 缺失 | 不支持 | 不适用 |', '| --- | --- | --- | --- | --- | --- | --- | --- |'];
  for (const [axis, c] of Object.entries(run.metrics)) lines.push(`| ${axisLabels[axis]} | ${c.measured} / ${c.total} | ${c.pass} | ${c.fail} | ` +
    `${c.error} | ${c.missing} | ${c.unsupported} | ${c.not_applicable} |`);
  lines.push('', '## 实测计数', '', '| 指标 | 合计 | 实测轮次 | 缺失 | 不支持 | 不适用 |', '| --- | --- | --- | --- | --- | --- |');
  for (const [key, c] of Object.entries({ ...counters, latencyMs: measurements.latencyMs, costUsd: measurements.costUsd })) {
    lines.push(`| ${counterLabels[key]} | ${c.total ?? '—'} | ${c.measured} | ${c.missing} | ${c.unsupported} | ${c.not_applicable} |`);
  }
  for (const key of ['tools', 'writes']) lines.push('', `${counterLabels[key]}明细 ${json(counters[key].byKind)}`);
  lines.push('', measurements.liveModelQuality.reason, '', '## 对照', '');
  if (!comparison) lines.push('本次生成基线报告。');
  else {
    lines.push(`${previousVersion} · ${cell(previous)}`, '', `来源或预期变化（不可比） ${list(comparison.overall.changedSources.map(row => row.id))}`,
      '', `新增 ${list(comparison.overall.added)}，移除 ${list(comparison.overall.removed)}`, '');
    for (const [axis, diff] of Object.entries(comparison)) {
      lines.push(`- ${axisLabels[axis]} · ${diff.comparableIds.length} 轮可比。回归 ${list(diff.regressions.map(row => row.id))}。` +
        `丢失覆盖 ${list(diff.lostCoverage)}。已移除或替换的失败 ${list(diff.removedFailures)}。`);
    }
  }
  lines.push('', '## 逐轮结果与失败原因', '', '| 编号 | 任务 | 开销 | 总体 |', '| --- | --- | --- | --- |');
  for (const row of run.results) {
    lines.push(`| ${cell(row.id)} | ${labels[row.taskStatus]} | ${labels[row.overheadStatus]} | ${labels[row.status]} |`);
  }
  lines.push('');
  for (const row of run.results) {
    for (const [axis, reasons] of Object.entries(row.failures ?? {})) {
      for (const reason of reasons) lines.push(`- ${cell(row.id)} · ${axisLabels[axis]} · ${cell(reason.id)} · ` +
        (reason.reason ? cell(reason.reason) : `预期 ${json(reason.expected)}，实测 ${json(reason.actual)}`));
    }
  }
  return lines.join('\n') + '\n';
}

function load(path, seen) {
  if (!local(path)) throw Error('仅支持本地报告文件。');
  const file = realpathSync(path);
  if (!local(file) || !statSync(file).isFile()) throw Error('仅支持本地报告文件。');
  if (seen.has(file)) throw Error('重复输入同一报告文件。');
  seen.add(file);
  return JSON.parse(readFileSync(file, 'utf8'));
}

function fresh(python) {
  const args = ['-B', 'backend/tests/disposable_postgres.py', process.execPath, '--test', '--test-reporter=tap',
    'backend/tests/eval-general-web.test.mjs'];
  const { status, stdout, stderr, error } = spawnSync(python, args, { cwd: root, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, windowsHide: true });
  const output = /^# 00A report (.+?)[\r ]*$/mu.exec(stdout ?? '')?.[1];
  if (status !== 0 || !output) throw Error(`宿主测量失败（退出 ${status ?? '未知'}）\n${error?.message ?? ''}\n${stderr ?? ''}\n${stdout ?? ''}`);
  return output;
}

function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    previous: { type: 'string', multiple: true }, run: { type: 'boolean' }, python: { type: 'string' },
  } });
  const [previous] = values.previous ?? [];
  if (values.previous?.length > 1 || positionals.length !== Number(!values.run) || (values.python && !values.run)) {
    throw Error('用法：node backend/eval/general-report.mjs <results.json 或 --run> [--previous <results.json>] [--python <解释器>]');
  }
  const seen = new Set();
  const prior = previous && load(previous, seen);
  if (prior) index(prior);
  const current = values.run ? fresh(values.python ?? 'python') : positionals[0];
  const display = file => relative(root, resolve(file)).replaceAll('\\', '/');
  const run = summarize(load(current, seen), prior, { current: display(current), previous: previous ? display(previous) : null });
  const tmp = join(root, 'tmp');
  mkdirSync(tmp, { recursive: true });
  const output = mkdtempSync(join(tmp, 'eval-00a-report-'));
  writeFileSync(join(output, 'results.json'), JSON.stringify(run, null, 2) + '\n');
  writeFileSync(join(output, 'report.md'), markdown(run));
  console.log(output);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); }
  catch (error) { console.error(error.message); process.exitCode = 2; }
}
