import { button, element as el } from './ui.js';
import { formatMcpTime, formatOAuthHours, saveMcpServer, setMcpStatus, testMcpServer } from './mcp-api.js';
import { observeStickyFormHeader } from './model-header.js';
import {
  ADVANCED_FIELDS, buildAdvancedFields, buildBaseFields, readFormPayload,
} from './mcp-form-fields.js';
import { attachResponsibilityController } from './mcp-responsibility.js';
import {
  buildSelectionsPayload, countSelectedTools, createToolSelectionState, isAnonymousServer, renderToolCatalogList,
} from './mcp-tools.js';

function canonicalPairs(obj) {
  return Object.entries(obj || {}).sort(([a], [b]) => a.localeCompare(b));
}

function connectionSignature(inputs, headersEditor, paramsEditor) {
  const h = headersEditor.read();
  const p = paramsEditor.read();
  return JSON.stringify([
    inputs.endpoint.value.trim(),
    inputs.authMode.value,
    inputs.authMode.value === 'header' ? inputs.authName.value.trim().toLowerCase() : inputs.authName.value.trim(),
    inputs.authSecret.value,
    inputs.oauth.read(),
    h.error ? '__err__' : canonicalPairs(h.value),
    p.error ? '__err__' : canonicalPairs(p.value),
  ]);
}

function hasHardTargetChange(server, inputs, headersEditor, paramsEditor) {
  if (!server) return true;
  if (inputs.oauth.changed()) return true;
  if (inputs.endpoint.value.trim() !== server.endpoint) return true;
  if (inputs.authMode.value !== (server.auth?.mode || 'none')) return true;
  const authName = inputs.authMode.value === 'header'
    ? inputs.authName.value.trim().toLowerCase()
    : (inputs.authMode.value === 'query' ? inputs.authName.value.trim() : '');
  if (authName !== (server.auth?.name || '')) return true;
  if (inputs.authSecret.value) return true;
  const h = headersEditor.read();
  const p = paramsEditor.read();
  if (h.error || p.error) return true;
  const normHeaders = Object.fromEntries(Object.entries(h.value).map(([k, v]) => [k.toLowerCase(), v]));
  return JSON.stringify(canonicalPairs(normHeaders)) !== JSON.stringify(canonicalPairs(server.extraHeaders))
    || JSON.stringify(canonicalPairs(p.value)) !== JSON.stringify(canonicalPairs(server.queryParams));
}

function clearFieldInvalid(form, fieldName) {
  for (const node of form.querySelectorAll('[aria-invalid="true"]')) {
    const select = node.parentElement?.querySelector('select');
    const owner = node.dataset.field || select?.dataset.field || select?.dataset.overrideMode;
    if (!fieldName || owner === fieldName) {
      node.removeAttribute('aria-invalid');
      node.parentElement?.querySelector('.select-trigger')?.removeAttribute('aria-invalid');
    }
  }
}

function highlightFieldError(form, details, fieldName) {
  if (!fieldName) return;
  if (ADVANCED_FIELDS.has(fieldName)) details.open = true;
  let target = form.querySelector(`[data-field="${fieldName}"]`);
  if (fieldName.startsWith('oauth')) {
    target ??= form.querySelector('[data-field="oauth.authorizationEndpoint"]');
    if (target) target.closest('details').open = true;
  }
  if (target?.disabled) {
    const modeFallback = form.querySelector(`[data-override-mode="${fieldName}"]`);
    if (modeFallback) target = modeFallback;
  }
  if (!target) return;
  const focusable = target.tagName === 'SELECT'
    ? (target.parentElement?.querySelector('.select-trigger') || target)
    : (target.matches('input, textarea, button') ? target : target.querySelector('input, button'));
  (focusable || target).setAttribute('aria-invalid', 'true');
  focusable?.focus();
}

