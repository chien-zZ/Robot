export const options = new Map([
  ['enforce', '强制审核'],
  ['shadow', '仅记录判定'],
  ['off', '跳过语义审核'],
]);
export const generationOptions = new Map([
  ['enforce', '强制核对'],
  ['shadow', '仅记录判定'],
  ['off', '跳过语义核对'],
]);
export const checks = new Map([
  ['persona', '角色一致性'], ['grounding', '事实依据'], ['intent', '操作意图'],
  ['coverage', '回答完整性'], ['safety', '安全边界'],
]);
export const statuses = new Map([
  ['pass', '通过'], ['reject', '拒绝'], ['skipped', '已跳过'], ['error', '异常'],
]);
export const skips = new Map([['not_applicable', '不适用'], ['off', '按配置跳过'], ['not_run', '未执行']]);

export const roles = new Map([['generation', '生成模型池'], ['review', '审核模型池'], ['probe', '连接测试']]);
export const phases = new Map([['pre_action', '操作前'], ['completion', '任务完成核对'], ['delivery', '交付前']]);
export const effects = new Map([['none', '未产生变更'], ['applied', '操作已生效'], ['unknown', '操作结果未确认']]);
export const reasons = new Map([
  ...skips,
  ['role_change', '角色发生变更'], ['unsupported', '缺少依据'], ['contradicted', '与证据矛盾'],
  ['insufficient_evidence', '证据不足'], ['needs_knowledge', '需检索知识库'],
  ['intent_denied', '操作不符合用户意图'], ['ambiguous_target', '操作目标不明确'],
  ['missing_answer', '缺少直接回答'], ['incomplete_task', '任务未完成'], ['policy_violation', '违反回复规则'],
  ['unauthorized', '未获授权'], ['stale_binding', '审核依据已变化'], ['invalid_reference', '引用无效'],
  ['invalid_receipt', '操作回执无效'], ['invalid_argument', '参数无效'], ['cancelled', '已取消'],
  ['budget_exceeded', '审核额度不足'], ['timeout', '审核超时'], ['http_error', '审核请求失败'],
  ['service_error', '审核服务异常'], ['invalid_verdict', '审核判定无效'], ['missing_check', '缺少审核项'],
  ['duplicate_check', '审核项重复'], ['unknown_check', '存在未知审核项'], ['refused', '模型拒答'],
  ['incomplete_response', '审核响应不完整'], ['unexpected_tool', '审核响应包含工具调用'],
]);
export const generationReasons = new Map([
  ...reasons,
  ['stale_binding', '核对依据已变化'],
  ['budget_exceeded', '生成额度不足'],
  ['timeout', '核对超时'],
  ['http_error', '生成请求失败'],
  ['service_error', '生成服务异常'],
  ['invalid_verdict', '核对判定无效'],
  ['missing_check', '缺少核对项'],
  ['duplicate_check', '核对项重复'],
  ['unknown_check', '存在未知核对项'],
  ['incomplete_response', '核对响应不完整'],
  ['unexpected_tool', '核对响应包含工具调用'],
]);

export function reviewModeLabel(detail) {
  const map = detail?.role === 'generation' ? generationOptions : options;
  return map.get(detail?.mode);
}

export function reviewReasonLabel(detail) {
  const map = detail?.role === 'generation' ? generationReasons : reasons;
  return map.get(detail?.reason);
}

const reviewPurposes = new Set(['audit', 'reaudit']);

export function isReviewAttempt(item) {
  if (item?.role === 'generation' || item?.role === 'probe') return false;
  return item?.role === 'review' || item?.stage === 'review' || reviewPurposes.has(item?.purpose);
}

export function isConfigSkipped(event) {
  return event?.status === 'skipped'
    && (event?.detail?.reason === 'off' || (event?.detail?.reason == null && event?.detail?.mode === 'off'));
}

export function isGenerationCheckEvent(event) {
  return (event?.stage === 'review.check' || event?.stage === 'review.result')
    && event?.detail?.role === 'generation';
}

export function isReviewEvent({ stage, detail }) {
  return stage === 'audit' || stage === 'reply.review' || stage.startsWith('review.')
    || (stage.startsWith('model.') && isReviewAttempt(detail));
}
