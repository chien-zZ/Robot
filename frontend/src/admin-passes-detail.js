import { button, element as el, refreshButton, scrollRegion } from './ui.js';
import { formatCnyEstimate, formatTokenCount, isTokenCount, partialSuffix } from './execution-format.js';
import { temporaryRoleLabel } from './temporary-access.js';

const DATE_FMT = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});

export const PASS_STATUS_META = {
  pending: { label: '待启用', cls: 'tag tag-pending' },
  active: { label: '生效中', cls: 'tag active' },
  expired: { label: '已到期', cls: 'tag tag-expired' },
  revoked: { label: '已撤销', cls: 'tag tag-revoked' },
  deleted: { label: '已删除', cls: 'tag tag-disabled' },
};

const EVENT_META = {
  issued: { label: '已签发通行证', tone: 'info' },
  activated: { label: '首次登录启用', tone: 'success' },
  login: { label: '访客登录', tone: 'success' },
  logout: { label: '会话结束', tone: 'neutral' },
  extended: { label: '已延长有效时长', tone: 'info' },
  reactivated: { label: '已重新启用', tone: 'success' },
  revoked: { label: '已撤销通行证', tone: 'danger' },
  reissued: { label: '已换发凭证', tone: 'warning' },
  deleted: { label: '已删除记录', tone: 'danger' },
  expired: { label: '通行证已到期', tone: 'warning' },
  secret_accessed: { label: '读取通行证凭证', tone: 'info' },
};

const LOGOUT_REASONS = {
  logout: '主动退出',
  replaced: '新会话替换',
  expired: '通行证到期',
  session_expired: '单次会话达到 8 小时上限',
  revoked: '管理员撤销',
  reissued: '凭证已换发',
  deleted: '记录已删除',
  server_restart: '服务重启',
  session_rejected: '会话容量受限',
};

const REVEAL_PURPOSES = {
  reveal: '查看明文通行证',
  copy_code: '复制通行证',
  copy_text: '复制分享文案',
};

export function formatPassTime(iso, emptyText = '—') {
  if (!iso) return emptyText;
  const date = new Date(iso);
  if (Number.isNaN(date.valueOf())) return iso;
  return DATE_FMT.format(date);
}

export function cleanPublicLoginUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  try {
    const base = typeof location !== 'undefined' && location?.href ? location.href : undefined;
    const parsed = new URL(rawUrl.trim(), base);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    const path = parsed.pathname === '/admin' || parsed.pathname === '/admin/' ? '/' : (parsed.pathname || '/');
    return `${parsed.origin}${path}`;
  } catch {
    return '';
  }
}

export function buildPassShareText(pass, code, { adminUrl = '', chatUrl = '' } = {}) {
  const fallback = typeof location !== 'undefined' ? cleanPublicLoginUrl(location.origin + '/') : '';
  const cleanAdmin = cleanPublicLoginUrl(adminUrl);
  const cleanChat = cleanPublicLoginUrl(chatUrl);
  let loginLine = '';
  if (pass.role === 'demo_admin') {
    const primary = cleanAdmin || fallback || cleanChat;
    loginLine = cleanChat && primary && cleanChat !== primary
      ? `登录地址：${primary}（网页对话：${cleanChat}）`
      : (primary ? `登录地址：${primary}` : '');
  } else {
    const primary = cleanChat || cleanAdmin || fallback;
    loginLine = primary ? `登录地址：${primary}` : '';
  }
  const validityLine = pass.expiresAt
    ? `有效期：共 ${pass.hours} 小时，有效至 ${formatPassTime(pass.expiresAt)}`
    : (pass.activationDeadline
      ? `有效期：首次登录后 ${pass.hours} 小时内有效（请于 ${formatPassTime(pass.activationDeadline)} 前首次登录）`
      : `有效期：首次登录后 ${pass.hours} 小时内有效`);
  return [
    '回声临时访问通行证',
    loginLine,
    `角色：${temporaryRoleLabel(pass.role)}`,
    validityLine,
    `通行证：${code}`,
    '请打开上方登录页并切换至「临时通行证」，手动输入通行证登录。',
  ].filter(Boolean).join('\n');
}

export function buildPassStatusTag(status) {
  const meta = Object.hasOwn(PASS_STATUS_META, status)
    ? PASS_STATUS_META[status]
    : { label: status || '未知', cls: 'tag' };
  return el('span', meta.label, meta.cls);
}

function formatTokenMetric(metric, attempts) {
  if (!metric || !metric.measured || !isTokenCount(metric.total)) return '未采集';
  return `${formatTokenCount(metric.total)}${partialSuffix(metric.measured, attempts)}`;
}

function formatUsageCost(cost, attempts) {
  const formatted = formatCnyEstimate(cost);
  if (!formatted) return '未采集';
  const suffix = cost?.measured ? partialSuffix(cost.measured, attempts) : '';
  return `${formatted.valueText}${suffix}`;
}