function syncConditionalFields(ctx) {
  const { server, inputs, wraps, headersEditor, paramsEditor, enableWrap, enableBox, state } = ctx;
  const isEdit = Boolean(server);
  const mode = inputs.authMode.value;
  const needsName = mode === 'header' || mode === 'query';
  const needsSecret = mode !== 'none';
  wraps.authNameWrap.hidden = !needsName;
  inputs.authName.disabled = !needsName;
  if (needsName) {
    wraps.authNameLabelText.textContent = mode === 'header' ? '认证请求头名称' : '认证查询参数名称';
    inputs.authName.placeholder = mode === 'header' ? '例如：X-Api-Key 或 api-key' : '例如：api_key';
  }
  wraps.authSecretWrap.hidden = !needsSecret;
  inputs.authSecret.disabled = !needsSecret;
  const hardChanged = hasHardTargetChange(server, inputs, headersEditor, paramsEditor);
  if (needsSecret) {
    const keepExisting = Boolean(isEdit && server.auth?.configured && !hardChanged);
    inputs.authSecret.placeholder = keepExisting ? '已加密配置 · 留空沿用当前凭据' : '请填写完整认证凭据';
    wraps.authSecretHint.textContent = keepExisting
      ? '后台已加密保存当前凭据，不会回显；填写新值将替换原凭据并自动停用服务。'
      : (isEdit && server.auth?.configured
        ? '连接地址、认证方式或额外参数已变化，请重新输入完整凭据。'
        : '凭据仅在服务端加密存储，不在浏览器持久化，保存后立即清空。');
  }
  const isCustomInterval = inputs.healthPreset.value === 'custom';
  wraps.customIntervalWrap.hidden = !isCustomInterval;
  inputs.customInterval.disabled = !isCustomInterval;
  const willBeDisabled = !isEdit || !server.enabled || hardChanged;
  enableWrap.hidden = !willBeDisabled;
  if (!willBeDisabled) {
    enableBox.checked = false;
    state.enableAfterSave = false;
  }
}

function buildStaleDraftBanner(ctx) {
  const canDiscard = Boolean(
    ctx.server && !hasHardTargetChange(ctx.server, ctx.inputs, ctx.headersEditor, ctx.paramsEditor),
  );
  const warn = el('div', null, 'mcp-draft-stale');
  warn.setAttribute('role', 'alert');
  if (!canDiscard) {
    warn.textContent = '连接地址、认证或额外参数已修改，当前测试草稿已失效。请重新点击「测试连接并获取目录」。';
    return warn;
  }
  warn.append(el('span', '测试草稿已失效。可重新测试连接，或放弃过期草稿与待提交的工具选择以仅保存当前配置。'));
  const discardBtn = button('放弃过期草稿，仅保存配置', () => {
    ctx.state.draft = null;
    ctx.state.draftStale = false;
    renderDraftSection(ctx);
    ctx.syncAll();
    ctx.setFeedback('success', '已放弃过期测试草稿与待提交的工具选择，当前编辑内容已保留，可直接保存配置。');
  }, 'secondary');
  discardBtn.dataset.action = 'discard-stale-draft';
  warn.append(discardBtn);
  return warn;
}

function renderDraftSection(ctx) {
  const { state, draftPanel } = ctx;
  if (!state.draft) {
    draftPanel.hidden = true;
    draftPanel.replaceChildren();
    return;
  }
  draftPanel.hidden = false;
  const { tools, selectionMap, latencyMs, checkedAt, expiresAt, oauthHours } = state.draft;
  const counts = countSelectedTools(tools, selectionMap);
  const header = el('div', null, 'mcp-draft-head');
  const formatSummary = c => `已发现 ${tools.length} 个工具 · 已选批准 ${c.selected} 个`
    + (c.incomplete ? `（还有 ${c.incomplete} 个需选择调用权限或确认只读）` : '');
  const oauthNote = Number.isInteger(oauthHours)
    ? ` · OAuth 有效期 ${formatOAuthHours(oauthHours, ctx.oauthHourOptions)}`
    : '';
  const metaText = `连接正常（${latencyMs} ms）· 检查时间 ${formatMcpTime(checkedAt)} · 草稿有效至 ${formatMcpTime(expiresAt)}${oauthNote}`;
  header.append(el('h3', '测试目录与工具审批草稿'), el('small', metaText, 'mcp-draft-meta'), el('p', formatSummary(counts), 'mcp-draft-summary'));
  const nodes = [header];
  if (state.draftStale) nodes.push(buildStaleDraftBanner(ctx));
  if (!tools.length) {
    nodes.push(el('p', '上游未返回任何工具。你仍可确认保存服务，稍后再刷新目录。', 'mcp-draft-empty'));
  } else {
    nodes.push(renderToolCatalogList({
      tools,
      selectionMap,
      mode: 'draft',
      anonymous: state.draft.anonymous,
      onChange: () => {
        const summaryNode = draftPanel.querySelector('.mcp-draft-summary');
        if (summaryNode) summaryNode.textContent = formatSummary(countSelectedTools(tools, selectionMap));
        syncFormButtons(ctx);
      },
    }));
  }
  draftPanel.replaceChildren(...nodes);
}

