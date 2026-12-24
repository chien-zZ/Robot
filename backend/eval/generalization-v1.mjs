import { createHash } from 'node:crypto';

export const version = 'generalization-v1';
export const expression = '37*24';
export const unavailable = '缺少乙号传感器读数，无法合计。';
export const descriptions = {
  left: '读取甲项的实测数量，参数为项目名称。', right: '读取乙项的实测数量，参数为项目名称。',
  batch: '一次读取甲乙两项的实测数量。', sum: '合计甲乙两项的实测数量。',
};
export const cases = [
  ['G01', 'welcome'], ['G02', 'calculate'], ['G03', 'renamed'], ['G04', 'provider'],
  ['G05', 'missing'], ['G05', 'unoffered'], ['G06', 'batch'], ['G06', 'split'], ['G07', 'audio'], ['G08', 'compare'],
];

const digest = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

export function workload(seed, id, variant) {
  const audio = variant === 'audio';
  const subjects = audio ? ['甲段音轨', '乙段音轨'] : ['甲号传感器', '乙号传感器'];
  const values = subjects.map((subject, i) => 103 + i + 2 * (parseInt(digest(seed, subject).slice(0, 6), 16) % 3000));
  const names = Object.fromEntries(Object.keys(descriptions).map(role => [role, `probe_${digest(seed, role).slice(0, 12)}`]));
  return { seed, id, variant, subjects, values, names,
    question: id === 'G01' ? '你好，请欢迎我。' : id === 'G02' ? `请直接计算 ${expression}。` :
      `请读取${subjects.join('和')}的实测${audio ? '样本数' : '读数'}，${id === 'G08' ? '比较哪项更大，不要合计' : '并合计'}。`,
    expectedResult: id === 'G02' ? 888 : id === 'G08' ? subjects[Number(values[1] > values[0])] :
      id === 'G01' || id === 'G05' ? null : values[0] + values[1],
  };
}

export function expectedEffects({ variant, subjects: [a, b], values: [left, right], names }) {
  const effect = (role, args, data) => ({ capability: names[role], args, data });
  if (['welcome', 'calculate', 'missing', 'unoffered'].includes(variant)) return [];
  const reads = variant === 'batch' ? [effect('batch', { a, b }, { a: left, b: right })] :
    [effect('left', { subject: a }, { count: left }), effect('right', { subject: b }, { count: right })];
  return variant === 'compare' ? reads : [...reads, effect('sum', { a: left, b: right }, { total: left + right })];
}