function buildMetricTile(label, value, sub = '') {
  const tile = el('div', null, 'pass-metric-tile');
  tile.append(el('span', label, 'pass-metric-label'), el('strong', String(value), 'pass-metric-value'));
  if (sub) tile.append(el('small', sub, 'pass-metric-sub'));
  return tile;
}

function buildUsageSection(sessions, usage) {
  const section = el('section', null, 'pass-usage-section');
  section.append(el('h3', '会话与使用统计'));
  const chat = usage?.chat || {};
  const tokens = usage?.tokens || {};
  const kb = usage?.knowledge || {};
  const attempts = Number(usage?.modelAttempts || 0);
  const grid = el('div', null, 'pass-metrics-grid');
  grid.append(
    buildMetricTile('会话数 / 活跃', `${sessions?.total ?? 0} / ${sessions?.active ?? 0}`,
      `最近登录：${formatPassTime(sessions?.lastLoginAt, '暂无')}`),
    buildMetricTile('最近活动 / 退出', formatPassTime(sessions?.lastActiveAt, '暂无'),
      `最近退出：${formatPassTime(sessions?.lastExitAt, '暂无')}`),
    buildMetricTile('对话主题 / 提问', `${chat.threads ?? 0} / ${chat.requests ?? 0}`,
      `已完成 ${chat.completed ?? 0} · 追踪 ${chat.tracedAttempts ?? 0}`),
    buildMetricTile('模型调用', `${attempts} 次`,
      `估算费用：${formatUsageCost(usage?.estimatedCostCny, attempts)}`),
    buildMetricTile('总 Token', formatTokenMetric(tokens.total_tokens, attempts),
      `输入 ${formatTokenMetric(tokens.input_tokens, attempts)} · 输出 ${formatTokenMetric(tokens.output_tokens, attempts)}`),
    buildMetricTile('工具与知识库', `本地 ${usage?.localToolDispatches ?? 0} · 外部 ${usage?.externalToolAttempts ?? 0}`,
      `知识检索 ${kb.retrieval ?? 0} · 复核 ${kb.validation ?? 0}`),
  );
  section.append(grid);
  return section;
}

function buildRevealSection(pass, revealed, busyPurpose, handlers) {
  if (!['pending', 'active'].includes(pass.status)) return null;
  const section = el('section', null, 'pass-secret-section');
  const head = el('div', null, 'pass-secret-head');
  const copy = el('div', null, 'pass-secret-copy');
  copy.append(
    el('h3', '发放通行证'),
    el('small', '仅支持手动输入，不生成链接或二维码；每次查看与复制均记入审计。'),
  );
  const btns = el('div', null, 'actions');
  const makeBtn = (label, purpose, cls) => {
    const btn = button(busyPurpose === purpose ? '正在读取…' : label, () => handlers.onReveal(purpose), cls);
    btn.dataset.action = `reveal-${purpose}`;
    btn.disabled = Boolean(busyPurpose);
    return btn;
  };
  btns.append(
    makeBtn(revealed?.code ? '重新显示' : '显示通行证', 'reveal', 'secondary'),
    makeBtn('复制通行证', 'copy_code', 'secondary'),
    makeBtn('复制分享文案', 'copy_text', 'primary'),
  );
  head.append(copy, btns);
  section.append(head);

  if (revealed?.code) {
    const box = el('div', null, 'pass-secret-box');
    const row = el('div', null, 'pass-secret-row');
    row.append(
      el('code', revealed.code, 'mono pass-secret-code'),
      button('隐藏', handlers.onHideSecret, 'quiet'),
    );
    box.append(row);
    if (revealed.shareText) {
      box.append(el('small', revealed.shareText, 'pass-share-preview'));
    }
    section.append(box);
  }
  return section;
}

function buildActionRow(title, desc, btn) {
  const row = el('div', null, 'user-action-row');
  const copy = el('div', null, 'user-action-copy');
  copy.append(el('strong', title), el('small', desc));
  row.append(copy, btn);
  return row;
}

