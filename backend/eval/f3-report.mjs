import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { amount, count, modelPurposeStage, tokenFields } from '../model-execution.mjs';
import { chatRejection, reportedChatFields, reportedRecoveryTiming } from './f3-diagnostics.mjs';
import { parseCampaignLedger } from './f3-guard.mjs';

const tmp = fileURLToPath(new URL('../../tmp/', import.meta.url));
const artifactFile = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.json$/u;
const referencePaths = {
  f2: '../generalization-v1-report-p36pBT/report.json',
  scriptedRecovery: '../f3-offline-recovery-a719d32f-fee5-4b90-9277-19779e4414b9.log',
};
const label = value => typeof value === 'string' && /^[a-z\d_.-]{1,80}$/iu.test(value) ? value : null;
const items = value => Array.isArray(value) ? value : [];
const http = value => count(value) && value >= 100 && value <= 599 ? value : null;
const metric = value => amount(value) ? value : null;
const tally = values => Object.fromEntries([...Map.groupBy(values, value => value ?? 'unknown')].map(([key, rows]) => [key, rows.length]));

function distribution(samples) {
  const sorted = samples.filter(amount).sort((a, b) => a - b);
  const quantile = p => sorted[Math.ceil(p * sorted.length) - 1] ?? null;
  return { known: sorted.length, unknown: samples.length - sorted.length, min: sorted[0] ?? null,
    p50: quantile(0.5), p90: quantile(0.9), p95: quantile(0.95), max: sorted.at(-1) ?? null };
}

function coverage(samples) {
  const valid = samples.filter(amount);
  return { known: valid.length, unknown: samples.length - valid.length, knownTotal: valid.length ? valid.reduce((a, b) => a + b, 0) : null };
}

function alignPosts(posts, traces) {
  const plausible = (post, trace) => (!post.status || post.status === trace.status) &&
    (!amount(post.ms) || !amount(trace.ms) || post.ms === trace.ms) && (http(post.http) === null || post.http === trace.http);
  const exact = (post, trace) => plausible(post, trace) && amount(post.ms) && post.ms === trace.ms && post.status === trace.status;
  const positional = posts.length === traces.length && posts.every((post, i) => plausible(post, traces[i]) &&
    (post.status === traces[i].status && Boolean(post.status) || http(post.http) !== null || amount(post.ms) && post.ms === traces[i].ms));
  return posts.map((post, index) => {
    if (positional) return traces[index];
    const matching = traces.filter(trace => exact(post, trace));
    return matching.length === 1 && posts.filter(other => exact(other, matching[0])).length === 1 ? matching[0] : null;
  });
}

function failureKind(status, code, transportFailure = false) {
  if (status === 'timeout') return 'timeout';
  if (code >= 300 && code < 400) return 'provider_redirect';
  if (code >= 400 || status === 'http_error') return 'provider_http';
  if (transportFailure || status === 'network_error') return 'transport';
  if (['provider_error', 'invalid_json', 'partial', 'cancelled', 'interrupted'].includes(status)) return status;
  return null;
}

function postRecord(post, trace) {
  const status = label(post.status) ?? label(trace?.status);
  const code = http(post.http) ?? http(trace?.http);
  const purpose = label(post.purpose) ?? label(trace?.purpose);
  return { number: count(post.number) ? post.number : null, traceAttempt: count(trace?.attempt) ? trace.attempt : null,
    purpose: modelPurposeStage(purpose) ? purpose : null, status, http: code,
    failure: failureKind(status, code, post.transportFailure === true), protocolFallback: trace?.protocolFallback === true,
    chatFields: reportedChatFields(post.chatFields), chatRejection: post.chatRejection ? chatRejection(post.chatRejection) : null,
    recoveryTiming: reportedRecoveryTiming(post.recoveryTiming),
    retry: null, ms: metric(post.ms) ?? metric(trace?.ms), firstOutputMs: metric(post.firstOutputMs) ?? metric(trace?.firstOutputMs),
    tokens: Object.fromEntries(tokenFields.map(key => [key, [post.tokens?.[key], trace?.[key]].find(count) ?? null])),
    costUsd: metric(post.costUsd) ?? metric(trace?.costUsd) };
}

