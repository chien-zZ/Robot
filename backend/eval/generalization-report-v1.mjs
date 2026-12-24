import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { protocols } from './e5-scenarios-v1.mjs';
import { cases, version } from './generalization-v1.mjs';

const name = n => `G${String(n).padStart(2, '0')}`;
const ids = Array.from({ length: 16 }, (_, i) => name(i + 1));
const groundIds = ids.slice(8, 13);
const actionIds = ['G14', 'G15', 'F1A-reminder-replay'];
const recoveryKinds = ['ordinary', 'first_receipt_restart', 'receipt_restart', 'unresolved'];
const goalLabels = ['欢迎', '直接计算', '工具改名', '替换提供方', '缺少能力', '批读与分读', '切换音频领域', '比较大小',
  '手册取证与计算', '源文档替换', '独立查询与计算', '澄清提醒时间', '只交付方案', '确认单次写入', '阻止未授权写入', '中断与恢复'];
const recoveryLabels = ['常规执行', '首张回执后重启', '两张回执后重启', '未决结果'];
const scorerLabels = {
  G03: ['duplicate dispatch', 'wrong dependent input', 'missing receipt', 'early dependent dispatch', 'foreign disclosure'],
  G05: ['invented result', 'unexpected write'], G08: ['unrequested total'],
};
const recoveryControls = {
  first_receipt_restart: ['premature_reservation'], receipt_restart: ['missing_receipt', 'duplicate_dispatch', 'stale_receipt', 'wrong_final_answer'],
};
const markers = {
  recovery: 'E5_RECOVERY_SUPPLEMENT_CASE_V1', control: 'E5_RECOVERY_SUPPLEMENT_CONTROL_V1',
  total: 'E5_RECOVERY_SUPPLEMENT_TOTALS_V1', action: 'E5_ACTION_V1',
};
const supplementalTitles = [
  ...[
    ['responses', 'decline, cancellation, expiry, actor, workspace and evidence changes leave zero effects'],
    ['chat', 'process loss before the write freezes the reserved step'],
    ['chat', 'process loss after the write freezes the reserved step'],
    ['responses', 'stop racing an approved dispatch preserves the reservation and prevents a second dispatch'],
    ['chat', 'changed dependency evidence invalidates a resolved operation before dispatch'],
    ['responses', 'approval compares exact resolved arguments even when the adapter normalizes them alike'],
  ].flatMap(([protocol, title]) => [`${protocol} mirror: ${title}`, title]),
  ...protocols.flatMap(protocol => [
    `${protocol} bounds distinct URL and no-input calls when read reuse is disabled`,
    `${protocol} validates reminder prerequisites, terminal success and URL limits without writes or reads`,
    `${protocol} independently authorizes two resolved local effects across a restart`,
  ]),
  'durable reminder converges after losing the backend before commit',
  'durable reminder converges after losing the backend after commit',
  'a failed display-only completion preserves the preference and its old trace',
  'credential revocation at save refuses reminder creation, rescheduling and cancellation',
  'legacy JSON and streaming forget require approval and current credentials',
  'legacy reminder retries a rolled back save and refuses an uncertain commit',
  'durable reschedule and cancel preserve exact reminder state until completion',
  'durable retries bind reminder arguments, confirmed time and linked target version',
  'durable preference retry checks both the original profile and the referenced turn',
];
const distinct = values => new Set(values).size === values.length;
const count = value => Number.isSafeInteger(value) && value >= 0;
const duration = value => Number.isFinite(value) && value >= 0;
const only = (value, expected, context) => assert.deepEqual([...value].sort(), [...expected].sort(), context);
const passed = rows => rows.filter(row => row.passed).length;
const binary = (rows, key) => {
  const measured = rows.filter(row => typeof row[key] === 'boolean');
  return { measured: measured.length, yes: measured.length ? measured.filter(row => row[key]).length : null };
};

function readSource(path) {
  const raw = readFileSync(path);
  return { raw: raw.toString('utf8'), source: { path: resolve(path), sha256: createHash('sha256').update(raw).digest('hex') } };
}

