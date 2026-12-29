import { dialogue, probes, windows } from './memory-zh.mjs';
import { buildContext } from '../memory-context.mjs';
import assert from 'node:assert/strict';

export const catalogVersion = '05A-v4';

const source = (adapter, area, file) => (id, selector) => ({ id, area, provenance: { adapter, file, selector } });
const node = (area, file) => source('node:test', area, `backend/tests/${file}.test.mjs`);
const python = (area, file) => source('pytest', area, `backend/knowledge/tests/test_${file}.py`);
const evidence = node('knowledge', 'unified-evidence');
const scope = (id, name) => python('knowledge', 'scope_evaluation')(id, `test_scope_evaluation[${name}]`);
const ranked = python('knowledge', 'ranked_evidence');
const calc = node('tools', 'calculator');
const clock = node('tools', 'web-answer');
const travel = python('travel', 'travel_ticket');
const memory = source('memory-context', 'memory', 'backend/eval/memory-zh.mjs');
const future = (id, target) => ({ id, area: 'future', provenance: { adapter: 'unsupported', target } });

const development = [
  evidence('kb-correct-false-refusal', '知识库纠正误拒，只显示支持结论的引用'),
  evidence('kb-retry-original-scope', '单轮知识库查询只在原范围补查一次，新证据使用稳定编号'),
  evidence('kb-refuse-after-retry', '复审仍然缺少证据时拒绝再次查询'),
  evidence('kb-refuse-revoked-citations', '首次有证据和审核通过时，引用失效会阻止发送已审核内容'),
  scope('kb-scope-all', 'scope-all'),
  scope('kb-scope-root', 'scope-root'),
  scope('kb-scope-document', 'scope-document'),
  scope('kb-scope-fragment', 'scope-fragment'),
  scope('kb-refuse-outside-fragment', 'scope-fragment-refusal'),
  ranked('kb-lexical-retrieval', 'test_ranked_evidence_keeps_lexical_only_matches'),
  memory('memory-initial-budget', '读书会预算最初是多少元？'),
  memory('memory-current-budget', '读书会预算现在是多少元？'),
  memory('memory-budget-timeline', '读书会预算从多少改到了多少？按先后回答。'),
  memory('memory-first-room', '你当时最先推荐的读书会场地叫什么？'),
  memory('memory-final-room', '最后改订的读书会场地是哪一个？'),
  calc('tool-decimal-arithmetic', 'calculator accurately handles signed decimal arithmetic, precedence and percentages'),
  calc('tool-round-once', 'money is rounded only once at the end, halfway away from zero'),
  calc('tool-reject-malformed', 'unrecognised expressions, malformed inputs and division by zero return errors'),
  clock('tool-invalid-timezone', '无效时区通过原 call_id 回传且不发送模型猜测的时间'),
  clock('tool-mixed-clock-results', '同轮部分取时成功时保留无效时区与未知参数的错误'),
  clock('tool-limit-rounds', '控制自定义工具轮数，模型持续请求时不发送中间回复'),
  node('tools', 'assistant-tools')('tool-url-permission', '提醒内容可以包含网址，读取网页时只开放读取权限'),
  travel('travel-grounded-hotel-invoice-delivery', 'test_grounded_delivery[lost-hotel-invoice]'),
  travel('travel-clarification-conflict-cancel', 'test_clarification_conflict_cancel_and_workspace'),
  travel('travel-identity-revocation', 'test_identity_and_evidence_revocation'),
  travel('travel-recover-after-restart', 'test_unknown_delivery_recovers_after_restart'),
  node('future', 'travel-plan')('future-01-plan-dependency-validation', 'future-01-plan-dependency-validation'),
  future('future-02-step-reuse-and-invalidation', '02 · 事实变更后复用仍有效的步骤，并使依赖变更事实的步骤失效'),
  node('future', 'unified-evidence')('future-03-evidence-conflict-and-bounded-retries', 'future-03-evidence-conflict-and-bounded-retries'),
  future('future-04-checkpoint-and-reservation-settlement',
    '04 · 以 checkpoint_version 阻止并发的过期写入，保留未结算预留，并按 attempt_id 对结算去重'),
];

const heldOut = [
  scope('kb-scope-folder', 'scope-folder'),
  scope('kb-scope-adjacent', 'scope-adjacent'),
  ranked('kb-weak-retrieval-original-scope', 'test_ranked_evidence_keeps_weak_matches_and_original_scope'),
  evidence('kb-review-uncited-claim', '正文附带说明只得到未引用候选支持时，纠正后才能发送'),
  memory('memory-nearby-turn', '志愿者几点集合？'),
  calc('tool-calendar-boundaries', 'calendar days span leap years, year boundaries and daylight-saving dates'),
  travel('travel-refuse-conflicting-evidence', 'test_standalone_rule_and_same_document_conflict'),
  travel('travel-pending-read-only', 'test_precommit_timeout_get_is_read_only'),
  travel('travel-approver-access-revoked', 'test_employee_retry_revalidates_approver_evidence'),
  future('future-04-unknown-write-reconciliation',
    '04 · 写入结果不明时进入对账，各次重试使用不同的 attempt_id 和同一个 operation_key，核实仅生成一张票据'),
];

export const scenarios = { development, 'held-out': heldOut };

export const retiredMemory = memory('memory-unknown-detail', '我们约定的摄影师电话号码是多少？');

export function checkMemory(probe) {
  for (const window of windows) {
    const turns = dialogue(window);
    const rows = turns.map(([question, reply], index) => ({ turn: index + 1, question, reply }));
    const messages = buildContext(rows, probe.question);
    const context = messages.map(message => message.content).join('\n');
    for (const turn of probe.turns) {
      for (const text of turns[turn - 1]) assert.ok(context.includes(text), `Missing turn ${turn}`);
    }
    const foreign = windows.filter(other => other !== window).flatMap(other => other.values);
    assert.ok(foreign.every(value => !context.includes(value)), 'Foreign window evidence');
  }
}

export function memoryResult({ selector }) {
  const probe = probes.find(item => item.question === selector);
  if (!probe) return { status: 'pending', reason: 'missing' };
  if (!probe.turns.length) return { status: 'pending', reason: 'refusal-unassessed' };
  try {
    checkMemory(probe);
    return { status: 'pass' };
  } catch (error) {
    return { status: error.code === 'ERR_ASSERTION' ? 'fail' : 'error', detail: error.message };
  }
}
