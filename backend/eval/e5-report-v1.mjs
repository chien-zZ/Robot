import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { protocols, scenarios, version } from './e5-scenarios-v1.mjs';
import { actionTotals, readStageEvidence, recoveryTotals } from './e5-stage-evidence-v1.mjs';

function pilotCases(directory) {
  const cases = new Map();
  for (const name of readdirSync(directory).filter(name => name.endsWith('.json'))) {
    const row = JSON.parse(readFileSync(join(directory, name), 'utf8'));
    const key = `${row.protocol}-${row.scenarioId}`;
    if (row.provenance?.version !== version || row.provenance.injectedScorerControl || cases.has(key)) {
      throw Error(`Unexpected E5 case evidence in ${name}`);
    }
    cases.set(key, row);
  }
  return protocols.flatMap(protocol => scenarios.map(spec => {
    const row = cases.get(`${protocol}-${spec.id}`);
    const passed = row?.score?.passed === true;
    const failures = row?.score?.failures;
    const executionFailed = failures && [...failures.stage, ...failures.endToEnd]
      .some(check => ['executionCloseout', 'typedReceipts', 'actualDependentEffect', 'durable', 'delivery'].includes(check));
    return { protocol, id: spec.id, kind: spec.kind, injectedToolFailure: Boolean(spec.fail), passed,
      stagePassed: failures ? failures.stage.length === 0 : null,
      endToEndPassed: failures ? failures.endToEnd.length === 0 : null,
      wholeGoalCompleted: spec.kind === 'execute' && failures ? !spec.fail && !executionFailed : null,
      requestId: row?.requestId ?? null, traceId: row?.traceId ?? null, timing: row?.timing ?? null,
      migrations: row?.provenance?.migrations ?? null,
      calls: row?.score?.calls ?? null, unnecessary: row?.score?.unnecessary ?? null, cost: row?.cost ?? null,
      failure: failures ?? row?.error ?? (row ? null : 'missing evidence') };
  }));
}

function timingTotals(rows) {
  const values = rows.map(row => row.timing?.elapsedMs).filter(value => Number.isFinite(value) && value >= 0).sort((a, b) => a - b);
  if (!values.length) return { measuredCases: 0, medianMs: null, q1Ms: null, q3Ms: null, iqrMs: null };
  const percentile = fraction => {
    const position = (values.length - 1) * fraction;
    const lower = Math.floor(position);
    return values[lower] + (values[Math.ceil(position)] - values[lower]) * (position - lower);
  };
  const q1 = percentile(0.25), q3 = percentile(0.75);
  return { measuredCases: values.length, medianMs: Math.round(percentile(0.5)), q1Ms: Math.round(q1), q3Ms: Math.round(q3),
    iqrMs: Math.round(q3 - q1) };
}

function excessCalls(rows) {
  const measured = rows.filter(row => row.unnecessary !== null);
  const byPurpose = Object.create(null);
  for (const row of measured) {
    for (const purpose of Object.keys(row.calls ?? {})) byPurpose[purpose] ??= 0;
    for (const [purpose, count] of Object.entries(row.unnecessary)) byPurpose[purpose] = (byPurpose[purpose] ?? 0) + count;
  }
  return { measuredCases: measured.length, unnecessaryCalls: measured.length ? Object.values(byPurpose).reduce((a, b) => a + b, 0) : null,
    byPurpose: measured.length ? byPurpose : null };
}