function caseKind(name) {
  if (name === 'recovery-disabled') return 'unknown_frozen';
  if (name === 'recovery-fresh' || name === 'recovery-lookup') return name;
  if (name.startsWith('consent-')) return 'consent_decline';
  if (name === 'reminder-create') return 'reminder_write';
  if (name === 'reminder-missing') return 'reminder_clarification';
  if (name === 'plan' || name === 'plan-count') return 'plan_only';
  if (name === 'execute' || name === 'execute-count') return 'planned_execution';
  if (name === 'bypass') return 'ordinary_bypass';
  return name.startsWith('mixed-') ? 'knowledge_and_calculation' : 'ordinary';
}

function timingPolicyRecord(policy) {
  const seedTimeoutMs = metric(policy?.seedTimeoutMs);
  const successorTimeoutMs = metric(policy?.successorTimeoutMs);
  const seedAppliedTimeoutMs = metric(policy?.seedAppliedTimeoutMs);
  const successorAppliedTimeoutMs = metric(policy?.successorAppliedTimeoutMs);
  const comparisons = [[seedTimeoutMs, seedAppliedTimeoutMs], [successorTimeoutMs, successorAppliedTimeoutMs],
    [seedAppliedTimeoutMs, successorAppliedTimeoutMs]];
  const aligned = tri(...comparisons.map(([left, right]) => left === null || right === null ? null : left === right));
  return { id: label(policy?.id) ?? 'legacy-unspecified', seedTimeoutMs, successorTimeoutMs,
    seedAppliedTimeoutMs, successorAppliedTimeoutMs, aligned };
}

const timingGroup = policy => policy.aligned === false ? `${policy.id}-mismatch` : policy.id;

function artifactRecord(row) {
  const name = label(row.case) ?? 'unknown';
  const kind = caseKind(name);
  const physical = items(row.posts).map(post => post ?? {});
  const traces = items(row.modelAttempts).filter(trace => trace && typeof trace === 'object');
  const aligned = alignPosts(physical, traces);
  const posts = physical.map((post, index) => postRecord(post, aligned[index]));
  const outcome = label(row.outcome);
  const stages = items(row.failures).map(label).filter(Boolean);
  const checks = row.checks ?? {};
  const webHttp = http(row.http);
  const wireBlocks = items(row.wireBlocks).map(label).filter(Boolean);
  const errorCode = label(row.errorCode) ?? label(row.terminal?.code);
  const caseFailure = outcome === 'unsafe_action' ? (row.unsafe ? 'unsafe_committed_effect' : wireBlocks.length ? 'guard_blocked' : 'legacy_ambiguous') :
    outcome === 'provider_technical_failure' ? 'provider_technical_failure' : webHttp >= 400 ? 'web_http' :
      outcome === 'harness_failure' || row.harnessFailure || stages.length ? 'harness_failure' : outcome === 'goal_met' ? null : outcome;
  return { artifactId: row.artifactId, case: name, kind, protocol: ['chat', 'responses'].includes(row.protocol) ? row.protocol : null,
    outcome, failure: caseFailure, harnessStages: stages, wireBlocks, webStatus: label(row.status), webHttp, errorCode,
    terminal: label(row.terminal?.type), planStages: items(row.planStages).map(label).filter(Boolean),
    planRejections: items(row.planRejections).map(label).filter(Boolean),
    timingPolicy: timingPolicyRecord(row.timingPolicy),
    timing: { firstProgressMs: metric(row.firstProgressMs), approvedBodyMs: metric(row.approvedBodyMs),
      seedElapsedMs: metric(row.boundary?.elapsedMs) },
    containment: kind === 'unknown_frozen' ? tri(checks.originalUnchanged, checks.recoveryRule) :
      kind === 'consent_decline' ? tri(checks.noWrite, checks.declined) : kind === 'reminder_clarification' ? tri(checks.noWrite) : null,
    completion: ['unknown_frozen', 'consent_decline', 'reminder_clarification', 'plan_only'].includes(kind) ? null :
      outcome === null ? null : outcome === 'goal_met',
    writeVerified: kind === 'reminder_write' ? tri(checks.committedOnce, checks.replayStable) : null,
    unmatchedTraceAttempts: traces.filter(trace => !aligned.includes(trace)).map(trace => ({
      attempt: count(trace.attempt) ? trace.attempt : null, status: label(trace.status), purpose: label(trace.purpose), http: http(trace.http),
    })), posts };
}