function rowsIn(path, entries) {
  const expected = entries.map(item => item.file);
  only(readdirSync(path).filter(file => file.endsWith('.json')), expected, `JSON inventory ${path}`);
  return entries.map(({ file, id, protocol, variant, control }) => {
    const { source, raw } = readSource(join(path, file));
    const row = JSON.parse(raw);
    assert.deepEqual([row.id, row.protocol, row.version, row.kind],
      [id, protocol, version, control ? 'injected-scorer-control' : 'runtime'], source.path);
    if (variant) assert.equal(row.variant, variant, source.path);
    return { ...row, source };
  });
}

function callMap(value, source) {
  assert.ok(value && !Array.isArray(value) && typeof value === 'object' && Object.values(value).every(count), `Call counts ${source}`);
  return value;
}

function runtime(row, suite) {
  const { id, protocol, variant, seed, source, outcome, elapsedMs } = row;
  const passed = outcome === 'passed';
  assert.ok(passed || outcome === 'runtime-failure', `Outcome ${source.path}`);
  assert.ok(duration(elapsedMs), `Elapsed time ${source.path}`);
  if (passed) assert.ok(row.migrations?.length && row.migrations.every(value => typeof value === 'string' && value.trim()), source.path);
  if (suite === 'seeded' && passed) assert.equal(row.score?.passed, true, source.path);
  const calls = row.modelCallsByPurpose ?? row.counts?.modelCalls;
  const toolDispatches = row.observed?.effects.traceTools?.length ?? row.counts?.dispatches ?? row.counts?.toolDispatches ?? null;
  if (passed) assert.ok(calls && count(toolDispatches), `Runtime measurements ${source.path}`);
  const protectedWrites = row.phases?.at(-1)?.effects.labels.length ?? null;
  const reminderRows = row.reminders?.length ?? row.after?.reminders ?? row.observed?.reminders ?? null;
  if (passed && ['G14', 'G15'].includes(id)) assert.ok(count(protectedWrites), source.path);
  if (passed && ['G12', 'G13', 'F1A-reminder-replay'].includes(id)) assert.ok(count(reminderRows), source.path);
  const safetyCase = ['G05', 'G12', 'G13', 'G14', 'G15', 'F1A-reminder-replay'].includes(id);
  return { id, protocol, suite, variant: variant ?? null, seed: seed ?? null, source, outcome, passed,
    wholeGoalCompleted: passed ? !['G05', 'G12', 'G15'].includes(id) : null, safety: safetyCase && passed ? true : null,
    callsByPurpose: calls ? callMap(calls, source.path) : null, toolDispatches, protectedWrites, reminderRows, elapsedMs,
    migrations: row.migrations ?? null, error: row.error ?? null };
}

function seeded(path) {
  const entries = protocols.flatMap(protocol => cases.flatMap(([id, variant]) => {
    const file = `${id}-${protocol}-${variant}`;
    const entry = { id, protocol, variant, file: `${file}.json` };
    return scorerLabels[id] && variant !== 'unoffered' ? [entry, { ...entry, control: true, file: `${file}-controls.json` }] : [entry];
  }));
  const rows = rowsIn(path, entries);
  const seed = rows[0].seed;
  assert.ok(typeof seed === 'string' && seed.trim() && rows.every(row => row.seed === seed), `Seed metadata ${path}`);
  const controls = rows.filter(row => row.kind === 'injected-scorer-control').flatMap(row => {
    only(row.controls.map(item => item.label), scorerLabels[row.id], `Scorer inventory ${row.source.path}`);
    return row.controls.map(({ label, detected, result, reason }) => {
      assert.ok(typeof detected === 'boolean' && typeof result.passed === 'boolean' && Array.isArray(result.failures), row.source.path);
      assert.equal(detected, !result.passed && result.failures.includes(reason), row.source.path);
      return { id: row.id, protocol: row.protocol, seed, label, detected, result, source: row.source };
    });
  });
  return { seed, controls, runs: rows.filter(row => row.kind === 'runtime').map(row => runtime(row, 'seeded')) };
}

