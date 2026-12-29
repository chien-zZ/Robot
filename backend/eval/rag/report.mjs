import { cutoffs } from './score.mjs';

const names = {
  basic: '基础', colloquial: '口语', multi: '多片段', calculation: '计算',
  insufficient: '缺证或错误前提', conflict: '冲突或澄清', access: '权限、版本或范围', nonkb: '非知识库',
};

function metricsTable(label, summary) {
  const { metrics } = summary;
  if (!metrics) return [];
  const lines = [
    '### ' + label + '（' + summary.positives + ' 题）', '',
    'MRR@10 为 ' + metrics.mrr10.toFixed(4) + '，nDCG@10 为 ' + metrics.ndcg10.toFixed(4) + '。', '',
    '| K | 证据组召回率 | 精确率 | 命中率 | 全覆盖率 |',
    '| --- | --- | --- | --- | --- |',
  ];
  for (const k of cutoffs) {
    const { recall, precision, hit, full } = metrics.at[k];
    lines.push('| ' + [k, ...[recall, precision, hit, full].map(value => value.toFixed(4))].join(' | ') + ' |');
  }
  return [...lines, ''];
}

function counts(label, stats) {
  return '| ' + [
    label, stats.total, stats.positives, stats.emptyPositive, stats.misses.length, stats.incomplete.length,
    stats.controls, stats.controlsWithCandidates, stats.controlCandidates, stats.forbiddenHits,
  ].join(' | ') + ' |';
}

export function provenance({ hashes, settings, startedAt }) {
  const lines = ['## 复核信息', '', '开始时间 ' + startedAt, ''];
  for (const [key, value] of Object.entries(settings ?? {})) {
    lines.push('- ' + key + ' = ' + (key === 'fusionWeights' ? JSON.stringify(value) : value));
  }
  lines.push('', 'SHA-256', '');
  for (const [key, value] of Object.entries(hashes ?? {})) lines.push('- ' + key + ' ' + value);
  return lines;
}

export function report(data) {
  const split = data.split === 'held-out' ? '留出集' : '开发集';
  const lines = [
    '# 聊天证据首次检索 v1 · ' + split, '',
    '仅测本地词法与稀疏特征融合的首次检索。未评估路由、补查、生成、计算执行或拒答能力。', '',
  ];
  if (!data.valid) {
    lines.push('## 运行无效，不发布分数', '');
    for (const failure of data.failures) {
      lines.push('- ' + (failure.id ? failure.id + ' 命中禁止片段 ' + failure.forbiddenHits.join('、') : failure.error));
    }
    return [...lines, '', ...provenance(data), ''].join('\n');
  }
  const categories = Object.entries(data.byCategory).map(([key, stats]) => [names[key], stats]);
  const all = [['合计', data.overall], ...categories];
  lines.push('## 样本与候选', '',
    '| 类别 | 总题 | 正例 | 正例空榜 | 零命中@10 | 未全覆盖@10 | 对照 | 有候选的对照 | 对照候选总数 | 禁止命中 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...all.map(([label, stats]) => counts(label, stats)), '',
    '仅对有必需证据组的正例按题等权平均，空榜各项为零。对照题只记录候选与禁止命中，纯对照类别没有分数。', '',
    '同组任一片段首次出现得 1，其余位置为 0。召回率分母为必需组数，精确率分母固定为 K，短榜缺位按零计。',
    '命中要求至少一组，全覆盖要求所有组。MRR 使用首个命中名次的倒数，未命中记零。',
    'nDCG 将增益除以 log₂(名次 + 1) 后求和，理想榜将每个组各放一次，最多十组。', '',
    ...all.flatMap(([label, stats]) => metricsTable(label, stats)),
    '## 逐题排名', '',
    '按返回顺序列出稳定片段键。未召回的组用加号连接，斜线表示等价来源。', '',
    '| 编号 | 题目 | 候选 | 前十仍缺 |', '| --- | --- | --- | --- |');
  for (const item of data.rows) {
    const missing = item.score?.missing.map(group => group.join('/')).join(' + ') || '无';
    lines.push('| ' + [item.id, item.question, item.ranking.join(' → ') || '空', item.score ? missing : '对照'].join(' | ') + ' |');
  }
  return [...lines, '', ...provenance(data), ''].join('\n');
}