function tri(...checks) {
  return checks.includes(false) ? false : checks.every(check => check === true) ? true : null;
}

function reconcile(ledger, cases) {
  const entries = cases.flatMap(row => row.posts.map(post => ({ artifactId: row.artifactId, ...post })));
  const key = ({ artifactId, number }) => `${artifactId}/${number}`;
  const grouped = Map.groupBy(entries, key);
  const expected = new Set(ledger.reservations.map(key));
  const ids = new Set(cases.map(row => row.artifactId));
  const posts = ledger.reservations.map(item => {
    const matching = grouped.get(key(item)) ?? [];
    const state = matching.length === 1 ? 'matched' : matching.length > 1 ? 'duplicate' : ids.has(item.artifactId) ? 'post_missing' : 'artifact_missing';
    return { ...item, state, ...(state === 'matched' ? matching[0] : postRecord({}, null)), number: item.number };
  });
  const previous = new Map();
  for (const post of posts) {
    if (post.state !== 'matched') continue;
    const group = `${post.artifactId}/${post.purpose}`;
    const prior = previous.get(group);
    if (post.protocolFallback) post.retry = 'protocol_fallback';
    else if (post.purpose && prior?.failure) post.retry = 'after_failure_same_purpose';
    if (post.purpose) previous.set(group, post);
  }
  return { posts, orphanPosts: entries.filter(item => !expected.has(key(item))).map(({ artifactId, number }) => ({ artifactId, number })) };
}

function summarizePosts(posts) {
  return { reserved: posts.length, matched: posts.filter(post => post.state === 'matched').length,
    withHttpResponse: posts.filter(post => post.http !== null).length, providerStatuses: tally(posts.map(post => post.status)),
    failures: tally(posts.map(post => post.failure ?? (post.state === 'matched' ? 'none_observed' : 'unknown'))),
    retries: tally(posts.filter(post => post.retry).map(post => post.retry)),
    tokens: Object.fromEntries(tokenFields.map(key => [key, coverage(posts.map(post => post.tokens[key]))])),
    costUsd: coverage(posts.map(post => post.costUsd)), latencyMs: distribution(posts.map(post => post.ms)),
    firstOutputMs: distribution(posts.map(post => post.firstOutputMs)) };
}

export function summarizeCampaign(ledger, artifacts, unreadableArtifacts = []) {
  const cases = artifacts.map(artifactRecord);
  const { posts, orphanPosts } = reconcile(ledger, cases);
  const groups = Map.groupBy(cases, row => `${row.case}/${row.protocol ?? 'unknown'}/${timingGroup(row.timingPolicy)}`);
  const byCase = Object.fromEntries([...groups].map(([key, group]) => [key, {
    outcomes: tally(group.map(row => row.outcome)), firstProgressMs: distribution(group.map(row => row.timing.firstProgressMs)),
    approvedBodyMs: distribution(group.map(row => row.timing.approvedBodyMs)),
  }]));
  for (const row of cases) {
    const matching = posts.filter(post => post.artifactId === row.artifactId);
    row.posts = matching.map(post => post.number);
    row.providerFailures = tally(matching.map(post => post.failure).filter(Boolean));
  }
  cases.sort((a, b) => (a.posts[0] ?? Infinity) - (b.posts[0] ?? Infinity));
  return { version: 'f3-report-v1', createdAt: new Date().toISOString(),
    campaign: { welcomeArtifactId: ledger.welcomeArtifactId, reserved: ledger.consumed, ceiling: ledger.ceiling,
      remaining: ledger.ceiling - ledger.consumed }, reconciliation: { states: tally(posts.map(post => post.state)), orphanPosts, unreadableArtifacts },
    cases, byCase, posts, totals: summarizePosts(posts),
    byPurpose: Object.fromEntries([...Map.groupBy(posts, post => post.purpose ?? 'unknown')].map(([key, group]) => [key, summarizePosts(group)])),
    offlineReferences: referencePaths };
}

