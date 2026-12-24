import { button, element as el } from './ui.js';
import { fileExtension } from './knowledge-api.js';
import {
  formatItemSummary,
  getLibraryClipboard,
  isClipboardItem,
  isLibraryShortcutContext,
} from './knowledge-selection.js';

const DRAG_MIME = 'application/x-echo-kb-items';

export function folderIcon() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'kb-icon');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('fill', 'currentColor');
  path.setAttribute(
    'd',
    'M2.5 5.25A2.25 2.25 0 0 1 4.75 3h3.1a2.25 2.25 0 0 1 1.6.66l.89.9'
      + 'c.14.14.33.22.53.22h4.38A2.25 2.25 0 0 1 17.5 7v7.75'
      + 'A2.25 2.25 0 0 1 15.25 17H4.75a2.25 2.25 0 0 1-2.25-2.25v-9.5Z',
  );
  svg.append(path);
  return svg;
}

export function renderLibraryLoading() {
  const panel = el('section', null, 'panel model-loading kb-state-panel');
  panel.setAttribute('aria-busy', 'true');
  const heading = el('h2', '知识库');
  const status = el('p', '正在加载知识库目录与文档…', 'model-loading-status');
  status.setAttribute('role', 'status');
  const skeleton = el('div', null, 'model-loading-skeleton');
  skeleton.setAttribute('aria-hidden', 'true');
  skeleton.append(
    el('div', null, 'model-skeleton-bar model-skeleton-short'),
    el('div', null, 'model-skeleton-bar model-skeleton-input'),
    el('div', null, 'model-skeleton-card'),
  );
  panel.append(heading, status, skeleton);
  return panel;
}

export function renderLibraryError(error, { folderId, onRetry, onRoot }) {
  const panel = el('section', null, 'panel empty-state kb-state-panel');
  const isForbidden = error.status === 403;
  const isMissing = error.status === 404;
  const title = isForbidden ? '无权访问知识库' : (isMissing ? '目录不存在或已被删除' : '无法加载知识库');
  const detail = el('p', error.message || '请稍后重试。', 'admin-state-error');
  detail.setAttribute('role', 'alert');
  const actions = el('div', null, 'actions');
  if (isMissing || (folderId && !isForbidden)) {
    actions.append(button('返回根目录', onRoot, isMissing ? 'primary' : 'secondary'));
  }
  actions.append(button('重试', onRetry, isMissing ? 'secondary' : 'primary'));
  panel.append(el('h2', title), detail, actions);
  return panel;
}

export function createSelectionBar(handlers) {
  const bar = el('div', null, 'kb-selection-bar');
  bar.setAttribute('role', 'region');
  bar.setAttribute('aria-label', '批量操作栏');
  bar.hidden = true;
  const summary = el('span', '', 'kb-bar-summary');
  const actions = el('div', null, 'kb-bar-actions');
  const moveBtn = button('移动到…', handlers.onMove, 'secondary kb-bar-btn');
  const cutBtn = button('剪切', handlers.onCut, 'secondary kb-bar-btn');
  cutBtn.title = '剪切所选项目（Ctrl+X）';
  const delBtn = button('删除', handlers.onDelete, 'quiet destructive kb-bar-btn');
  delBtn.title = '删除所选项目（Delete）';
  const clearBtn = button('取消选择', handlers.onClear, 'quiet kb-bar-btn');
  actions.append(moveBtn, cutBtn, delBtn, clearBtn);
  bar.append(summary, actions);

  return {
    el: bar,
    sync(selectedItems, busy) {
      if (!selectedItems.length) {
        bar.hidden = true;
        return;
      }
      const stats = formatItemSummary(selectedItems);
      summary.textContent = `已选 ${stats.total} 项（${stats.detail}）`;
      moveBtn.disabled = busy;
      cutBtn.disabled = busy;
      delBtn.disabled = busy;
      clearBtn.disabled = busy;
      bar.hidden = false;
    },
  };
}

export function createClipboardBar(handlers) {
  const bar = el('div', null, 'kb-clipboard-bar');
  bar.setAttribute('role', 'region');
  bar.setAttribute('aria-label', '剪切板操作栏');
  bar.hidden = true;
  const summary = el('span', '', 'kb-bar-summary');
  const actions = el('div', null, 'kb-bar-actions');
  const pasteBtn = button('粘贴到此处', handlers.onPaste, 'primary kb-bar-btn');
  pasteBtn.title = '粘贴到当前目录（Ctrl+V）';
  const cancelBtn = button('取消剪切', handlers.onCancel, 'quiet kb-bar-btn');
  actions.append(pasteBtn, cancelBtn);
  bar.append(summary, actions);

  return {
    el: bar,
    sync(folderId, busy) {
      const clip = getLibraryClipboard();
      if (!clip?.items?.length) {
        bar.hidden = true;
        return;
      }
      const stats = formatItemSummary(clip.items);
      const allHere = clip.items.every(item => (item.parent_id ?? null) === (folderId ?? null));
      summary.textContent = allHere
        ? `已剪切 ${stats.total} 项（${stats.detail}），请进入目标文件夹后粘贴`
        : `已剪切 ${stats.total} 项（来自「${clip.sourcePathText}」）`;
      pasteBtn.disabled = busy || allHere;
      pasteBtn.textContent = busy ? '正在粘贴…' : '粘贴到此处';
      cancelBtn.disabled = busy;
      bar.hidden = false;
    },
  };
}

