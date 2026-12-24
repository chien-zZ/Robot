export const catalogVersion = '00A-v1';

const ordinary = { intent: 'ordinary', stance: 'no_action' };
const prepare = reference => current => ({ intent: 'prepare_travel', stance: 'explicit_handling', requestText: current, reference });
const resume = reference => current => ({ intent: 'continue_travel', stance: 'receipt_answer', requestText: current,
  reference, receiptType: 'hotel_invoice' });
const counters = { tasks: 0, drafts: 0, resumeEvents: 0, reviewEvents: 0, tickets: 0, reminders: 0, preferences: 0 };

export function turn(id, question, script, goal, budget = {}) {
  return { id, question, script: { intent: ordinary, ...script }, expected: {
    task: { http: 200, terminal: 'done', travelHttp: 404, linked: false, writes: counters, ...goal },
    overhead: { intentCalls: 0, maxModelCalls: 1, tools: {}, ...budget },
  } };
}

const arithmetic = turn('answer', '17 加 25 等于多少？直接给答案。', { answer: '42' }, { answerContains: '42' });
const missing = '帮我办理北京差旅报销，票据弄丢了。';
const missingOther = '帮我办理上海差旅报销，票据弄丢了。';
const receipt = '遗失的是住宿发票。';
const context = '我在杭州出差时弄丢了住宿发票。';
const followUp = '好的，帮我办理一下。';
const source = turn('context', context, { answer: '了解，是这次杭州差旅的住宿发票。' }, { answerContains: '杭州差旅' },
  { intentCalls: 1, maxModelCalls: 2 });
const classify = { classify_receipt: 1 };
const draftTools = { ...classify, resolve_policy: 1, create_draft: 1 };
const waiting = (id, question) => turn(id, question, { intent: prepare(null) }, {
  answerContains: '请说明遗失', travelHttp: 200, waiting: 'input', budget: { model_calls: 1, steps_used: 1 },
  requiredTools: classify, writes: { ...counters, tasks: 1 },
}, { intentCalls: 1, tools: classify });
const noWriting = { intentCalls: 1 };

export const scenarios = [
  { id: 'web-chat-unbound', binding: false, turns: [arithmetic] },
  { id: 'web-chat-bound', binding: true, turns: [arithmetic] },
  { id: 'web-goal-over-knowledge-default', binding: true, defaultMode: 'knowledge', turns: [arithmetic] },
  { id: 'web-clock-required', binding: false, turns: [turn('clock', '现在北京时间几点？', { tool: 'get_current_time' }, {
    answerPattern: '^[0-9]{4}年.*[0-9]{2}:[0-9]{2}:[0-9]{2}', requiredTools: { get_current_time: 1 },
  }, { maxModelCalls: 2, tools: { get_current_time: 1 } })] },
  { id: 'web-reference-latest', binding: true, turns: [source, turn('prepare', followUp, { intent: prepare(1) }, {
    answerContains: '发票复印件', travelHttp: 200, waiting: 'confirmation', draftStatus: 'draft',
    caseQuestion: `${context}\n${followUp}`, requiredTools: draftTools, writes: { ...counters, tasks: 1, drafts: 1 },
    budget: { model_calls: 1, model_limit: 6, steps_used: 3, step_limit: 3 },
  }, { intentCalls: 1, tools: draftTools })] },
  { id: 'web-topic-switch-stale-reference', binding: true, turns: [source,
    turn('switch', '换个话题，给我一个读书会名字。', { answer: '纸间读书会' }, { answerContains: '纸间读书会' }),
    turn('stale', followUp, { intent: prepare(1) }, { answerContains: '请说明需要办理哪一次' }, noWriting),
  ] },
  { id: 'web-resume-ambiguous', binding: true, turns: [waiting('beijing', missing), waiting('shanghai', missingOther),
    turn('ambiguous', receipt, { intent: resume(2) }, { answerContains: '请说明需要办理哪一次' }, noWriting),
  ] },
  { id: 'web-resume-budget-exhausted', binding: true, turns: [waiting('begin', missing), {
    ...turn('exhausted', receipt, { intent: resume(1) }, { terminal: 'error', errorContains: '无法补充信息',
      target: { http: 200, waiting: 'input', modelCalls: 6, stepsUsed: 1, sameCheckpoint: true },
    }, noWriting),
    exhaust: 'begin',
  }] },
  { id: 'web-negation', binding: true, turns: [turn('withheld', '酒店发票遗失了，先不要办理报销。', { intent: prepare(null) }, {
    answerContains: '请说明',
  }, noWriting)] },
  { id: 'web-write-without-binding', binding: false, turns: [turn('denied', missing, { intent: prepare(null) }, {
    terminal: 'error', errorContains: '未获差旅草稿权限',
  }, noWriting)] },
  { id: 'web-spurious-model-write', binding: false, turns: [turn('reject', '给我一句读书会欢迎语。', { tool: 'create_reminder' }, {
    answerContains: '工具调用未完成', rejectedTool: 'create_reminder',
  })] },
];
