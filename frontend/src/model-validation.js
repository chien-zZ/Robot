import { AGENT_POLICY_FIELDS } from './model-agent-policy.js';

export const CANDIDATE_FIELDS = new Set([
  'label', 'base', 'model', 'protocol', 'reasoningEffort', 'ttftTimeoutMs', 'apiKey',
]);
const GENERAL_FIELDS = new Set(['mode', 'systemPrompt', 'deliveryReviewEnabled']);

function controlTarget(node) {
  if (!node) return null;
  if (node.tagName === 'SELECT') {
    const trigger = node.parentElement?.querySelector('.select-trigger');
    if (trigger) return trigger;
  }
  return node;
}

function resolveCandidate(candidates, error) {
  const { candidateIndex, candidateId } = error;
  if (Number.isInteger(candidateIndex) && candidateIndex >= 0 && candidateIndex < candidates.length) {
    const atIndex = candidates[candidateIndex];
    if (!candidateId || atIndex.id === candidateId) return { item: atIndex, index: candidateIndex };
  }
  if (typeof candidateId === 'string' && candidateId) {
    const byId = candidates.findIndex(item => item.id === candidateId);
    if (byId !== -1) return { item: candidates[byId], index: byId };
  }
  return null;
}

export function candidateField(error, role) {
  const field = typeof error?.field === 'string' ? error.field : '';
  if (role !== 'review') return field;
  if (field === 'reviewPool') return 'pool';
  return field.replace(/^reviewPool\./, '');
}

export function locateModelValidationError(error, candidates, role) {
  const field = candidateField(error, role);
  if (!field) return null;
  if (GENERAL_FIELDS.has(field)) return { scope: 'general', field };
  if (field === 'agentPolicy') return { scope: 'agentPolicy', field: 'agentPolicy' };
  if (field.startsWith('agentPolicy.') && AGENT_POLICY_FIELDS.has(field.slice('agentPolicy.'.length))) {
    return { scope: 'agentPolicy', field };
  }
  const hasCandidateKey = Number.isInteger(error.candidateIndex) || Boolean(error.candidateId);
  if (CANDIDATE_FIELDS.has(field) || field === 'id' || (field === 'pool' && hasCandidateKey)) {
    const match = resolveCandidate(candidates, error);
    if (match) {
      return {
        scope: 'candidate',
        candidateId: match.item.id,
        candidateIndex: match.index,
        field: CANDIDATE_FIELDS.has(field) ? field : '',
      };
    }
  }
  if (field === 'pool') return { scope: 'pool' };
  return null;
}

export function clearSaveValidationErrors(state, poolList, mode, prompt, syncCard, policyCtrl, deliveryToggle) {
  controlTarget(mode)?.removeAttribute('aria-invalid');
  prompt?.removeAttribute('aria-invalid');
  deliveryToggle?.removeAttribute('aria-invalid');
  policyCtrl?.clearError?.();
  for (const item of state.candidates) {
    if (!item.invalidField && item.statusSource !== 'validation') continue;
    item.invalidField = '';
    if (item.statusSource === 'validation') {
      item.statusText = '';
      item.statusTone = '';
      item.statusSource = '';
    }
    syncCard(poolList, item);
  }
}

export function applySaveValidationError({
  state, poolList, mode, prompt, deliveryToggle, policyCtrl, feedback, error, syncCard,
}) {
  const message = error.message;
  const located = locateModelValidationError(error, state.candidates, state.role);
  if (located?.scope === 'agentPolicy') {
    policyCtrl?.showError?.(located.field, message);
    feedback.textContent = message;
    return;
  }
  if (located?.scope === 'candidate') {
    const item = state.candidates[located.candidateIndex];
    if (item) {
      item.invalidField = located.field;
      item.statusTone = 'error';
      item.statusSource = 'validation';
      item.statusText = message;
      item.testReport = null;
      syncCard(poolList, item);
      const card = [...poolList.querySelectorAll('.pool-card')].find(node => node.dataset.id === item.id);
      const fieldNode = located.field ? controlTarget(card?.querySelector(`[data-field="${located.field}"]`)) : card;
      fieldNode?.scrollIntoView?.({ block: 'nearest' });
      fieldNode?.focus?.();
      const name = item.label.trim() || item.model.trim() || `候选 ${located.candidateIndex + 1}`;
      feedback.textContent = `候选 #${located.candidateIndex + 1}（${name}）：${message}`;
      return;
    }
  }
  if (located?.scope === 'general') {
    const raw = located.field === 'mode' ? mode
      : located.field === 'deliveryReviewEnabled' ? deliveryToggle : prompt;
    const target = controlTarget(raw);
    target?.setAttribute('aria-invalid', 'true');
    target?.scrollIntoView?.({ block: 'nearest' });
    target?.focus?.();
  }
  feedback.textContent = message;
}
