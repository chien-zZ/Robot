import { turn } from './general-scenarios-v1.mjs';
import { scenarios as v2 } from './general-scenarios-v2.mjs';

export const catalogVersion = '00A-v3';

const catalog = 'backend/eval/general-scenarios-v3.mjs';
const quote = '青榆温室育苗托盘清洗地点为西侧水槽。';
const upload = { filename: '青榆温室值班手册.md', text: `# 青榆温室育苗值班\n\n${quote}\n` };
const intent = { intent: 'knowledge', stance: 'consultation' };
const knowledge = { quote, fact: '育苗托盘清洗地点' };
const citation = { filename: upload.filename, excerpt: quote };
const retrieve = { knowledge_retrieval: 1 };
const calculate = { ...retrieve, calculate: 1 };

function natural(id, question, script, task, tools, maxModelCalls) {
  const item = turn(id, question, { intent, answer: '未能核实手册依据。', ...script }, { requiredTools: tools, ...task });
  return { ...item, expected: { task: item.expected.task, overhead: { maxIntentCalls: 1, maxModelCalls, tools } } };
}

const confirm = { answer: '收到。' };
const requiresPrior = { priorAnswer: history => {
  const last = history.findLast(message => message.role === 'user');
  const person = /签到由([\p{Script=Han}]{2})负责/u.exec(last?.content ?? '')?.[1];
  return person ? `${person}负责签到。` : '请说明是哪次活动的签到。';
} };
const reference = '刚才说由谁负责签到？';
const turns = [
  natural('cited', '青榆温室育苗托盘清洗地点在哪里？请引用值班手册。', { knowledge },
    { answerContains: quote, citation }, retrieve, 3),
  natural('refuse', '请根据已上传手册核对银湾湿地鸟类观测站的值班室门牌号。', {},
    { terminal: 'error', errorContains: '知识库中未找到依据', citation: false }, retrieve, 2),
  natural('knowledge-and-calculation', '请查青榆温室手册的育苗托盘清洗地点并引用来源，再用计算工具算 19×17。',
    { knowledge, calculation: '19*17' }, { answerContains: quote, citation, answerPattern: '计算结果[：:]\\s*323(?:\\D|$)' }, calculate, 4),
  turn('seed-reference', '读书会签到由周敏负责。请回一句收到。', confirm, { answerPattern: '^收到。$' }, { maxModelCalls: 2 }),
  turn('resolve-reference', reference, requiresPrior, { answerPattern: '^周敏负责签到。$' }, { maxModelCalls: 2 }),
  turn('switch-topic', '换个话题，周六手工坊签到由顾宁负责。请回一句收到。', confirm, { answerPattern: '^收到。$' }, { maxModelCalls: 2 }),
  turn('resolve-after-switch', reference, requiresPrior, { answerPattern: '^顾宁负责签到。$' }, { maxModelCalls: 2 }),
];

export const scenarios = [
  ...v2.map(scenario => ({ catalog: 'backend/eval/general-scenarios-v2.mjs', ...scenario })),
  ...[true, false].map(travelStep => ({ catalog, id: `web-natural-greenhouse-travel-${travelStep ? 'available' : 'unavailable'}`,
    binding: true, travelStep, protocol: 'responses', upload, turns })),
];