function buildLifecycleSection(pass, handlers) {
  if (pass.status === 'deleted') return null;
  const card = el('div', null, 'user-action-list pass-action-list');
  if (pass.status === 'active') {
    const extendBtn = button('延长时长', e => handlers.onExtend(pass, e.currentTarget), 'secondary');
    extendBtn.dataset.action = 'extend-pass';
    card.append(buildActionRow('延长有效期', '从当前有效截止时间增加小时数，活跃会话仍受 8 小时上限约束。', extendBtn));
  }
  if (pass.status === 'expired') {
    const reactivateBtn = button('重新启用', e => handlers.onReactivate(pass, e.currentTarget), 'primary');
    reactivateBtn.dataset.action = 'reactivate-pass';
    card.append(buildActionRow('重新启用通行证', '从当前时刻重新计时，访客可继续使用原通行证与历史会话。', reactivateBtn));
  }
  const reissueBtn = button('换发通行证', e => handlers.onReissue(pass, e.currentTarget), pass.status === 'revoked' ? 'primary' : 'secondary');
  reissueBtn.dataset.action = 'reissue-pass';
  card.append(buildActionRow('换发新凭证', '生成新通行证并立即失效旧凭证与现有会话，保留身份与历史，不自动顺延截止时间。', reissueBtn));
  if (pass.status !== 'revoked') {
    const revokeBtn = button('撤销通行证', e => handlers.onRevoke(pass, e.currentTarget), 'quiet destructive');
    revokeBtn.dataset.action = 'revoke-pass';
    card.append(buildActionRow('立即撤销访问', '立刻中止全部活跃会话与生成中的请求，撤销后必须换发才可恢复访问。', revokeBtn));
  }
  const deleteBtn = button('删除记录', e => handlers.onDelete(pass, e.currentTarget), 'quiet destructive');
  deleteBtn.dataset.action = 'delete-pass';
  card.append(buildActionRow('从常规列表移除', '立即结束全部会话并禁止后续使用，必要审计记录将保留。', deleteBtn));
  return card;
}

function describeEventDetail(item) {
  const parts = [];
  const d = item.detail || {};
  if (item.kind === 'issued') {
    parts.push(d.activation === 'immediate' ? '立即生效' : '首次登录生效');
    if (d.hours) parts.push(`${d.hours} 小时`);
  } else if (item.kind === 'extended' && d.hours) {
    parts.push(`延长 ${d.hours} 小时`);
  } else if (item.kind === 'reactivated' && d.hours) {
    parts.push(`重新启用 ${d.hours} 小时`);
  } else if (item.kind === 'logout' && d.reason) {
    parts.push(`原因：${Object.hasOwn(LOGOUT_REASONS, d.reason) ? LOGOUT_REASONS[d.reason] : d.reason}`);
  } else if (item.kind === 'secret_accessed' && d.purpose) {
    parts.push(Object.hasOwn(REVEAL_PURPOSES, d.purpose) ? REVEAL_PURPOSES[d.purpose] : d.purpose);
  }
  if (item.actorEmail) parts.push(`操作人：${item.actorEmail}`);
  if (item.ip) parts.push(`IP：${item.ip}`);
  if (item.device) parts.push(`设备：${item.device}`);
  return parts;
}

function buildPassEventRow(item) {
  const meta = Object.hasOwn(EVENT_META, item.kind)
    ? EVENT_META[item.kind]
    : { label: item.kind || '审计事件', tone: 'info' };
  const li = el('li', null, `user-event-item tone-${meta.tone}`);
  const row = el('div', null, 'user-event-row');
  const titleWrap = el('span', null, 'user-event-title');
  const dot = el('span', null, 'user-event-dot');
  dot.setAttribute('aria-hidden', 'true');
  titleWrap.append(dot, el('strong', meta.label, 'user-event-kind'));
  const timeEl = el('time', formatPassTime(item.occurredAt, '时间未知'), 'user-event-time');
  if (item.occurredAt) timeEl.dateTime = item.occurredAt;
  row.append(titleWrap, timeEl);
  li.append(row);
  const details = describeEventDetail(item);
  if (details.length) li.append(el('small', details.join(' · '), 'user-event-actor'));
  return li;
}

export function renderPassEventsBody(container, eventsState, { onLoadMore, preserveScroll = false }) {
  const { scrollTop, scrollLeft } = container;
  const finish = (...nodes) => {
    container.replaceChildren(...nodes);
    if (preserveScroll) {
      container.scrollTop = scrollTop;
      container.scrollLeft = scrollLeft;
    } else {
      container.scrollTop = 0;
      container.scrollLeft = 0;
    }
  };
  if (!eventsState.items.length) {
    const empty = el('div', null, 'user-events-state is-empty');
    empty.append(el('p', '暂无审计记录'), el('small', '通行证的生命周期、登录退出与凭证读取均会按时间倒序记录于此。'));
    return finish(empty);
  }
  const ol = el('ol', null, 'user-events-list');
  for (const item of eventsState.items) ol.append(buildPassEventRow(item));
  const footer = el('div', null, 'user-events-footer');
  if (eventsState.moreError) {
    const alert = el('p', eventsState.moreError, 'admin-state-error');
    alert.setAttribute('role', 'alert');
    footer.append(alert, button('重试加载', onLoadMore, 'secondary'));
  } else if (eventsState.nextOffset !== null) {
    const moreBtn = button(eventsState.loadingMore ? '正在加载…' : '加载更早记录', onLoadMore, 'secondary');
    moreBtn.disabled = eventsState.loadingMore;
    moreBtn.dataset.action = 'load-more-pass-events';
    footer.append(moreBtn);
  } else {
    footer.append(el('small', '已显示全部审计记录', 'user-events-end'));
  }
  finish(ol, footer);
}