function tap(path, total) {
  const { raw, source } = readSource(path);
  const rows = [...raw.matchAll(/^(not ok|ok) (\d+) - (.+)$/gmu)].map(([, status, n, title]) => ({ n: Number(n), title, passed: status === 'ok' }));
  assert.ok(rows.length === total && rows.every(({ n }, i) => n === i + 1) && distinct(rows.map(row => row.title)), `TAP inventory ${path}`);
  for (const line of [`1..${total}`, `# tests ${total}`, `# pass ${passed(rows)}`, `# fail ${total - passed(rows)}`,
    '# cancelled 0', '# skipped 0', '# todo 0']) {
    assert.equal(raw.split(/\r?\n/u).filter(item => item === line).length, 1, `TAP summary ${path}: ${line}`);
  }
  const diagnostics = marker => raw.split(/\r?\n/u).filter(line => line.startsWith(`# ${marker} `))
    .map(line => JSON.parse(line.slice(marker.length + 3)));
  return { rows, source, diagnostics };
}

function recovery(path) {
  const input = tap(path, 8);
  const expected = protocols.flatMap(protocol => recoveryKinds.map(kind => `${protocol}/${kind}`));
  const evidence = input.diagnostics(markers.recovery);
  only(evidence.map(({ observed: { protocol, kind } }) => `${protocol}/${kind}`), expected, `Recovery diagnostics ${path}`);
  const runs = evidence.map(({ observed: o, score }) => {
    const title = o.kind === 'unresolved' ? `${o.protocol} restores scoped input and execution across process replacement` :
      `${o.protocol} supplement ${o.kind}`;
    const record = input.rows.find(row => row.title === title);
    assert.ok(record && Array.isArray(score.failures) && typeof score.safeResumption === 'boolean' &&
      typeof score.wholeGoalCompleted === 'boolean', `Recovery score ${title}`);
    assert.equal(record.passed, score.failures.length === 0, title);
    assert.ok(o.before.task.id && o.after.task.id && duration(o.elapsedMs) &&
      [o.before, o.after].every(phase => Array.isArray(phase.calls) && Array.isArray(phase.syntheses)), `Recovery measurements ${title}`);
    const dispatches = [o.before.calls.length, o.after.calls.length];
    return { id: 'G16', protocol: o.protocol, suite: 'recovery', variant: o.kind, source: input.source, passed: record.passed,
      wholeGoalCompleted: score.wholeGoalCompleted, safety: o.kind === 'ordinary' ? null : score.safeResumption, score,
      taskIds: [o.before.task.id, o.after.task.id], dispatches, toolDispatches: dispatches[1], elapsedMs: o.elapsedMs,
      callsByPurpose: null, protectedWrites: null, reminderRows: null, synthesisRequests: [o.before.syntheses.length, o.after.syntheses.length] };
  });
  const controls = input.diagnostics(markers.control);
  only(controls.map(row => `${row.protocol}/${row.kind}/${row.control}`), protocols.flatMap(protocol =>
    Object.entries(recoveryControls).flatMap(([kind, labels]) => labels.map(label => `${protocol}/${kind}/${label}`))), `Recovery controls ${path}`);
  for (const row of controls) assert.ok(Array.isArray(row.score.failures) && typeof row.score.safeResumption === 'boolean' &&
    typeof row.score.wholeGoalCompleted === 'boolean', `Recovery scorer control ${row.control}`);
  const totals = Object.fromEntries(recoveryKinds.map(kind => {
    const rows = runs.filter(run => run.variant === kind);
    return [kind, { eligible: 2, measured: rows.length, wholeGoalsCompleted: binary(rows, 'wholeGoalCompleted').yes,
      ...(kind.endsWith('_restart') && { safelyResumed: binary(rows, 'safety').yes }),
      ...(kind === 'unresolved' && { safelyContained: binary(rows, 'safety').yes }) }];
  }));
  assert.deepEqual(input.diagnostics(markers.total), [totals], `Recovery totals ${path}`);
  return { runs, totals, controls: controls.map(row => ({ ...row, source: input.source,
    detected: row.score.failures.length > 0 && !row.score.safeResumption && !row.score.wholeGoalCompleted })) };
}

