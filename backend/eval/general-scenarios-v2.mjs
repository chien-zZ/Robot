import { scenarios as v1, turn } from './general-scenarios-v1.mjs';

export const catalogVersion = '00A-v2';

const prior = v1.map(scenario => ({ ...scenario, catalog: 'backend/eval/general-scenarios-v1.mjs', turns: scenario.turns.map(item => {
  if (!Object.hasOwn(item.script, 'answer') && !item.script.tool) return item;
  const { task, overhead } = item.expected;
  return { ...item, expected: { task, overhead: { ...overhead, maxModelCalls: overhead.maxModelCalls + 1 } } };
}) }));

const greeting = turn('greet', '你好，很高兴见到你。请跟我打个招呼。', { answer: '你好，很高兴见到你！' },
  { answerContains: '很高兴见到你' }, { maxModelCalls: 2 });
const quote = '松桥访客证领取地点为北门服务台。';
const policy = { filename: '松桥访客证手册.md', text: `# 松桥访客证\n\n${quote}\n` };
const knowledge = { intent: 'knowledge', stance: 'consultation' };
const retrieve = { knowledge_retrieval: 1 };
const calculation = ['calculate', { expression: '27*13' }];
const clockAndMath = { get_current_time: 1, calculate: 1 };

const mixedTurns = [
  turn('cited', '/kb 松桥访客证领取地点？', { intent: knowledge, knowledge: { quote } }, {
    answerContains: quote, requiredTools: retrieve, citation: { filename: policy.filename, excerpt: quote },
  }, { tools: retrieve, maxModelCalls: 2 }),
  turn('refuse', '/kb 雪鸮观测站冷冻库的制冷温度？', { intent: knowledge }, {
    terminal: 'error', errorContains: '知识库中未找到依据', requiredTools: retrieve, citation: false,
  }, { tools: retrieve, maxModelCalls: 1 }),
  turn('knowledge-and-calculation', '/kb 松桥访客证领取地点？另外用计算工具算 27×13，给出两项答案。', {
    intent: knowledge, knowledge: { quote, mixed: true }, tools: [calculation],
  }, { answerContains: quote, answerPattern: '计算结果[：:]\\s*351(?:\\D|$)', requiredTools: { ...retrieve, calculate: 1 },
    citation: { filename: policy.filename, excerpt: quote },
  }, { tools: { ...retrieve, calculate: 1 }, maxModelCalls: 3 }),
  turn('clock-and-calculation', '现在北京时间几点？另外用计算工具算 27×13。', {
    tools: [['get_current_time', {}], calculation],
  }, { answerPattern: '^[0-9]{4}年.*[0-9]{2}:[0-9]{2}:[0-9]{2}；计算结果：351$', requiredTools: clockAndMath },
  { tools: clockAndMath, maxModelCalls: 3 }),
];

export const scenarios = [...prior, ...[true, false].flatMap(travelStep => {
  const suffix = travelStep ? 'travel-available' : 'travel-unavailable';
  const common = { binding: true, travelStep, protocol: 'responses' };
  return [
    { ...common, id: `web-greeting-${suffix}`, turns: [greeting] },
    { ...common, id: `web-mixed-${suffix}`, upload: policy, turns: mixedTurns },
  ];
})];