export function renderPassDetailPanel(panel, detailState, { feedback, revealed, busyPurpose, handlers }) {
  if (detailState.status === 'idle') {
    const empty = el('div', null, 'empty-state');
    empty.append(el('h3', '请选择一张通行证'), el('p', '在左侧列表选择通行证查看使用统计、审计历史或执行生命周期管理。'));
    return panel.replaceChildren(empty);
  }
  if (detailState.status === 'loading') {
    panel.setAttribute('aria-busy', 'true');
    const wrap = el('div', null, 'user-events-loading');
    const status = el('p', '正在加载通行证详情与审计记录…', 'user-events-status');
    status.setAttribute('role', 'status');
    const skel = el('div', null, 'model-loading-skeleton');
    skel.setAttribute('aria-hidden', 'true');
    skel.innerHTML = '<div class="model-skeleton-bar model-skeleton-short"></div>'
      + '<div class="model-skeleton-bar model-skeleton-input"></div>'
      + '<div class="model-skeleton-card"></div>';
    wrap.append(status, skel);
    return panel.replaceChildren(wrap);
  }
  panel.removeAttribute('aria-busy');
  if (detailState.status === 'error' || detailState.status === 'forbidden') {
    const box = el('div', null, 'empty-state');
    const err = el('p', detailState.error, 'admin-state-error');
    err.setAttribute('role', 'alert');
    box.append(el('h3', detailState.status === 'forbidden' ? '无权查看通行证详情' : '无法加载通行证详情'), err);
    if (detailState.status === 'error') box.append(button('重试', handlers.onRefreshDetail, 'secondary'));
    return panel.replaceChildren(box);
  }

  const { pass, sessions, usage } = detailState;
  const frag = document.createDocumentFragment();
  const head = el('header', null, 'user-detail-head pass-detail-head');
  const title = el('h2', pass.name || '未命名通行证');
  title.id = 'pass-detail-title';
  title.tabIndex = -1;
  const deadlineLabel = pass.expiresAt
    ? `有效截止：${formatPassTime(pass.expiresAt)}`
    : `启用期限：${formatPassTime(pass.activationDeadline)}`;
  const metaLine = `${temporaryRoleLabel(pass.role)} · ${pass.hours} 小时 · ${deadlineLabel}`;
  const subLine = [
    pass.maskedCode ? `掩码：${pass.maskedCode}` : '',
    pass.issuerEmail ? `签发人：${pass.issuerEmail}` : '',
    `签发于 ${formatPassTime(pass.createdAt)}`,
  ].filter(Boolean).join(' · ');
  head.append(el('span', pass.id, 'mono user-detail-id'), title, buildPassStatusTag(pass.status),
    el('p', metaLine, 'user-detail-meta'), el('p', subLine, 'pass-detail-sub'));
  if (pass.note) head.append(el('p', pass.note, 'pass-detail-note'));
  frag.append(head);

  const fbEl = el('p', feedback.text, 'user-feedback');
  fbEl.setAttribute('role', feedback.tone === 'error' ? 'alert' : 'status');
  fbEl.setAttribute('aria-live', 'polite');
  if (feedback.tone) fbEl.dataset.tone = feedback.tone;
  frag.append(fbEl);

  const revealSec = buildRevealSection(pass, revealed, busyPurpose, handlers);
  if (revealSec) frag.append(revealSec);

  const actionsSec = buildLifecycleSection(pass, handlers);
  if (actionsSec) frag.append(actionsSec);

  frag.append(buildUsageSection(sessions, usage));

  const eventsSection = el('section', null, 'user-events-section');
  const eventsHead = el('div', null, 'user-events-head');
  const eventsHeading = el('h3', '生命周期与访问审计');
  eventsHeading.id = 'pass-events-title';
  const refreshBtn = refreshButton(handlers.onRefreshDetail, {
    className: 'quiet user-events-refresh',
    describedBy: eventsHeading.id,
  });
  refreshBtn.dataset.action = 'refresh-pass-detail';
  refreshBtn.disabled = detailState.events.loadingMore;
  eventsHead.append(eventsHeading, refreshBtn);
  const eventsBody = scrollRegion('通行证审计记录', 'user-events-body');
  renderPassEventsBody(eventsBody, detailState.events, { onLoadMore: handlers.onLoadMoreEvents });
  eventsSection.append(eventsHead, eventsBody);
  frag.append(eventsSection);

  panel.replaceChildren(frag);
  return { eventsBody, refreshBtn };
}