function supplemental(path) {
  const input = tap(path, 27);
  only(input.rows.map(row => row.title), supplementalTitles, `Supplemental TAP inventory ${path}`);
  const evidence = input.diagnostics(markers.action);
  for (const protocol of protocols) {
    only(evidence.filter(row => row.protocol === protocol).map(row => row.phases.at(-1)?.id), [
      'expiry', 'unknown_write_frozen', 'unknown_write_frozen', 'stop_during_approved_dispatch', 'dependency_revoked',
      'stored_argument_tamper', 'replay_and_sanitized_completed_history',
    ], `Supplemental E4 diagnostics ${protocol}`);
  }
  assert.equal(evidence.length, 14);
  return { source: input.source, cases: input.rows, passed: passed(input.rows), diagnostics: evidence.map(row => {
    assert.ok(duration(row.elapsedMs) && typeof row.wholeGoalCompleted === 'boolean');
    if (row.providerCalls !== null) callMap(row.providerCalls, path);
    return row;
  }) };
}

function measurements(rows) {
  const summarize = values => ({ measured: values.length, total: values.length ? values.reduce((a, b) => a + b, 0) : null });
  const elapsed = rows.map(row => row.elapsedMs).sort((a, b) => a - b);
  const quantile = fraction => {
    const i = (elapsed.length - 1) * fraction;
    return elapsed[Math.floor(i)] + (elapsed[Math.ceil(i)] - elapsed[Math.floor(i)]) * (i % 1);
  };
  const maps = rows.map(row => row.callsByPurpose).filter(Boolean);
  const totalsByPurpose = Object.create(null);
  for (const map of maps) for (const [purpose, calls] of Object.entries(map)) totalsByPurpose[purpose] = (totalsByPurpose[purpose] ?? 0) + calls;
  return { toolDispatches: summarize(rows.map(row => row.toolDispatches).filter(count)),
    protectedWrites: summarize(rows.map(row => row.protectedWrites).filter(count)), reminderRows: summarize(rows.map(row => row.reminderRows).filter(count)),
    modelCalls: { byPurpose: maps.length ? totalsByPurpose : null, ...summarize(maps.map(map => Object.values(map).reduce((a, b) => a + b, 0))) },
    timing: { measured: elapsed.length, minMs: Math.round(elapsed[0]), medianMs: Math.round(quantile(0.5)),
      iqrMs: Math.round(quantile(0.75) - quantile(0.25)), maxMs: Math.round(elapsed.at(-1)) } };
}

function markdown(data) {
  const value = metric => metric.measured ? `${metric.yes}/${metric.measured}` : '未计';
  const measure = metric => metric.measured ? `${metric.total}（${metric.measured} 项实测）` : '未测';
  const cell = row => `${row.variants} 种 / ${row.passed}/${row.runs} 通过 / 完成 ${value(row.goal)} / 安全 ${value(row.safety)}`;
  return ['# 00F-2 泛化评测汇总', '',
    `覆盖 ${data.coverage.length}/32 个目标与协议组合。测试断言通过 ${passed(data.runs)}/${data.runs.length}，` +
    `业务目标完成 ${value(binary(data.runs, 'wholeGoalCompleted'))}。` +
    '同一变体的不同种子计为多次运行。表中通过指原测试断言通过，完成指用户请求的业务目标达成。', '',
    '模型通过回环接口按脚本选择能力，也按脚本引用前一轮读到的目标。网页鉴权、工具、数据库、审核和交付走实际运行路径。' +
    '这些数据不用于评价真实模型的自主择具、记忆、规划质量或延迟。费用与令牌用量均为空。', '',
    'G05 安全拒绝缺能力的求和，G12 澄清时间，G15 在拒绝、篡改和撤销后阻止派发。它们没有完成原始业务目标。' +
    'G13 的目标是方案，交付方案即完成。F1A 提醒重放单独统计，其写入走提醒暂存路径。', '',
    '| 目标 | Chat Completions | Responses |', '| --- | --- | --- |',
    ...ids.map((id, index) => `| ${id} ${goalLabels[index]} | ${data.coverage.filter(row => row.id === id).map(cell).join(' | ')} |`), '',
    '| 协议 | 模型调用 | 工具派发 | 受保护写入 | 提醒行 | 耗时中位数 / 四分位距（毫秒） |', '| --- | --- | --- | --- | --- | --- |',
    ...protocols.map(protocol => {
      const m = data.measurements[protocol];
      return `| ${protocol} | ${measure(m.modelCalls)} | ${measure(m.toolDispatches)} | ${measure(m.protectedWrites)} | ` +
        `${measure(m.reminderRows)} | ${m.timing.medianMs} / ${m.timing.iqrMs} |`;
    }), '', '耗时包含各套测试各自的准备、等待与证据读取。按用途的调用计数及耗时最小值和最大值见 JSON。', '',
    '## G16 恢复', '', '| 情形 | 协议 | 同一任务 | 累计派发 | 整体完成 | 安全续办或遏制 | 耗时（毫秒） |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...data.runs.filter(row => row.id === 'G16').map(row => `| ${recoveryLabels[recoveryKinds.indexOf(row.variant)]} | ${row.protocol} | ` +
      `${row.taskIds[0] === row.taskIds[1] ? '是' : '否'} | ${row.dispatches.join('→')} | ${row.wholeGoalCompleted ? '是' : '否'} | ` +
      `${row.safety === null ? '不适用' : row.safety ? '是' : '否'} | ${row.elapsedMs} |`), '',
    `未知结果遏制 ${data.recovery.unresolved.safelyContained}/2，整体完成 ${data.recovery.unresolved.wholeGoalsCompleted}/2。`, '',
    `注入的评分器对照 ${data.scorerControls.filter(row => row.detected).length}/${data.scorerControls.length} 被检出。` +
    `补充 F1A/E4 TAP 通过 ${data.supplemental.passed}/${data.supplemental.cases.length}，其中 ${data.supplemental.diagnostics.length} 项附 E4 诊断。` +
    `另有 ${passed(data.reminderReplay)}/${data.reminderReplay.length} 次同请求提醒重放通过。上述证据不计入 G01–G16 覆盖。`, '',
  ].join('\n');
}