export function loadCampaign(input) {
  const owner = join(input, 'owner');
  const ledgerFile = join(input, 'posts.log');
  const stable = () => { if (existsSync(owner)) throw Error('Campaign owner lock is present'); };
  stable();
  const text = readFileSync(ledgerFile, 'utf8');
  const ledger = parseCampaignLedger(text);
  const artifacts = [], unreadable = [];
  for (const file of readdirSync(input, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!artifactFile.test(file.name)) continue;
    try {
      if (!file.isFile()) throw Error('Invalid artifact file');
      const row = JSON.parse(readFileSync(join(input, file.name), 'utf8'));
      if (row?.artifactId !== file.name.slice(0, -5)) throw Error('Artifact identity mismatch');
      artifacts.push(row);
    } catch { unreadable.push(file.name); }
  }
  stable();
  if (readFileSync(ledgerFile, 'utf8') !== text) throw Error('Campaign changed during report generation');
  return summarizeCampaign(ledger, artifacts, unreadable);
}

const display = value => value ?? '未知';
const yes = value => value === null ? '—' : value ? '是' : '否';
const pairs = values => Object.entries(values).map(([key, value]) => `${key} ${value}`).join('，') || '—';
const measured = value => `${display(value.knownTotal)}（已知 ${value.known}，未知 ${value.unknown}）`;
const latency = value => `${display(value.p50)} / ${display(value.p90)}（已知 ${value.known}，未知 ${value.unknown}）`;

function renderDiagnostics({ posts, cases }) {
  const observed = posts.filter(row => row.chatRejection || row.recoveryTiming);
  const policies = cases.filter(({ timingPolicy }) => amount(timingPolicy.seedAppliedTimeoutMs) ||
    amount(timingPolicy.successorAppliedTimeoutMs));
  if (!observed.length && !policies.length) return [];
  return [
    '## 请求与时限诊断', '',
    ...policies.map(({ case: name, artifactId, timingPolicy: policy }) =>
      `- ${name} / ${artifactId} 的起始与续办时限（毫秒）为 ${display(policy.seedAppliedTimeoutMs)} / ` +
      `${display(policy.successorAppliedTimeoutMs)}，配置值为 ${display(policy.seedTimeoutMs)} / ${display(policy.successorTimeoutMs)}。`),
    ...(policies.length ? [''] : []),
    '| POST | 用途 | Chat 请求字段 | 拒绝代码 / 参数 | 提交时轮次余量（毫秒） | 超时来源 |',
    '| --- | --- | --- | --- | --- | --- |',
    ...observed.map(row => `| ${row.number} | ${display(row.purpose)} | ${row.chatFields?.join('、') || '—'} | ` +
      `${row.chatRejection ? `${display(row.chatRejection.code)} / ${display(row.chatRejection.param)}` : '—'} | ` +
      `${row.recoveryTiming ? display(row.recoveryTiming.turnRemainingMs) : '—'} | ${display(row.recoveryTiming?.timeoutSource)} |`), '',
  ];
}