function syncFormButtons(ctx) {
  const { state, server, existingTools, inputs, headersEditor, paramsEditor, testBtn, testHint, saveBtn, cancelBtn, syncMetrics } = ctx;
  const isEdit = Boolean(server);
  const hardChanged = hasHardTargetChange(server, inputs, headersEditor, paramsEditor);
  const missingCatalog = Boolean(isEdit && !hardChanged && !Array.isArray(existingTools));
  const hasStaleDraft = Boolean(state.draft && state.draftStale);
  const validDraft = Boolean(state.draft && !state.draftStale);
  const needsRetest = !isEdit || hardChanged || hasStaleDraft;
  const counts = validDraft ? countSelectedTools(state.draft.tools, state.draft.selectionMap) : { incomplete: 0 };
  testBtn.disabled = state.busy || missingCatalog;
  if (testHint && isEdit) {
    testHint.textContent = missingCatalog
      ? '已批准工具目录尚未加载成功，仅变更连接或认证配置时可重测；若需沿用既有授权重测，请先返回详情加载目录。'
      : '调整连接地址、认证或额外参数后须重新测试连接并确认审批草稿。';
  }
  cancelBtn.disabled = state.busy;
  if (validDraft) {
    testBtn.className = 'secondary';
    saveBtn.className = 'primary';
    saveBtn.textContent = state.busy ? '正在保存…' : '确认草稿并保存';
    saveBtn.disabled = state.busy || counts.incomplete > 0;
  } else if (!needsRetest) {
    testBtn.className = 'secondary';
    saveBtn.className = 'primary';
    saveBtn.textContent = state.busy ? '正在保存…' : '保存配置';
    saveBtn.disabled = state.busy;
  } else {
    testBtn.className = 'primary';
    saveBtn.className = 'secondary';
    saveBtn.textContent = isEdit ? '请先重新测试连接' : '请先测试连接';
    saveBtn.disabled = true;
  }
  syncMetrics?.();
}

async function handleTestConnection(ctx) {
  const {
    ui, form, details, server, existingTools, inputs, limitInputs, overrideControls,
    limitBounds, oauthHourOptions, headersEditor, paramsEditor, state, setFeedback, testBtn, responsibilityCtrl,
  } = ctx;
  if (state.busy) return;
  responsibilityCtrl?.abort({ clearNotice: true });
  clearFieldInvalid(form);
  const parsed = readFormPayload({
    server, inputs, limitInputs, overrideControls, limitBounds, oauthHourOptions, headersEditor, paramsEditor,
  });
  if (parsed.error) {
    setFeedback('error', parsed.error);
    highlightFieldError(form, details, parsed.field);
    return;
  }
  const testedSignature = connectionSignature(inputs, headersEditor, paramsEditor);
  const testedHardChange = hasHardTargetChange(server, inputs, headersEditor, paramsEditor);
  if (server && !testedHardChange && !Array.isArray(existingTools)) {
    setFeedback('error', '已批准工具目录尚未加载成功，无法在不变更连接时重测并覆盖授权。请返回详情加载工具目录后再试。');
    return;
  }
  state.busy = true;
  ui.setRefreshBusy?.(true);
  testBtn.textContent = '正在测试连接…';
  setFeedback('busy', '正在向目标 MCP 服务建立连接并拉取工具目录…');
  syncFormButtons(ctx);
  try {
    const result = await testMcpServer(parsed.payload);
    if (!ui.fresh()) return;
    const tools = Array.isArray(result.tools) ? result.tools : [];
    const editedInFlight = connectionSignature(inputs, headersEditor, paramsEditor) !== testedSignature;
    const preserveTools = server && !testedHardChange && !editedInFlight ? existingTools : null;
    const anonymous = isAnonymousServer(parsed.payload);
    state.draft = {
      draftId: result.draftId,
      checkedAt: result.checkedAt,
      latencyMs: result.latencyMs,
      expiresAt: result.expiresAt,
      anonymous,
      oauthHours: Number.isInteger(result.oauthHours) ? result.oauthHours : null,
      tools,
      selectionMap: createToolSelectionState(tools, { previousTools: preserveTools, anonymous }),
      bindingSignature: testedSignature,
      expired: editedInFlight,
    };
    state.draftStale = editedInFlight;
    setFeedback(
      editedInFlight ? 'error' : 'success',
      editedInFlight
        ? '测试期间连接地址、凭据或额外参数已修改，结果已失效，请重新测试当前配置。'
        : `测试成功（${result.latencyMs ?? 0} ms），发现 ${tools.length} 个工具。请核对并确认保存草稿。`,
    );
    renderDraftSection(ctx);
  } catch (error) {
    if (!ui.fresh()) return;
    if (error.status === 401) {
      inputs.authSecret.value = '';
      return ui.fail(error);
    }
    if (error.status === 403) {
      await ui.fail(error);
      if (!ui.fresh()) return;
    }
    setFeedback('error', error.message);
    if (error.status === 422 && error.field) highlightFieldError(form, details, error.field);
  } finally {
    state.busy = false;
    testBtn.textContent = '测试连接并获取目录';
    if (ui.fresh()) {
      ui.setRefreshBusy?.(false);
      syncFormButtons(ctx);
      responsibilityCtrl?.sync();
    }
  }
}

