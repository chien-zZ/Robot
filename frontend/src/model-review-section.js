import { element as el } from './ui.js';
import { enhanceSelect } from './select.js';

function reviewHintText(savedEnabled, draftEnabled, inherit, hasSavedPool) {
  const removeNote = hasSavedPool ? '保存后将移除独立配置。' : '';
  if (draftEnabled !== savedEnabled) {
    if (!draftEnabled) {
      return inherit
        ? `服务端当前仍启用最终交付审核；保存后将改为按配置跳过。${removeNote}`
        : '服务端当前仍启用最终交付审核；仅切换开关保存会保留下方候选配置与密钥。';
    }
    return inherit
      ? `服务端当前仍按配置跳过最终交付审核；保存后将恢复审核并沿用生成候选和密钥。${removeNote}`
      : '服务端当前仍按配置跳过最终交付审核；保存后将恢复审核并只用下方候选。';
  }
  if (!savedEnabled) {
    return inherit
      ? `当前已按配置跳过最终交付审核，不会派发审核请求；重新开启并保存后将沿用生成候选和密钥，独立选择模型。${removeNote}`
      : '当前已按配置跳过最终交付审核，下方候选配置将保留但暂不派发；重新开启并保存后只用下方候选。';
  }
  return inherit
    ? `审核沿用生成候选和密钥，独立选择模型。${removeNote}`
    : '审核只用下方候选，不会切回生成模型池。';
}

function deliveryPolicyState(savedEnabled, draftEnabled) {
  if (draftEnabled !== savedEnabled) {
    if (!draftEnabled) {
      return {
        pending: true,
        badge: '待保存：将按配置跳过',
        tone: 'neutral',
        hint: '尚未保存，服务端当前仍处于「已开启」状态。保存成功后，下一轮交付才会按配置跳过最终语义审核；'
          + '操作前意图复核、任务清单核对、工具权限、确认、原文与回执校验仍照常执行。',
      };
    }
    return {
      pending: true,
      badge: '待保存：将开启审核',
      tone: 'neutral',
      hint: '尚未保存，服务端当前仍处于「按配置跳过」状态。保存成功后，下一轮交付才会恢复最终语义审核；审核失败不会自动跳过。',
    };
  }
  if (!savedEnabled) {
    return {
      pending: false,
      badge: '按配置跳过',
      tone: 'warn',
      hint: '当前已生效：最终语义审核按配置跳过（不调用审核模型）。'
        + '操作前意图复核、任务清单核对、工具权限、确认、原文与回执校验仍照常执行。',
    };
  }
  return {
    pending: false,
    badge: '已开启',
    tone: 'success',
    hint: '当前已生效：草稿生成后由审核模型独立评估角色、事实依据、完整性与安全边界；审核失败不会自动跳过。',
  };
}

export function buildReviewSection(current) {
  const general = el('section', null, 'model-section');
  const enabled = current.deliveryReviewEnabled !== false;

  const policyCard = el('div', null, 'model-review-policy');
  const policyHead = el('div', null, 'model-review-policy-head');
  const toggleWrap = el('label', null, 'switch model-review-toggle');
  const deliveryToggle = el('input');
  deliveryToggle.type = 'checkbox';
  deliveryToggle.setAttribute('role', 'switch');
  deliveryToggle.dataset.field = 'deliveryReviewEnabled';
  deliveryToggle.checked = enabled;
  deliveryToggle.setAttribute('aria-label', '启用最终交付审核');
  toggleWrap.append(deliveryToggle, el('span', '启用最终交付审核'));

  const policyBadge = el('span', '', 'exec-badge model-review-badge');
  policyHead.append(toggleWrap, policyBadge);

  const policyHint = el('small', '', 'model-review-policy-hint');
  policyHint.id = 'delivery-review-hint';
  deliveryToggle.setAttribute('aria-describedby', policyHint.id);
  policyCard.append(policyHead, policyHint);

  const label = el('label', '候选来源');
  const source = el('select');
  source.setAttribute('aria-label', '候选来源');
  for (const [value, name] of [['inherit', '继承生成模型池'], ['explicit', '独立配置']]) {
    const option = el('option', name);
    option.value = value;
    source.append(option);
  }
  source.value = current.reviewPool == null ? 'inherit' : 'explicit';
  const hint = el('small', null, 'model-hint');
  label.append(source, hint);
  general.append(policyCard, label);
  enhanceSelect(source, { guardStationaryPointer: true });

  return { general, source, hint, deliveryToggle, policyBadge, policyHint, policyCard };
}

export function bindReviewSection(controls, state, poolSection) {
  const { source, hint, deliveryToggle, policyBadge, policyHint, policyCard } = controls;

  function sync() {
    const savedEnabled = state.current.deliveryReviewEnabled !== false;
    const draftEnabled = Boolean(deliveryToggle.checked);
    const inherit = source.value === 'inherit';
    const next = deliveryPolicyState(savedEnabled, draftEnabled);
    policyCard.dataset.enabled = String(draftEnabled);
    policyCard.dataset.savedEnabled = String(savedEnabled);
    policyCard.dataset.pending = String(next.pending);
    policyBadge.textContent = next.badge;
    policyBadge.dataset.tone = next.tone;
    policyHint.textContent = next.hint;
    poolSection.hidden = inherit;
    hint.textContent = reviewHintText(savedEnabled, draftEnabled, inherit, state.current.reviewPool != null);
  }

  deliveryToggle.onchange = () => {
    deliveryToggle.removeAttribute('aria-invalid');
    sync();
  };
  source.onchange = () => {
    state.markPoolDirty?.();
    sync();
  };
  return sync;
}

export function buildReviewSavePayload(state, serializeCandidate, preserveWireText) {
  const { revision, mode: savedMode, text: savedText } = state.current;
  const inherit = state.source?.value === 'inherit';
  const deliveryEnabled = state.deliveryToggle ? Boolean(state.deliveryToggle.checked) : true;
  const includeToggle = Object.hasOwn(state.current, 'deliveryReviewEnabled') || !deliveryEnabled;
  const includePool = Boolean(state.poolDirty) || !includeToggle;
  const expectedInherit = includePool ? inherit : state.current.reviewPool == null;
  return {
    inherit: expectedInherit,
    includePool,
    includeToggle,
    deliveryEnabled,
    payload: {
      revision,
      mode: savedMode,
      text: preserveWireText(savedText),
      ...(includeToggle && { deliveryReviewEnabled: deliveryEnabled }),
      ...(includePool && { reviewPool: inherit ? null : state.candidates.map(serializeCandidate) }),
    },
  };
}

export function validReviewLoadResponse(initial) {
  return Number.isInteger(initial?.revision)
    && typeof initial.mode === 'string'
    && typeof initial.text === 'string'
    && (initial.reviewPool == null || Array.isArray(initial.reviewPool))
    && (!Object.hasOwn(initial, 'deliveryReviewEnabled') || typeof initial.deliveryReviewEnabled === 'boolean');
}

export function validReviewSaveResponse(result, revision, { inherit, includeToggle, deliveryEnabled }) {
  if (!Number.isInteger(result?.revision) || result.revision <= revision) return false;
  if (inherit ? result.reviewPool !== null : !Array.isArray(result.reviewPool)) return false;
  if (Object.hasOwn(result, 'deliveryReviewEnabled') && typeof result.deliveryReviewEnabled !== 'boolean') {
    return false;
  }
  if (includeToggle && result.deliveryReviewEnabled !== deliveryEnabled) return false;
  return true;
}