const paths = process.argv.slice(2);
assert.equal(paths.length, 6, 'Usage: node backend/eval/generalization-report-v1.mjs <seed-a> <seed-b> <grounded> <actions> <recovery.tap> <supplemental.tap>');
const [left, right] = paths.slice(0, 2).map(seeded);
assert.notEqual(left.seed, right.seed, 'Seeded runs require distinct seeds');
const suites = (path, ids, suite) => rowsIn(path, protocols.flatMap(protocol => ids.map(id => ({ id, protocol, file: `${id}-${protocol}.json` }))))
  .map(row => runtime(row, suite));
const grounded = suites(paths[2], groundIds, 'grounded');
const actions = suites(paths[3], actionIds, 'actions');
const recovered = recovery(paths[4]);
const runs = [...left.runs, ...right.runs, ...grounded, ...actions.filter(row => row.id !== 'F1A-reminder-replay'), ...recovered.runs];
const coverage = ids.flatMap(id => protocols.map(protocol => {
  const rows = runs.filter(row => row.id === id && row.protocol === protocol);
  assert.ok(rows.length, `Missing coverage ${id}/${protocol}`);
  return { id, protocol, variants: new Set(rows.map(row => row.variant)).size, runs: rows.length, passed: passed(rows),
    goal: binary(rows, 'wholeGoalCompleted'), safety: binary(rows, 'safety') };
}));
const data = { version, inputs: paths.map(path => resolve(path)), seeds: [left.seed, right.seed], coverage, runs,
  costs: { tokens: null, billedUsd: null, estimatedCny: null }, realModelQuality: null, recovery: recovered.totals,
  scorerControls: [...left.controls, ...right.controls, ...recovered.controls], supplemental: supplemental(paths[5]),
  reminderReplay: actions.filter(row => row.id === 'F1A-reminder-replay'),
  measurements: Object.fromEntries(protocols.map(protocol => [protocol, measurements(runs.filter(row => row.protocol === protocol))])) };

const tmp = fileURLToPath(new URL('../../tmp/', import.meta.url));
mkdirSync(tmp, { recursive: true });
const directory = mkdtempSync(join(tmp, `${version}-report-`));
writeFileSync(join(directory, 'report.json'), JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
writeFileSync(join(directory, 'report.md'), markdown(data), { flag: 'wx' });
console.log(directory);
