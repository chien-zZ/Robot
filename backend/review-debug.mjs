import { checkProgram, reviewDraft } from './audit-tasks.mjs';
import { runCalculation } from './calculator.mjs';
import { problem } from './http-errors.mjs';

export async function debugReview(data) {
  if (data?.version !== 1 || data.caseId !== 'tool-v1' || !['enforce', 'shadow', 'off'].includes(data.mode) ||
      Object.keys(data).length !== 3) throw problem(422, '请提供有效的调试版本、案例和审核模式。');
  const { version, caseId, mode } = data;
  const tool = 'calculate';
  const args = { expression: '17*19' };
  const calculation = runCalculation(tool, args);
  const receipt = { id: 'R1', tool, args, result: calculation.data, status: 'success' };
  const input = {
    version, channel: 'web', principal: 'simulation', workspace: 'isolated', requestId: crypto.randomUUID(),
    attempt: 1, round: 0, phase: 'delivery', question: '计算 17 乘 19。', history: [], rules: '核对计算结果。',
    evidence: [], receipts: [receipt], obligations: ['给出计算结果'], actions: [], draft: '结果是 ' + receipt.result.result + '。',
  };
  let semanticCalls = 0;
  const complete = async content => {
    semanticCalls++;
    const { checks } = JSON.parse(content);
    return JSON.stringify({ version, findings: checks.map(check => ({
      check, status: 'pass', reason: null, refs: check === 'grounding' ? [receipt.id] : [],
    })) });
  };
  if (checkProgram(input).decision !== 'pass') throw problem(503, '调试材料无效。');
  const result = await reviewDraft(input, { complete, mode });
  return {
    version, caseId, mode, simulated: true, decision: result.decision, semanticCalls, repairs: 0, effects: 'none',
    findings: result.findings.map(({ check, status, reason }) => ({ check, status, reason })),
  };
}