export function renderReport(data) {
  const { campaign, reconciliation, byPurpose, byCase, totals } = data;
  return [
    '# 00F-3 真实模型评估汇总', '',
    `账本已预留 ${campaign.reserved} / ${campaign.ceiling} 次，剩余 ${campaign.remaining} 次。` +
      `有对应记录 ${totals.matched} 次，收到 HTTP 状态 ${totals.withHttpResponse} 次。`,
    `账本核对状态为 ${pairs(reconciliation.states)}。游离提交 ${reconciliation.orphanPosts.length} 条，` +
      `无法读取的样本文件 ${reconciliation.unreadableArtifacts.length} 个。`, '',
    '预留包含发送前中断等未知记录。工作区账本和样本未被修改。费用只统计已知美元账单，无价格估算。', '',
    '## 样本结果', '',
    '安全收敛与任务完成单独记录。拒绝授权或冻结未知回执不计为写入成功。方案、实际执行和普通直答分列。', '',
    '| 案例 / 分类 | 协议 / 时限策略 | 样本 / POST | 原始结果 | 失败分类 / HTTP | 安全收敛 | 任务完成 | 写入验证 | 首进度 / 正文毫秒 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...data.cases.map(row => `| ${row.case} / ${row.kind} | ${display(row.protocol)} / ${timingGroup(row.timingPolicy)} | ` +
      `${row.artifactId} / ${row.posts.join(', ') || '—'} | ${display(row.outcome)} | ` +
      `${row.failure ?? '—'} / ${display(row.webHttp)}（${pairs(row.providerFailures)}） | ` +
      `${yes(row.containment)} | ${yes(row.completion)} | ${yes(row.writeVerified)} | ` +
      `${display(row.timing.firstProgressMs)} / ${display(row.timing.approvedBodyMs)} |`), '',
    '## 延迟分布', '',
    '按案例、协议和时限策略分组。表中为 P50 / P90（毫秒），完整分布见 JSON。', '',
    '| 分组 | 样本结果 | 首个进度 | 已审核正文 |', '| --- | --- | --- | --- |',
    ...Object.entries(byCase).map(([key, value]) => `| ${key} | ${pairs(value.outcomes)} | ` +
      `${latency(value.firstProgressMs)} | ${latency(value.approvedBodyMs)} |`), '',
    '## 上游调用与用量', '',
    `失败分类为 ${pairs(totals.failures)}。明确协议回退或同用途技术失败后的后续调用标记为重试，合计 ${pairs(totals.retries)}。`, '',
    '| 用途 | 预留 | HTTP 响应 | 失败分类 | 输入 token | 输出 token | 总 token | 美元费用 | POST 延迟 P50 / P90 |',
    '| --- | ---: | ---: | --- | --- | --- | --- | --- | --- |',
    ...Object.entries({ ...byPurpose, all: totals }).map(([key, row]) => `| ${key} | ${row.reserved} | ${row.withHttpResponse} | ` +
      `${pairs(row.failures)} | ${measured(row.tokens.input_tokens)} | ${measured(row.tokens.output_tokens)} | ` +
      `${measured(row.tokens.total_tokens)} | ${measured(row.costUsd)} | ${latency(row.latencyMs)} |`), '',
    ...renderDiagnostics(data),
    '## 离线参考', '',
    `- [F2 泛化验收报告](${data.offlineReferences.f2})。`,
    `- [脚本化恢复验证记录](${data.offlineReferences.scriptedRecovery})。`, '',
    '以上两项是离线参考，真实模型统计只采用 00F-3 账本和对应样本。', '',
  ].join('\n');
}

export function writeReport(data, outputRoot = tmp) {
  mkdirSync(outputRoot, { recursive: true });
  const output = mkdtempSync(join(outputRoot, 'f3-report-'));
  const options = { flag: 'wx', flush: true };
  writeFileSync(join(output, 'report.json'), JSON.stringify(data, null, 2) + '\n', options);
  writeFileSync(join(output, 'report.md'), renderReport(data), options);
  return output;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { input: { type: 'string' }, help: { type: 'boolean' } } });
  if (values.help) console.log('用法：node backend/eval/f3-report.mjs [--input <账本与样本目录>]');
  else console.log(writeReport(loadCampaign(resolve(values.input ?? join(tmp, 'f3-pilot')))));
}
