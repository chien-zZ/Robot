import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tokenFields } from '../../../model-execution.mjs';
import { digest, drift } from './catalog.mjs';
import { controls, summarize, validateRow, measure } from './score.mjs';

export const tmp = fileURLToPath(new URL('../../../../tmp/', import.meta.url));
export const campaignPath = join(tmp, 'rag-p2-live-v1');
const names = {
  precision: '查库精确率', recall: '查库召回率', firstSelection: '首选查库', auditRecovery: '未首选后审核补救',
  spurious: '误触发', misses: '未查库', serviceFailures: '技术失败', opportunities: '初查缺组', triggers: '补查触发',
  missingTriggers: '缺组但未补查', novelty: '补查有新片段', groupGain: '缺组找回', supplementedDelivery: '补查后作答',
  supplementedComplete: '补查后引全', zeroCitation: '交付无引文', links: '链接有效', gold: '命中必需来源', complete: '必需组引全',
  exactSupport: '原句直接支持', unknown: '语义待核', quantityMismatch: '数量或单位不符', judged: '有效初审', detection: '检出',
  falseVeto: '误否', correction: '纠正派发', reaudit: '复审', repaired: '确认修复', accepted: '最终审核交付',
  indirect: '非首选转交', falseRefusal: '应答题拒答或缺证', falseClarification: '应答题澄清',
  auditProofFailures: '审核证明失败',
  unfulfilledKnowledgeRequests: '复审要求查库但未执行', transportFailures: '发生模型传输或上游错误',
};

function metrics(data) {
  const { audits, reaudits, corrections, rewrites } = data.counts;
  return '初审请求 ' + audits + '，复审请求 ' + reaudits + '，纠正事件 ' + corrections + '，重写请求 ' + rewrites + '。' +
    Object.entries(data).filter(([key]) => names[key]).map(([key, { n, d, rate }]) =>
    names[key] + ' ' + n + '/' + d + '（' + (rate === null ? 'null' : (100 * rate).toFixed(1) + '%') + '）').join(' · ');
}

export function report(summary) {
  const { pin, usage, completed, unattempted, results, splits, reservations, pending, interrupted } = summary;
  const lines = [
    '# 网页知识问答 P2', '', pin.simulated ? '**离线冒烟，禁止计入真实结果**' : summary.complete ? '已覆盖全套题目，失败照录。' : '**部分观测，不能作为完整基线**',
    '', '协议 ' + pin.protocol + '，已记录 ' + completed.length + ' 题，外部预留 ' + reservations.length +
      ' / ' + (pin.cap ?? 800) + '，中断 ' + interrupted.length + ' 次，未结 ' + (pending?.id ?? '无') + '。',
    ...(pin.phase ? ['数字评测阶段 ' + pin.phase + '，当期上限计入本次两阶段合计 800 次。逐题观测与离线核对见 summary.json 的 numeric。'] : []),
    '累计毫秒 ' + summary.ms + '，已上报总令牌 ' + (usage.total_tokens.total ?? '未知') + '，有用量回报的调用 ' + usage.total_tokens.measured + ' 次。',
    '', '已记录 ' + completed.join('、'), '', '未开始 ' + (unattempted.join('、') || '无'), '',
    '下列比率只使用已有记录。按照原文逐句核验，改写、推断和计算须人工复核。未引用的句子不计为已支持。', '',
    '首选要求首次有效答复直接请求查库并触发初查。计划内查库另列。初查缺组只统计有必需组且成功初查的题，含空榜。',
    '审核补救只统计初审要求查库后实际发起的检索，分母为未首选查库的应查题。复审要求查库但最终被拦且未检索，单列为 unfulfilled_knowledge_request。',
    '此类应查题计入路由漏查，不计为补救、技术失败、检出或成功作答。未执行的查库要求、技术失败和模型传输或上游错误均以本组已记录题数为分母。',
    '技术失败按终态统计。传输或上游错误按出现过网络、HTTP、上游错误或模型超时的题统计，含重试后成功的题，可能与其他指标重叠。',
    '拒答、澄清和必需组引全以应给实质答案的题为分母，排除缺证、冲突、待澄清及库外题。自然语言拒答按措辞识别，需人工核对。',
    '检出与误否以可判初审为分母。证明格式无效、服务中断不计为检出。来源命中不保证陈述成立，单位换算与语义待核。', '',
    '审核证明失败以本组已记录题数为分母。初审或复审已收到响应，但证明或覆盖校验未通过，具体原因未知。',
    '此类题单列为 audit_proof_failed，不计入技术失败、检出、误否或作答成功。', '',
    '本次计分与初始版本差异 ' + (summary.changed.join('、') || '无') + '。各批次的起始序号从零计，详见 summary.json。', '',
  ];
  for (const revision of summary.revisions) {
    lines.push('- 批次起点 ' + revision.start + '，实现 ' + digest(revision.implementation) + '，差异 ' + (revision.changed.join('、') || '无'));
  }
  for (const [split, data] of Object.entries(splits)) {
    const title = { development: '开发集', 'held-out': '留出集', challenge: '跨文档专项', control: '审核对照' }[split];
    lines.push('## ' + title + ' ' + data.n + ' / ' + data.planned, '', metrics(data.overall), '');
    lines.push('审核证明失败题号 ' + (data.overall.auditProofFailureIds.join('、') || '无'), '');
    lines.push('复审要求查库但未执行题号 ' + (data.overall.unfulfilledKnowledgeRequestIds.join('、') || '无'));
    if (data.overall.auditRecoveryIds) lines.push('初审实际补救题号 ' + (data.overall.auditRecoveryIds.join('、') || '无'));
    lines.push('技术失败题号 ' + (data.overall.serviceFailureIds.join('、') || '无'),
      '发生模型传输或上游错误的题号 ' + (data.overall.transportFailureIds.join('、') || '无'), '');
    if (data.overall.missedIds) lines.push('应查未查 ' + (data.overall.missedIds.join('、') || '无'), '');
    for (const [group, value] of Object.entries(data.groups)) lines.push('- ' + group + '　' + metrics(value));
    lines.push('');
    for (const result of results.filter(r => r.split === split)) {
      const route = result.indirect ? '非首选转交' : result.selected ? '直接首选' : result.route;
      lines.push('- ' + result.id + '　' + result.status + '　' + route + '　引文 ' + result.citation.gold + '/' + result.citation.count +
        '　补回 ' + result.recovered.length + '/' + result.missing.length + (result.control ? '　' + JSON.stringify(result.control) : ''));
    }
    lines.push('');
  }
  lines.push('原始观测见各题 JSON，摘要、文件哈希、调用账本和逐句对照见 summary.json。', '');
  return lines.join('\n');
}

