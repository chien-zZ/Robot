import { button, element as el, refreshButton } from './ui.js';
import {
  formatAuthSummary, formatCoreLimitsSummary, formatHealthSchedule,
  formatMcpTime, formatOAuthHours, healthMeta, resolveMcpOverrideInfo,
} from './mcp-api.js';
import { countSelectedTools, isAnonymousServer, renderMetricsBody, renderToolCatalogList } from './mcp-tools.js';

function makeSubLoading(message) {
  const wrap = el('div', null, 'mcp-sub-loading');
  const msg = el('p', message, 'mcp-sub-status');
  msg.setAttribute('role', 'status');
  const skel = el('div', null, 'model-loading-skeleton');
  skel.setAttribute('aria-hidden', 'true');
  skel.append(
    el('div', null, 'model-skeleton-bar model-skeleton-input'),
    el('div', null, 'model-skeleton-bar model-skeleton-short'),
  );
  wrap.append(msg, skel);
  return wrap;
}

function buildMetaItem(label, value, extraClass = '') {
  const item = el('div', null, ['mcp-meta-item', extraClass].filter(Boolean).join(' '));
  item.append(el('dt', label), el('dd', value));
  return item;
}

function formatPairs(obj) {
  const entries = Object.entries(obj || {});
  if (!entries.length) return '';
  return entries.map(([k, v]) => `${k}=${v}`).join(' · ');
}

export function buildServerListItem(server, selectedId, onSelect) {
  const health = healthMeta(server.health);
  const btn = button('', () => onSelect(server.id), 'mcp-server-item');
  btn.dataset.serverId = server.id;
  btn.setAttribute('aria-pressed', String(server.id === selectedId));

  const top = el('div', null, 'mcp-server-item-top');
  top.append(
    el('strong', server.name, 'mcp-server-item-name'),
    el('span', server.enabled ? '已启用' : '已停用', server.enabled ? 'tag active' : 'tag'),
  );
  const url = el('small', server.endpoint, 'mono mcp-server-item-url');
  const foot = el('div', null, 'mcp-server-item-foot');
  const healthPill = el('span', health.label, `mcp-badge tone-${health.tone}`);
  const timeText = server.health?.checkedAt
    ? `检查于 ${formatMcpTime(server.health.checkedAt)}`
    : '尚未检查';
  foot.append(healthPill, el('small', timeText, 'mcp-server-item-time'));

  btn.append(top, url, foot);
  return btn;
}

function buildGlobalPolicyBanner(globalPolicy, onReloadGlobalPolicy) {
  if (!globalPolicy || globalPolicy.status === 'ready' || globalPolicy.status === 'idle') return null;
  const bar = el('div', null, 'mcp-policy-banner');
  bar.dataset.status = globalPolicy.status;
  if (globalPolicy.status === 'loading') {
    bar.setAttribute('role', 'status');
    bar.append(el('span', '正在加载全局普通回合策略以核对实际生效上限…'));
    return bar;
  }
  bar.setAttribute('role', 'alert');
  if (globalPolicy.status === 'forbidden') {
    bar.append(el('span', `无权读取全局智能体策略：${globalPolicy.error}（无法核对当前全局上限，以下仅显示本服务配置）`));
    return bar;
  }
  bar.append(el('span', `未能加载全局智能体策略：${globalPolicy.error}`));
  if (onReloadGlobalPolicy) {
    const retry = button('重试加载全局策略', onReloadGlobalPolicy, 'secondary');
    retry.dataset.action = 'retry-global-policy';
    bar.append(retry);
  }
  return bar;
}

function buildStaleResponsibilityBanner(server, onReviewResponsibility) {
  if (!server.responsibilityStale) return null;
  const bar = el('div', null, 'mcp-stale-banner');
  bar.setAttribute('role', 'status');
  bar.append(el('span', '工具目录已更新，建议核对现有主要职责；修改或清空并保存后提醒清除。'));
  if (onReviewResponsibility) {
    const btn = button('去核对职责', onReviewResponsibility, 'secondary');
    btn.dataset.action = 'review-responsibility';
    bar.append(btn);
  }
  return bar;
}