async function handleSaveSubmit(ctx) {
  const {
    ui, form, details, server, existingTools, inputs, limitInputs, overrideControls,
    limitBounds, oauthHourOptions, headersEditor, paramsEditor, state, setFeedback, onSaved, responsibilityCtrl,
  } = ctx;
  if (state.busy) return;
  responsibilityCtrl?.abort({ clearNotice: true });
  clearFieldInvalid(form);
  const parsed = readFormPayload({
    server, inputs, limitInputs, overrideControls, limitBounds, oauthHourOptions, headersEditor, paramsEditor,
  });
  if (parsed.error) {
    setFeedback('error', parsed.error);
    highlightFieldError(form, details, parsed.field);
    return;
  }
  const hardChanged = hasHardTargetChange(server, inputs, headersEditor, paramsEditor);
  const useDraft = Boolean(state.draft && !state.draftStale);
  const needsRetest = !server || hardChanged || Boolean(state.draft && state.draftStale);
  if (needsRetest && !useDraft) {
    setFeedback('error', server
      ? '连接地址、凭据、额外参数已变更或测试草稿已失效，请先重新测试连接后再保存。'
      : '新增服务前请先测试连接并核对工具目录。');
    return;
  }
  let payload = parsed.payload;
  if (useDraft) {
    if (server && !hardChanged && !Array.isArray(existingTools)) {
      setFeedback('error', '已批准工具目录尚未加载成功，已阻止保存可能清空既有授权的草稿。');
      return;
    }
    const built = buildSelectionsPayload(state.draft.tools, state.draft.selectionMap);
    if (built.error) return setFeedback('error', built.error);
    payload = { ...payload, draftId: state.draft.draftId, selections: built.selections };
  }
  state.busy = true;
  ui.setRefreshBusy?.(true);
  setFeedback('busy', '正在保存 MCP 服务配置…');
  syncFormButtons(ctx);
  try {
    let saved = await saveMcpServer(payload);
    inputs.authSecret.value = '';
    if (!ui.fresh()) return;
    let notice = useDraft ? '已保存服务并应用工具审批草稿。' : 'MCP 服务配置已保存。';
    let tone = 'success';
    if (state.enableAfterSave && !saved.enabled) {
      try {
        saved = await setMcpStatus(saved.id, saved.revision, true);
        notice = '已保存并启用服务，下一轮普通网页对话即可使用已批准工具。';
      } catch (enableErr) {
        if (!ui.fresh()) return;
        if (enableErr.status === 401) return ui.fail(enableErr);
        notice = `服务配置已保存（当前仍为停用），但立即启用失败：${enableErr.message}`;
        tone = 'error';
      }
    }
    if (ui.fresh()) onSaved(saved, { tone, text: notice });
  } catch (error) {
    if (!ui.fresh()) return;
    if (error.status === 401) {
      inputs.authSecret.value = '';
      return ui.fail(error);
    }
    if (error.status === 403) {
      await ui.fail(error);
      if (!ui.fresh()) return;
    }
    if (error.status === 409 && error.code === 'MCP_STALE' && useDraft) {
      state.draft.expired = true;
      state.draftStale = true;
      renderDraftSection(ctx);
    }
    setFeedback('error', error.message);
    if (error.status === 422 && error.field) highlightFieldError(form, details, error.field);
  } finally {
    state.busy = false;
    if (ui.fresh()) {
      ui.setRefreshBusy?.(false);
      syncFormButtons(ctx);
      responsibilityCtrl?.sync();
    }
  }
}