function usageOf(rows) {
  const events = rows.flatMap(r => r.events.filter(e => e.stage === 'model.response'));
  return Object.fromEntries([...tokenFields, 'costUsd'].map(key => {
    const values = events.map(e => e[key]).filter(Number.isFinite);
    return [key, { total: values.length ? values.reduce((a, b) => a + b) : null, measured: values.length }];
  }));
}

export function summarizeRun(pin, order, state, scoring = pin.implementation) {
  const { rows, reservations, interrupted, pending } = state;
  const changed = scoring ? drift(pin.implementation, scoring) : [];
  const revisions = (state.revisions ?? []).map(entry => ({ ...entry, changed: drift(pin.implementation, entry.implementation) }));
  const results = rows.map((row, i) => {
    const item = order[i];
    validateRow(row, item, !pin.simulated);
    if (!row.block && row.events.some(e => e.protocol && e.protocol !== pin.protocol)) throw Error('协议不符');
    return measure(row, item);
  });
  const completed = rows.map(r => r.id);
  const unattempted = order.slice(rows.length + Number(Boolean(pending))).map(item => item.id);
  const splits = {};
  for (const [split, planned] of Object.entries(Object.groupBy(order, item => item.split))) {
    const group = results.filter(r => r.split === split);
    const aggregate = split === 'control' ? controls : summarize;
    const groups = {};
    for (const category of new Set(planned.map(item => item.category))) {
      groups[category] = aggregate(group.filter(r => r.category === category));
    }
    splits[split] = { n: group.length, planned: planned.length, overall: aggregate(group), groups };
  }
  const complete = !pin.simulated && !pending && !unattempted.length && rows.every(r => !r.block && !r.failure && r.history === true);
  return { pin, scoring, changed, revisions, complete, completed, unattempted, reservations, interrupted, pending, splits, results, usage: usageOf(rows),
    ms: rows.reduce((total, row) => total + row.ms, 0), digests: rows.map(digest) };
}

export function publish(summary, rows) {
  mkdirSync(tmp, { recursive: true });
  const directory = mkdtempSync(join(tmp, summary.pin.simulated ? 'rag-p2-smoke-' : 'rag-p2-report-'));
  const save = (name, value) => writeFileSync(join(directory, name), value, { flag: 'wx', mode: 0o600 });
  for (const row of rows) save(row.id + '.json', JSON.stringify(row, null, 2) + '\n');
  save('summary.json', JSON.stringify(summary, null, 2) + '\n');
  save('report.md', report(summary));
  console.log(directory);
}
