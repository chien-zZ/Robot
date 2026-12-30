import { api, element as el } from './ui.js';
import { model } from './model.js';
import { reviewDebug } from './model-debug.js';

const pages = new Map([
  ['generation', { label: '生成', deferRefresh: true }],
  ['review', { label: '审核', deferRefresh: true }],
  ['embedding', { label: '嵌入', deferRefresh: true }],
  ['rerank', { label: '重排', hideRefresh: true }],
  ['debug', { label: '调试', hideRefresh: true }],
]);

export function modelSettings(ui, requested) {
  const page = pages.has(requested) ? requested : 'generation';
  const meta = pages.get(page);
  const navigation = el('nav', null, 'model-pages');
  navigation.setAttribute('aria-label', '模型设置');
  for (const [key, entry] of pages) {
    const link = el('a', entry.label, 'quiet');
    link.href = key === 'generation' ? '#model' : `#model?view=${key}`;
    if (key === page) link.setAttribute('aria-current', 'page');
    navigation.append(link);
  }
  ui.setRefreshHidden?.(Boolean(meta.hideRefresh || meta.deferRefresh));
  const view = el('div');
  if (ui.pageNav) {
    ui.pageNav.replaceChildren(navigation);
    ui.view.replaceChildren(view);
  } else {
    ui.view.replaceChildren(navigation, view);
  }
  const context = { ...ui, view };
  if (page === 'debug') return reviewDebug(context);
  if (page === 'embedding') return embedding(context);
  if (page === 'rerank') {
    const empty = el('section', null, 'panel model empty-state model-placeholder');
    empty.append(el('h2', '重排模型尚未启用'), el('p', '检索结果暂不经过模型重排。'));
    view.append(empty);
    return;
  }
  return model(context, page);
}

async function embedding(ui) {
  const panel = el('section', null, 'panel model model-readonly');
  const status = el('div', null, 'model-embedding-loading');
  status.setAttribute('role', 'status');
  const skel = el('div', null, 'model-skeleton-bar model-skeleton-input');
  skel.setAttribute('aria-hidden', 'true');
  status.append(el('p', '正在读取嵌入模型…', 'model-loading-status'), skel);
  const heading = el('h2', '当前嵌入模型');
  heading.id = 'model-embedding-title';
  panel.append(heading, status);
  ui.view.append(panel);
  try {
    const data = await api('model/embedding');
    if (!ui.fresh()) return;
    if (typeof data?.model !== 'string' || typeof data.enabled !== 'boolean') {
      throw Error('嵌入模型信息格式异常，请重新读取。');
    }
    if (ui.pageNav) ui.dockRefresh?.(ui.pageNav, { describedBy: heading.id });
    else ui.setRefreshHidden?.(false);
    const name = data.model.trim();
    if (!name && !data.enabled) {
      status.className = 'empty-state model-embedding-empty';
      status.replaceChildren(el('p', '尚未配置嵌入模型。'));
      return;
    }
    const badge = el('span', data.enabled ? '已启用' : '未启用', data.enabled ? 'tag active' : 'tag model-tag-muted');
    const row = el('div', null, 'model-embedding-row');
    row.append(el('strong', name || '未提供模型名称', 'model-embedding-name'), badge);
    status.className = 'model-embedding-card';
    status.replaceChildren(row, el('small', '此处仅作只读展示。', 'model-embedding-note'));
  } catch (error) {
    if (!ui.fresh()) return;
    if (error.status === 403 && ui.pageNav) {
      ui.dockRefresh?.(ui.pageNav);
    }
    panel.remove();
    throw error;
  }
}