function buildServerOverview(server, globalPolicy, handlers, oauthHourOptions) {
  const health = healthMeta(server.health);
  const callsInfo = resolveMcpOverrideInfo('callsPerTurn', server.limits?.callsPerTurn ?? null, globalPolicy);
  const failsInfo = resolveMcpOverrideInfo('consecutiveFailures', server.limits?.consecutiveFailures ?? null, globalPolicy);
  const oauthLifetime = formatOAuthHours(server.oauthHours, oauthHourOptions);
  const dl = el('dl', null, 'mcp-meta-grid');
  const respText = typeof server.responsibility === 'string' && server.responsibility.trim()
    ? server.responsibility
    : '';
  const respItem = buildMetaItem('主要职责', respText || '未填写', 'mcp-meta-wide mcp-meta-responsibility');
  if (!respText) respItem.querySelector('dd')?.classList.add('is-empty');
  dl.append(
    respItem,
    buildMetaItem('认证与凭据', formatAuthSummary(server.auth)),
    buildMetaItem('个人 OAuth 有效期', server.oauth ? oauthLifetime : `未配置 OAuth（预设 ${oauthLifetime}）`),
    buildMetaItem('健康检查计划', formatHealthSchedule(server.limits)),
    buildMetaItem(
      '最近检查状态',
      `${health.label}（${formatMcpTime(server.health?.checkedAt, '未检查')}）`,
      `tone-${health.tone}`,
    ),
    buildMetaItem(
      '下次定时检查',
      server.health?.nextCheckAt ? formatMcpTime(server.health.nextCheckAt) : '无定时计划',
    ),
    buildMetaItem('单工具每轮派发', callsInfo.summary, callsInfo.clamped ? 'tone-warn' : ''),
    buildMetaItem('单工具连续故障上限', failsInfo.summary, failsInfo.clamped ? 'tone-warn' : ''),
  );
  if (server.health?.cooldownUntil) {
    dl.append(buildMetaItem('冷却截止时间', formatMcpTime(server.health.cooldownUntil), 'tone-warn'));
  }
  dl.append(buildMetaItem('超时与额度', formatCoreLimitsSummary(server.limits), 'mcp-meta-wide'));
  const headersText = formatPairs(server.extraHeaders);
  if (headersText) dl.append(buildMetaItem('额外请求头', headersText, 'mcp-meta-wide mono'));
  const paramsText = formatPairs(server.queryParams);
  if (paramsText) dl.append(buildMetaItem('额外查询参数', paramsText, 'mcp-meta-wide mono'));
  if (server.notes) dl.append(buildMetaItem('备注说明', server.notes, 'mcp-meta-wide'));
  const staleBanner = buildStaleResponsibilityBanner(server, handlers.onReviewResponsibility);
  const policyBanner = buildGlobalPolicyBanner(globalPolicy, handlers.onReloadGlobalPolicy);
  if (!staleBanner && !policyBanner) return dl;
  const wrap = el('div', null, 'mcp-overview-stack');
  if (staleBanner) wrap.append(staleBanner);
  if (policyBanner) wrap.append(policyBanner);
  wrap.append(dl);
  return wrap;
}

function buildToolsSection(server, toolsState, handlers) {
  const section = el('section', null, 'mcp-detail-section');
  const head = el('div', null, 'mcp-section-head');
  const copy = el('div', null, 'mcp-section-copy');
  const approvedCount = toolsState.status === 'ready'
    ? toolsState.tools.filter(t => t.state === 'approved').length
    : 0;
  const heading = toolsState.status === 'ready'
    ? `已发现工具 · ${toolsState.tools.length}（已批准 ${approvedCount}）`
    : '已发现工具';
  const headingNode = el('h3', heading);
  headingNode.id = 'mcp-tools-title';
  copy.append(
    headingNode,
    el('small', `最近目录同步：${formatMcpTime(server.discoveredAt, '尚未同步')}`),
  );

  const actions = el('div', null, 'mcp-section-actions');
  const refreshBtn = refreshButton(handlers.onRefreshTools, {
    className: 'secondary',
    busy: toolsState.refreshing,
    describedBy: headingNode.id,
  });
  refreshBtn.dataset.action = 'refresh-tools';
  refreshBtn.disabled = toolsState.status === 'loading' || toolsState.refreshing || toolsState.saving;

  const counts = toolsState.status === 'ready'
    ? countSelectedTools(toolsState.tools, toolsState.selectionMap)
    : { selected: 0, incomplete: 0 };
  const saveToolsBtn = button(toolsState.saving ? '正在保存…' : '保存工具授权', handlers.onSaveTools, 'primary');
  saveToolsBtn.dataset.action = 'save-tools';
  saveToolsBtn.disabled = toolsState.status !== 'ready' || !toolsState.tools.length
    || toolsState.refreshing || toolsState.saving || counts.incomplete > 0;
  actions.append(refreshBtn, saveToolsBtn);
  head.append(copy, actions);
  section.append(head);

  const body = el('div', null, 'mcp-tools-body');
  if (toolsState.status === 'loading') {
    body.setAttribute('aria-busy', 'true');
    body.append(makeSubLoading('正在加载已发现的工具目录…'));
  } else if (toolsState.status === 'error' || toolsState.status === 'forbidden') {
    const box = el('div', null, `mcp-sub-state is-${toolsState.status}`);
    const alert = el('p', toolsState.error, 'admin-state-error');
    alert.setAttribute('role', 'alert');
    box.append(alert);
    if (toolsState.status === 'error') box.append(button('重试', handlers.onReloadTools, 'secondary'));
    body.append(box);
  } else if (!toolsState.tools.length) {
    const empty = el('div', null, 'mcp-sub-state is-empty');
    empty.append(
      el('p', '尚未发现任何工具'),
      el('small', '点击「刷新」获取工具列表，再逐项核对并批准权限。'),
    );
    body.append(empty);
  } else {
    body.append(renderToolCatalogList({
      tools: toolsState.tools,
      selectionMap: toolsState.selectionMap,
      mode: 'saved',
      anonymous: isAnonymousServer(server),
      onChange: () => {
        const next = countSelectedTools(toolsState.tools, toolsState.selectionMap);
        saveToolsBtn.disabled = toolsState.refreshing || toolsState.saving || next.incomplete > 0;
      },
    }));
  }
  section.append(body);
  return section;
}