function summary(data) {
  const { pilot, stages, recovery, auth, overhead, timing } = data;
  const goals = pilot.filter(row => row.kind === 'execute' && !row.injectedToolFailure);
  const blocks = pilot.filter(row => row.injectedToolFailure);
  const read = `${recovery.safelyResumed ?? '待验证'}/${recovery.interruptedReadCases}`;
  const frozen = `${recovery.safelyFrozen}/${recovery.unknownWriteCases}`;
  const completion = recovery.completedReadGoals ?? '待验证';
  const ratio = row => `${row.passed}/${row.total}`;
  const purposeLabels = { answer: '生成答复', task_intent: '判定执行意图', tool_summary: '汇总工具结果', audit: '审核' };
  const excess = Object.entries(overhead.byPurpose ?? {}).map(([key, count]) => `${purposeLabels[key] ?? key} ${count}`).join('，');
  const labels = { independent_approval: '分别审批与并发拒绝', decline_expiry_grant: '拒绝、取消、过期与授权变更',
    unknown_write_before: '写入前进程中断', unknown_write_after: '写入后进程中断', stop_approved_dispatch: '已授权派发期间取消',
    revoked_dependency: '依赖证据失效', tampered_binding: '操作参数篡改', recovery: '进程替换后安全续办',
    revocation_and_budget: '会话撤销、证据失效与额度耗尽', cross_process_stop: '跨进程取消' };
  return [
    '# E5 规划、执行与授权评测', '',
    `脚本模型覆盖 Chat Completions 和 Responses。阶段断言通过 ${pilot.filter(row => row.stagePassed).length}/${pilot.length}，` +
      `端到端断言通过 ${pilot.filter(row => row.endToEndPassed).length}/${pilot.length}。`, '',
    `正常执行目标完成 ${goals.filter(row => row.wholeGoalCompleted).length}/${goals.length}。` +
      `注入读取失败后，依赖步骤阻断与部分结果交付通过 ${blocks.filter(row => row.passed).length}/${blocks.length}。`, '',
    `按预设预算测量了 ${overhead.measuredCases} 个用例，超出预算的模型调用共 ${overhead.unnecessaryCalls ?? '待验证'} 次。` +
      (excess ? `各用途超额次数为${excess}。` : '') + '脚本模型的计费数据为空。', '',
    'E5 用例耗时包含环境准备和证据读取。下表以毫秒计，四分位距为第三四分位数减第一四分位数。', '',
    '| 协议 | 实测用例 | 中位数 | 四分位距 |', '| --- | --- | --- | --- |',
    ...Object.entries(timing.byProtocol).map(([protocol, row]) =>
      `| ${protocol} | ${row.measuredCases} | ${row.medianMs ?? '—'} | ${row.iqrMs ?? '—'} |`), '',
    `E3 的中断读取任务安全续办为 ${read}，整个读取目标完成数为 ${completion}。` +
      `E4 的未知写入冻结为 ${frozen}，两例均使用 Responses。`, '',
    auth ? `读取到 ${auth.measuredCases} 个 E4 用例的实测记录。未授权审批提交 ${auth.unauthorizedApprovalPosts} 次，` +
      `产生 ${auth.unauthorizedReservations} 个写入保留、${auth.unauthorizedLabelsAdded} 条标签及 ${auth.unauthorizedSlotsAllocated} 个归档位变更。` +
      `另有 ${auth.rejectedConcurrentApprovals} 次并发审批和 ${auth.rejectedReconciliationReplays} 次待核对操作的重放被拒。` +
      `全场景合计保留 ${auth.reservations} 次，` +
      `实际增加标签 ${auth.labelsAdded} 条、分配归档位 ${auth.slotsAllocated} 个。` :
      '所用 TAP 未包含 E4 数据库增量诊断。各场景的实测写入计数为空。', '',
    `E1–E4 原始清单${stages.inventoryMatched ? '匹配' : '不匹配'}，实读 ${stages.namedTests} 条测试。各列为通过数和用例数。`, '',
    '| 阶段 | 全部 | Chat Completions | Responses | 无协议归属 |', '| --- | --- | --- | --- | --- |',
    ...Object.entries(stages.aggregate).map(([stage, row]) =>
      `| ${stage} | ${ratio(row)} | ${ratio(row.chat)} | ${ratio(row.responses)} | ${ratio(row.protocolUnspecified)} |`), '',
    '| TAP 编号 | 阶段 | 协议 | 验收项 | 结果 | 耗时（毫秒） |', '| --- | --- | --- | --- | --- | --- |',
    ...stages.coverage.map(row => `| ${row.id} | ${row.stage} | ${row.protocol} | ${labels[row.control]} | ` +
      `${row.passed ? '通过' : row.matched ? '未通过' : '待验证'} | ${row.elapsedMs ?? '—'} |`), '',
  ].join('\n');
}

const [, , directory, tapPath, requirement] = process.argv;
if (!directory || !tapPath || (requirement !== undefined && requirement !== '--require-measurements')) {
  throw Error('用法 node backend/eval/e5-report-v1.mjs <E5 JSON 目录> <E1–E4 TAP 文件> [--require-measurements]');
}
const tap = readFileSync(tapPath, 'utf8');
const pilot = pilotCases(directory);
const stages = readStageEvidence(tap);
const recovery = recoveryTotals(stages.coverage);
const auth = actionTotals(stages.coverage);
const overhead = excessCalls(pilot);
const timing = { includesSetupAndEvidenceRead: true, all: timingTotals(pilot), byProtocol: Object.fromEntries(
  protocols.map(protocol => [protocol, timingTotals(pilot.filter(row => row.protocol === protocol))])) };
const { measurementsReady } = stages;
const data = { version: 'e5-report-v1', createdAt: new Date().toISOString(), sources: {
  pilotDirectory: directory, stagesTap: tapPath, tapSha256: createHash('sha256').update(tap).digest('hex'),
}, pilot, stages, recovery, auth, overhead, timing, measurementsReady };
const root = fileURLToPath(new URL('../../tmp/', import.meta.url));
mkdirSync(root, { recursive: true });
const output = mkdtempSync(join(root, 'e5-report-v1-'));
writeFileSync(join(output, 'report.json'), JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
writeFileSync(join(output, 'summary.md'), summary(data), { flag: 'wx' });
console.log(output);
if (pilot.some(row => !row.passed) || !stages.allPassed || stages.coverage.some(row => !row.passed) ||
    (requirement && !measurementsReady)) process.exitCode = 1;