function buildResponsibilityDeps(ctx) {
  const {
    server, inputs, limitInputs, overrideControls, limitBounds, oauthHourOptions,
    headersEditor, paramsEditor, state,
  } = ctx;
  return {
    ctx,
    isHardChanged: () => hasHardTargetChange(server, inputs, headersEditor, paramsEditor),
    hasUnsavedEdits: () => state.dirty || inputs.responsibility.value !== (server?.responsibility || ''),
    getConnectionSignature: () => connectionSignature(inputs, headersEditor, paramsEditor),
    readDraftGeneratePayload: () => readFormPayload({
      server, inputs, limitInputs, overrideControls, limitBounds, oauthHourOptions,
      headersEditor, paramsEditor, skipResponsibility: true, omitEditorial: true,
    }),
    highlightField: highlightFieldError,
    markDraftStale() {
      if (!state.draft) return;
      state.draft.expired = true;
      state.draftStale = true;
      renderDraftSection(ctx);
      syncFormButtons(ctx);
    },
    onRetest: () => handleTestConnection(ctx),
  };
}

function buildFormHeader(form, server) {
  const isEdit = Boolean(server);
  const head = el('header', null, 'model-form-head mcp-form-head');
  const headCopy = el('div', null, 'model-form-head-copy');
  const title = el('h2', isEdit ? `编辑 MCP 服务：${server.name}` : '添加 MCP 服务');
  title.tabIndex = -1;
  headCopy.append(title);

  const subtitle = el('p', isEdit
    ? '仅修改名称、主要职责、备注、限额或 OAuth 有效期可直接保存；修改连接地址、凭据或额外参数后须重新测试连接并确认工具。'
    : '测试连接后，逐项核对工具的用途、参数与调用权限。写入仅限个人授权，并由用户逐次确认。', 'mcp-form-desc');

  const feedback = el('p', '', 'mcp-feedback');
  feedback.setAttribute('role', 'status');
  feedback.setAttribute('aria-live', 'polite');

  const sticky = observeStickyFormHeader(form, head, feedback);
  const setFeedback = (tone, text) => {
    feedback.dataset.tone = tone;
    feedback.textContent = text;
    feedback.setAttribute('role', tone === 'error' ? 'alert' : 'status');
    sticky.syncMetrics();
  };
  return { head, headCopy, title, subtitle, feedback, sticky, setFeedback };
}