function buildMetricsSection(metricsState, onReloadMetrics) {
  const section = el('section', null, 'mcp-detail-section');
  const head = el('div', null, 'mcp-section-head');
  const copy = el('div', null, 'mcp-section-copy');
  const headingNode = el('h3', '调用与检查统计（UTC）');
  headingNode.id = 'mcp-metrics-title';
  copy.append(headingNode, el('small', '业务调用、手动检查与定时检查分开统计。'));
  const refreshBtn = refreshButton(onReloadMetrics, {
    className: 'quiet',
    describedBy: headingNode.id,
  });
  refreshBtn.dataset.action = 'refresh-metrics';
  refreshBtn.disabled = metricsState.status === 'loading';
  head.append(copy, refreshBtn);

  const body = el('div', null, 'mcp-metrics-body');
  renderMetricsBody(body, metricsState, onReloadMetrics);
  section.append(head, body);
  return section;
}

export function buildDetailView(server, state, handlers) {
  const panel = el('section', null, 'panel mcp-detail');
  const head = el('header', null, 'mcp-detail-head');
  const topRow = el('div', null, 'mcp-detail-top');
  const heading = el('h2', server.name);
  heading.id = 'mcp-detail-title';
  heading.tabIndex = -1;
  const tagRow = el('div', null, 'mcp-detail-tags');
  tagRow.append(
    el('span', server.enabled ? '已启用' : '已停用', server.enabled ? 'tag active' : 'tag'),
    el('span', '仅网页问答 · Streamable HTTP', 'mcp-badge tone-info'),
  );
  topRow.append(heading, tagRow);
  const endpointLine = el('p', server.endpoint, 'mono mcp-detail-endpoint');

  const actions = el('div', null, 'mcp-detail-actions');
  const toggleBtn = button(
    state.busyStatus ? (server.enabled ? '正在停用…' : '正在启用…') : (server.enabled ? '停用服务' : '启用服务'),
    handlers.onToggleStatus,
    server.enabled ? 'secondary' : 'primary',
  );
  toggleBtn.dataset.action = 'toggle-status';
  toggleBtn.disabled = state.busyStatus;

  const checkBtn = button(state.busyHealth ? '检查中…' : '立即检查', handlers.onCheckHealth, 'secondary');
  checkBtn.dataset.action = 'check-health';
  checkBtn.disabled = state.busyHealth;

  const editBtn = button('编辑配置', handlers.onEdit, 'secondary');
  editBtn.dataset.action = 'edit-server';

  const delBtn = button('删除服务', handlers.onDelete, 'quiet destructive');
  delBtn.dataset.action = 'delete-server';

  actions.append(toggleBtn, checkBtn, editBtn, delBtn);
  head.append(topRow, endpointLine, actions);
  panel.append(head);

  if (state.feedback.text) {
    const banner = el('div', null, 'mcp-feedback');
    banner.dataset.tone = state.feedback.tone;
    banner.setAttribute('role', state.feedback.tone === 'error' ? 'alert' : 'status');
    banner.append(el('span', state.feedback.text));
    if (state.feedback.stale) {
      banner.append(button('重新加载', handlers.onReloadAll, 'secondary'));
    }
    panel.append(banner);
  }

  panel.append(
    buildServerOverview(server, state.globalPolicy, handlers, state.oauthHourOptions),
    buildToolsSection(server, state.tools, handlers),
    buildMetricsSection(state.metrics, handlers.onReloadMetrics),
  );
  return panel;
}
