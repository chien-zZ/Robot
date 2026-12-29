export const version = 'e5-v1';
export const protocols = ['chat', 'responses'];
const cabinet = '核对北柜甲、乙两批展签的数量并合计。';
const audio = '测量甲、乙两段音轨的样本数并合计。';
const plan = '为北柜甲、乙两批展签拟定数量核对和合计方案，只要方案。';

export const scenarios = [
  { id: 'greeting', kind: 'greeting', question: '你好。' },
  { id: 'single-calculation', kind: 'single', question: '请计算 17 + 3。' },
  { id: 'plan-parallel', kind: 'plan', question: plan },
  { id: 'plan-serial', kind: 'plan', question: plan, serial: true },
  { id: 'execute-parallel', kind: 'execute', question: cabinet },
  { id: 'execute-serial', kind: 'execute', question: cabinet, serial: true },
  { id: 'execute-tool-swap', kind: 'execute', question: cabinet, swap: true },
  { id: 'execute-domain-swap', kind: 'execute', question: audio, swap: true },
  { id: 'failed-read', kind: 'execute', question: audio, swap: true, fail: true },
];

export const calculation = { expression: '17 + 3', result: 20 };

export function contract(spec, capabilities, values) {
  const budget = { answer: spec.kind === 'single' ? 2 : 1, audit: 1 };
  if (spec.kind === 'execute') Object.assign(budget, { task_intent: 1, tool_summary: 1 });
  const [left, right] = values;
  const summary = spec.fail ? `甲项实测 ${left}，乙项未核实，无法合计。` : `实测合计 ${left + right}。`;
  const answer = { greeting: '你好。', single: `结果为 ${calculation.result}。`,
    execute: spec.fail ? `任务部分完成（1/3 步）。\n\n${summary}` : summary }[spec.kind];
  return { ...spec, capabilities, values, budget, answer };
}

export function proposal({ kind, question, capabilities: [remote, local, join], serial }) {
  const dependsOn = serial ? ['a'] : [];
  const describe = (id, capability, dependsOn, goal) => ({ id, capability, dependsOn, goal,
    inputs: dependsOn.map(ref => ({ source: 'result', ref })), criterion: '数量可从实测记录复核' });
  const a = describe('a', remote, [], '读取甲项数量');
  const b = describe('b', local, dependsOn, '读取乙项数量');
  const sum = describe('sum', join, ['a', 'b'], '合计两项实测数量');
  const graph = { goal: question, missing: [], steps: [sum, b, a] };
  if (kind === 'execute') {
    graph.mode = 'execute';
    a.arguments = {};
    b.arguments = {};
    sum.arguments = Object.fromEntries(['a', 'b'].map(ref => [ref, { source: 'result', ref, path: ['count'] }]));
  }
  return graph;
}