export function createMcpForm({
  ui, server, defaults, limitBounds, oauthHourOptions, defaultOAuthHours,
  globalPolicy, onReloadGlobalPolicy, existingTools, focusTarget = null, onCancel, onSaved,
}) {
  const isEdit = Boolean(server);
  const state = { busy: false, dirty: false, draft: null, draftStale: false, enableAfterSave: false };
  const form = el('form', null, 'panel mcp-form');
  form.noValidate = true;
  const { head, headCopy, title, subtitle, feedback, sticky, setFeedback } = buildFormHeader(form, server);

  let ctx;
  let responsibilityCtrl = null;
  const syncAll = () => {
    syncConditionalFields(ctx);
    if (state.draft) {
      const hasBanner = Boolean(ctx.draftPanel.querySelector('.mcp-draft-stale'));
      const hasDiscard = Boolean(ctx.draftPanel.querySelector('[data-action="discard-stale-draft"]'));
      const canDiscard = Boolean(state.draftStale && server && !hasHardTargetChange(server, inputs, headersEditor, paramsEditor));
      if (state.draftStale !== hasBanner || hasDiscard !== canDiscard) renderDraftSection(ctx);
    }
    syncFormButtons(ctx);
    responsibilityCtrl?.sync();
  };
  const onAnyEdit = field => { state.dirty = true; clearFieldInvalid(form, field); syncAll(); };
  const onConnEdit = field => {
    state.dirty = true;
    clearFieldInvalid(form, field);
    if (state.draft) {
      state.draftStale = state.draft.expired
        || connectionSignature(inputs, headersEditor, paramsEditor) !== state.draft.bindingSignature;
    }
    syncAll();
    responsibilityCtrl?.onConnectionChanged();
  };

  const { grid, responsibilityField, inputs, wraps } = buildBaseFields(
    server, defaults, limitBounds, oauthHourOptions, defaultOAuthHours, onAnyEdit, onConnEdit,
  );
  const { details, headersEditor, paramsEditor, limitInputs, overrideControls, syncGlobalPolicy } = buildAdvancedFields(
    server, defaults, limitBounds, globalPolicy, onAnyEdit, onConnEdit, onReloadGlobalPolicy,
  );
  inputs.authMode.onchange = () => onConnEdit('auth');
  inputs.healthPreset.onchange = () => onAnyEdit('healthIntervalSeconds');

  const draftPanel = el('section', null, 'mcp-draft-panel');
  draftPanel.hidden = true;
  const enableWrap = el('label', null, 'mcp-enable-after');
  const enableBox = el('input');
  enableBox.type = 'checkbox';
  enableBox.onchange = () => { state.dirty = true; state.enableAfterSave = enableBox.checked; };
  enableWrap.append(enableBox, el('span', '保存后立即启用此服务（默认保持停用，开启后下一轮普通网页对话即可使用已批准工具）'));

  const cancelBtn = button('取消', () => {
    responsibilityCtrl?.abort({ clearNotice: true });
    inputs.authSecret.value = '';
    onCancel();
  }, 'quiet');
  const testBtn = button('测试连接并获取目录', () => handleTestConnection(ctx), isEdit ? 'secondary' : 'primary');
  testBtn.dataset.action = 'test-mcp';
  const saveBtn = el('button', isEdit ? '保存配置' : '确认草稿并保存', isEdit ? 'primary' : 'secondary');
  saveBtn.type = 'submit';
  saveBtn.dataset.action = 'save-mcp';

  const headerActions = el('div', null, 'actions model-form-actions mcp-form-actions');
  headerActions.append(cancelBtn, saveBtn);
  head.append(headCopy, headerActions);

  const testBar = el('div', null, 'mcp-test-bar');
  const testCopy = el('div', null, 'mcp-test-copy');
  const testHint = el('small', isEdit
    ? '调整连接地址、认证或额外参数后须重新测试连接并确认审批草稿。'
    : '先测试连接拉取工具目录，勾选需批准工具后再点击顶部保存。');
  testCopy.append(el('strong', '连接测试与工具目录'), testHint);
  testBar.append(testCopy, testBtn);

  ctx = {
    ui, form, details, server, existingTools, inputs, wraps, limitInputs, overrideControls,
    limitBounds, oauthHourOptions, headersEditor, paramsEditor, state, draftPanel, enableWrap, enableBox,
    testBtn, testHint, saveBtn, cancelBtn, setFeedback, onSaved, syncAll,
    syncMetrics: sticky.syncMetrics,
    responsibilityCtrl: null,
  };
  responsibilityCtrl = attachResponsibilityController(responsibilityField, buildResponsibilityDeps(ctx));
  ctx.responsibilityCtrl = responsibilityCtrl;
  form.onsubmit = event => { event.preventDefault(); handleSaveSubmit(ctx); };
  form.append(head, feedback, subtitle, grid, details, testBar, draftPanel, enableWrap);
  syncAll();
  const focusFirst = () => (
    focusTarget === 'responsibility' ? inputs.responsibility : (isEdit ? title : inputs.name)
  ).focus();
  const abort = () => responsibilityCtrl.abort();
  const destroy = () => {
    abort();
    sticky.destroy();
  };
  return {
    form,
    focusFirst,
    syncGlobalPolicy,
    observeLayout: sticky.observeLayout,
    abort,
    destroy,
  };
}