export function attachDropZone(targetEl, { canAccept, onDrop }) {
  targetEl.addEventListener('dragover', event => {
    if (!canAccept(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    targetEl.classList.add('is-drop-target');
  });
  targetEl.addEventListener('dragleave', event => {
    if (!targetEl.contains(event.relatedTarget)) {
      targetEl.classList.remove('is-drop-target');
    }
  });
  targetEl.addEventListener('drop', event => {
    targetEl.classList.remove('is-drop-target');
    if (!canAccept(event)) return;
    event.preventDefault();
    onDrop(event);
  });
}

function buildCheckbox(entry, { checked, onCheckClick }) {
  const wrap = el('label', null, 'kb-check-wrap');
  const checkbox = el('input', null, 'kb-row-check');
  checkbox.type = 'checkbox';
  checkbox.checked = checked;
  checkbox.dataset.itemKey = entry.key;
  const noun = entry.kind === 'folder' ? '文件夹' : '文档';
  checkbox.setAttribute('aria-label', `选择${noun}「${entry.name}」`);
  wrap.addEventListener('click', event => event.stopPropagation());
  checkbox.addEventListener('click', event => {
    event.stopPropagation();
    onCheckClick(entry, event);
  });
  wrap.append(checkbox);
  return wrap;
}

function bindRowDrag(li, entry, drag) {
  li.draggable = true;
  li.addEventListener('dragstart', event => {
    if (event.target?.closest?.('.kb-row-actions, .kb-check-wrap')) {
      event.preventDefault();
      return;
    }
    drag.onStart(entry, event);
  });
  li.addEventListener('dragend', () => drag.onEnd());
}

export function buildFolderRow(entry, ctx) {
  const folder = entry.raw;
  const li = el('li', null, 'kb-row kb-folder-row');
  li.dataset.itemKey = entry.key;
  li.dataset.folderId = folder.id;
  if (ctx.isSelected) li.dataset.selected = 'true';
  if (isClipboardItem('folder', folder.id)) li.dataset.cut = 'true';

  if (ctx.canWrite) {
    li.append(buildCheckbox(entry, { checked: ctx.isSelected, onCheckClick: ctx.onCheckClick }));
    bindRowDrag(li, entry, ctx.drag);
    attachDropZone(li, {
      canAccept: event => ctx.drag.canDropInto(folder.id, event),
      onDrop: event => ctx.drag.onDropInto(folder.id, folder.name, event),
    });
  }

  const openBtn = el('button', null, 'kb-row-main');
  openBtn.type = 'button';
  openBtn.append(folderIcon(), el('span', folder.name, 'kb-row-title'));
  openBtn.addEventListener('mousedown', event => { if (event.shiftKey && ctx.canWrite) event.preventDefault(); });
  openBtn.addEventListener('click', event => ctx.onRowClick(entry, event));
  li.append(openBtn);

  if (ctx.canWrite) {
    const rowActions = el('div', null, 'kb-row-actions');
    rowActions.append(
      button('重命名', () => ctx.onRename(folder), 'quiet kb-row-btn'),
      button('删除', () => ctx.onDelete(folder), 'quiet kb-row-btn kb-row-danger'),
    );
    li.append(rowActions);
  }
  return li;
}

export function buildDocumentRow(entry, ctx) {
  const doc = entry.raw;
  const li = el('li', null, 'kb-row kb-doc-row');
  li.dataset.itemKey = entry.key;
  if (ctx.isSelected) li.dataset.selected = 'true';
  if (isClipboardItem('document', doc.id)) li.dataset.cut = 'true';

  if (ctx.canWrite) {
    li.append(buildCheckbox(entry, { checked: ctx.isSelected, onCheckClick: ctx.onCheckClick }));
    bindRowDrag(li, entry, ctx.drag);
  }

  const ext = fileExtension(doc.filename).replace('.', '').toUpperCase() || 'FILE';
  const btn = el('button', null, 'kb-row-main');
  btn.type = 'button';
  btn.dataset.docId = doc.id;
  btn.setAttribute('aria-pressed', String(doc.id === ctx.selectedDocId));
  const copy = el('span', null, 'kb-doc-copy');
  copy.append(el('span', doc.name, 'kb-row-title'));
  const subParts = [];
  if (doc.name !== doc.filename) subParts.push(doc.filename);
  if (doc.visibility !== 'workspace') subParts.push('仅管理员可见');
  if (subParts.length) copy.append(el('small', subParts.join(' · ')));
  btn.append(el('span', ext, 'kb-ext'), copy);
  btn.addEventListener('mousedown', event => { if (event.shiftKey && ctx.canWrite) event.preventDefault(); });
  btn.addEventListener('click', event => ctx.onRowClick(entry, event));
  li.append(btn);
  return li;
}

export function renderBreadcrumbs(breadcrumbs, { onNavigate, canWrite, drag }) {
  const nav = el('nav', null, 'kb-breadcrumbs');
  nav.setAttribute('aria-label', '目录路径');
  const list = el('ol');
  const addCrumb = (id, name, isLast) => {
    const li = el('li');
    if (isLast) {
      li.append(el('span', name, 'kb-crumb-current'));
    } else {
      const btn = button(name, () => onNavigate(id), 'quiet kb-crumb');
      if (canWrite && drag) {
        attachDropZone(btn, {
          canAccept: event => drag.canDropInto(id, event),
          onDrop: event => drag.onDropInto(id, name, event),
        });
      }
      li.append(btn);
    }
    list.append(li);
  };
  addCrumb(null, '根目录', breadcrumbs.length === 0);
  breadcrumbs.forEach((crumb, index) => addCrumb(crumb.id, crumb.name, index === breadcrumbs.length - 1));
  nav.append(list);
  return nav;
}

export function createDragController({ browserPanel, folderId, selection, getOrdered, isBusy, onMove }) {
  let dragItems = [];

  function resolveItems(event) {
    if (dragItems.length) return dragItems;
    try {
      const raw = event?.dataTransfer?.getData?.(DRAG_MIME);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  return {
    onStart(entry, event) {
      if (isBusy()) { event.preventDefault(); return; }
      const ordered = getOrdered();
      dragItems = selection.has(entry.key) ? selection.selectedItems(ordered) : [entry];
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData(DRAG_MIME, JSON.stringify(dragItems));
        event.dataTransfer.setData('text/plain', dragItems.map(item => item.name).join(', '));
      }
      const draggedKeys = new Set(dragItems.map(item => item.key));
      for (const row of browserPanel.querySelectorAll('.kb-row')) {
        row.classList.toggle('is-dragging', draggedKeys.has(row.dataset.itemKey));
      }
    },
    onEnd() {
      dragItems = [];
      for (const node of browserPanel.querySelectorAll('.is-dragging, .is-drop-target')) {
        node.classList.remove('is-dragging', 'is-drop-target');
      }
    },
    canDropInto(targetFolderId, event) {
      if (isBusy() || targetFolderId === folderId) return false;
      const items = resolveItems(event);
      return items.length > 0 && !items.some(item => item.kind === 'folder' && item.id === targetFolderId);
    },
    onDropInto(targetFolderId, targetLabel, event) {
      const items = resolveItems(event);
      this.onEnd();
      if (!items.length || targetFolderId === folderId) return;
      if (items.some(item => item.kind === 'folder' && item.id === targetFolderId)) return;
      onMove(items, targetFolderId, targetLabel);
    },
  };
}

export function bindLibraryShortcuts({ ui, workspace, browserPanel, canWrite, selection, getOrdered, handlers }) {
  const onKeyDown = event => {
    if (!ui.fresh() || !workspace.isConnected) {
      document.removeEventListener('keydown', onKeyDown);
      return;
    }
    if (!canWrite || !isLibraryShortcutContext(event, browserPanel)) return;
    const mod = (event.ctrlKey || event.metaKey) && !event.altKey;
    const key = event.key.toLowerCase();
    const ordered = getOrdered();
    const textSelection = browserPanel.ownerDocument.defaultView?.getSelection?.()?.toString().trim();

    if (mod && key === 'a') {
      if (!ordered.length) return;
      event.preventDefault();
      selection.selectAll(ordered.map(item => item.key));
      handlers.sync();
    } else if (mod && key === 'x') {
      const picked = selection.selectedItems(ordered);
      if (!picked.length || textSelection) return;
      event.preventDefault();
      handlers.onCut(picked);
    } else if (mod && key === 'v') {
      if (!getLibraryClipboard()?.items?.length) return;
      event.preventDefault();
      handlers.onPaste();
    } else if (!mod && !event.altKey && !event.shiftKey && event.key === 'Delete') {
      const picked = selection.selectedItems(ordered);
      if (!picked.length) return;
      event.preventDefault();
      handlers.onDelete(picked);
    } else if (!mod && !event.altKey && event.key === 'Escape') {
      if (selection.size() > 0) {
        event.preventDefault();
        selection.clear();
        handlers.sync();
      } else if (getLibraryClipboard()?.items?.length) {
        event.preventDefault();
        handlers.onCancelCut();
      }
    }
  };
  document.addEventListener('keydown', onKeyDown);
}
