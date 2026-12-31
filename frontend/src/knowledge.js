import { button, element as el, refreshButton, scrollRegion } from './ui.js';
import { confirmation } from './confirmation.js';
import {
  deleteDocument,
  loadChunkPage,
  loadLibrary,
  moveLibraryItems,
  sourceDownloadUrl,
} from './knowledge-api.js';
import {
  editDocumentDialog,
  folderNameDialog,
  replaceFileDialog,
  uploadDialog,
} from './knowledge-dialogs.js';
import { batchUploadDialog } from './knowledge-batch-dialog.js';
import { batchDeleteDialog, moveItemsDialog } from './knowledge-batch-ops-dialogs.js';
import {
  clearLibraryClipboard,
  clearLibraryClipboardIfOverlapping,
  consumeLibraryClipboard,
  createSelectionModel,
  formatItemSummary,
  getLibraryClipboard,
  isClipboardItem,
  itemKey,
  setLibraryClipboard,
  subscribeLibraryClipboard,
} from './knowledge-selection.js';
import {
  bindLibraryShortcuts,
  buildDocumentRow,
  buildFolderRow,
  createClipboardBar,
  createDragController,
  createSelectionBar,
  renderBreadcrumbs,
  renderLibraryError,
  renderLibraryLoading,
} from './knowledge-explorer.js';

function knowledgeHash(folderId, docId) {
  const params = new URLSearchParams();
  if (folderId) params.set('folder', folderId);
  if (docId) params.set('doc', docId);
  const qs = params.toString();
  return qs ? `knowledge?${qs}` : 'knowledge';
}

function chunkLocation(chunk) {
  if (chunk.page) return `第 ${chunk.page} 页`;
  if (chunk.line_start) return `第 ${chunk.line_start}–${chunk.line_end} 行`;
  return `第 ${chunk.ordinal} 段`;
}

function setNotice(notice) {
  const node = document.querySelector('#notice');
  if (!node) return;
  const payload = typeof notice === 'string' ? { text: notice, tone: 'success' } : notice;
  node.replaceChildren();
  if (!payload?.text) {
    delete node.dataset.tone;
    return;
  }
  node.dataset.tone = payload.tone || 'success';
  node.append(payload.text);
  if (payload.refreshAction && payload.onAction) {
    node.append(' ', refreshButton(payload.onAction, { className: 'secondary kb-inline-retry', describedBy: 'title' }));
  } else if (payload.actionLabel && payload.onAction) {
    node.append(' ', button(payload.actionLabel, payload.onAction, 'secondary kb-inline-retry'));
  }
}

function renderChunkPreview(ui, doc) {
  const section = el('section', null, 'kb-chunks');
  const head = el('div', null, 'kb-chunks-head');
  head.append(el('h3', '解析片段预览'));
  const scroll = scrollRegion('解析片段预览', 'kb-chunks-scroll');
  const body = el('div', null, 'kb-chunks-body');
  const footer = el('div', null, 'kb-chunks-footer');
  scroll.append(body, footer);
  section.append(head, scroll);
  let cursor = null;
  let loaded = 0;

  async function loadMore(initial = false) {
    const focusInFooter = Boolean(footer.contains(document.activeElement));
    if (initial) {
      body.replaceChildren(el('p', '正在读取解析片段…', 'kb-muted'));
      scroll.scrollTop = 0;
    }
    footer.replaceChildren();
    if (!initial && focusInFooter) scroll.focus({ preventScroll: true });
    try {
      const page = await loadChunkPage(doc.id, cursor);
      if (!ui.fresh()) return;
      if (initial) body.replaceChildren();
      for (const chunk of page.chunks) {
        loaded++;
        const card = el('article', null, 'kb-chunk');
        const meta = el('header', null, 'kb-chunk-meta');
        meta.append(el('span', `#${chunk.ordinal} · ${chunkLocation(chunk)}`, 'kb-chunk-loc'));
        if (chunk.section_path?.length) {
          meta.append(el('span', chunk.section_path.join(' › '), 'kb-chunk-section'));
        }
        card.append(meta, el('p', chunk.text, 'kb-chunk-text'));
        body.append(card);
      }
      if (loaded === 0) body.replaceChildren(el('p', '该文档暂无可预览的解析片段。', 'kb-muted'));
      cursor = page.next_cursor;
      if (cursor) {
        const more = button('加载更多片段', () => {
          more.disabled = true;
          more.textContent = '正在加载…';
          loadMore(false);
        });
        footer.append(more);
      }
    } catch (failure) {
      if (!ui.fresh()) return;
      if (failure.status === 401) { ui.fail(failure); return; }
      const err = el('p', failure.message || '无法加载解析片段', 'kb-dialog-error');
      const retry = button('重试加载片段', () => loadMore(loaded === 0));
      footer.replaceChildren(err, retry);
      if (loaded === 0) body.replaceChildren();
    }
  }

  loadMore(true);
  return section;
}

function visibleEntries(data, folderId, filterTerm) {
  const needle = filterTerm.trim().toLocaleLowerCase();
  const folders = data.folders.filter(f => !needle || f.name.toLocaleLowerCase().includes(needle));
  const docs = data.documents.filter(d => !needle
    || [d.name, d.filename].some(v => v.toLocaleLowerCase().includes(needle)));
  const ordered = [
    ...folders.map(f => ({
      kind: 'folder', id: f.id, parent_id: f.parent_id ?? folderId ?? null,
      name: f.name, key: itemKey('folder', f.id), raw: f,
    })),
    ...docs.map(d => ({
      kind: 'document', id: d.id, parent_id: d.folder_id ?? folderId ?? null,
      name: d.name, key: itemKey('document', d.id), raw: d,
    })),
  ];
  return { folders, docs, ordered };
}

function buildDetailContent({ ui, doc, totalDocs, folderPathText, folderId, dialogs, refreshWithNotice }) {
  if (!doc) {
    const empty = el('div', null, 'kb-detail-empty');
    empty.append(
      el('h2', '文档详情'),
      el('p', totalDocs
        ? '从左侧选择一篇文档，查看元数据、管理文件或预览解析片段。'
        : '当前目录下还没有文档。点击右上角「上传文档」添加到知识库，默认即可在网页对话中检索。', 'kb-muted'),
    );
    return [empty];
  }
  const header = el('div', null, 'kb-detail-head');
  const title = el('h2', doc.name);
  title.tabIndex = -1;
  header.append(title);
  if (doc.name !== doc.filename) header.append(el('p', doc.filename, 'kb-detail-subtitle'));

  const meta = el('dl', null, 'kb-meta');
  const rows = [
    ['源文件名', doc.filename],
    ['所在目录', folderPathText],
    ['检索状态', doc.visibility === 'workspace' ? '默认可在对话中检索' : '仅管理员可见（私有）'],
    ['文档编号', doc.id],
  ];
  for (const [k, v] of rows) meta.append(el('dt', k), el('dd', v, k === '文档编号' ? 'mono' : undefined));

  const actions = el('div', null, 'kb-detail-actions');
  const download = el('a', '下载原文件', 'kb-download-link');
  download.href = sourceDownloadUrl(doc.id);
  download.setAttribute('download', doc.filename);
  if (doc.can_manage) {
    actions.append(
      button('重命名 / 移动', () => dialogs.editDoc.open(doc)),
      button('替换文件', () => dialogs.replace.open(doc)),
      download,
      button('删除文档', () => dialogs.deleteDoc.open({
        title: `删除文档「${doc.name}」？`,
        paragraphs: [
          `源文件：${doc.filename}`,
          '删除后会同步清除该文档的索引和关联检索追踪记录，且无法恢复。',
        ],
        submit: () => deleteDocument(doc.id),
        done: () => refreshWithNotice(folderId, null, `已删除文档「${doc.name}」`),
      }), 'danger'),
    );
  } else {
    actions.append(download);
  }
  return [header, meta, actions, renderChunkPreview(ui, doc)];
}

function createLibraryDialogs({ ui, folderId, state, selection, refreshWithNotice }) {
  return {
    folder: folderNameDialog(ui, message => refreshWithNotice(folderId, state.selectedDocId, message)),
    upload: uploadDialog(ui, (docId, message) => refreshWithNotice(folderId, docId, message)),
    editDoc: editDocumentDialog(ui, (updated, message) =>
      refreshWithNotice(updated.folder_id || null, updated.id, message)),
    replace: replaceFileDialog(ui, (docId, message) => refreshWithNotice(folderId, docId, message)),
    batch: batchUploadDialog(ui, message => refreshWithNotice(folderId, state.selectedDocId, message)),
    deleteDoc: confirmation(ui, 'delete-doc', '删除文档', '正在删除…'),
    move: moveItemsDialog(ui, {
      onRefresh: () => ui.reload(),
      onDone: ({ result, targetId, targetName, items }) => {
        selection.clear();
        const movedDoc = targetId !== folderId && items.some(i => i.kind === 'document' && i.id === state.selectedDocId);
        const notice = result.moved_count === 0
          ? { text: `所选项目已在「${targetName}」中，无需移动`, tone: 'info' }
          : { text: `已移动 ${result.moved_count} 个项目到「${targetName}」`, tone: 'success' };
        return refreshWithNotice(folderId, movedDoc ? null : state.selectedDocId, notice);
      },
    }),
    batchDelete: batchDeleteDialog(ui, {
      onRefresh: () => ui.reload(),
      onDone: (result, deletedItems) => {
        selection.clear();
        const singleFolder = deletedItems.length === 1 && deletedItems[0].kind === 'folder' ? deletedItems[0] : null;
        if (singleFolder) {
          return refreshWithNotice(folderId, state.selectedDocId, {
            text: `已删除文件夹「${singleFolder.name}」及其中内容`,
            tone: 'success',
          });
        }
        const parts = [];
        if (result.folder_count > 0) parts.push(`${result.folder_count} 个文件夹`);
        if (result.document_count > 0) parts.push(`${result.document_count} 份文档`);
        const text = parts.length ? `已删除 ${parts.join('和 ')}` : '已删除所选项目';
        return refreshWithNotice(folderId, null, { text, tone: 'success' });
      },
    }),
  };
}

function buildSearchToolbar(canWrite) {
  const bar = el('div', null, 'kb-toolbar');
  let selectAllInput = null;
  if (canWrite) {
    const selectAllWrap = el('label', null, 'kb-select-all-wrap');
    selectAllInput = el('input', null, 'kb-select-all');
    selectAllInput.type = 'checkbox';
    selectAllInput.setAttribute('aria-label', '全选当前目录项目');
    selectAllWrap.append(selectAllInput, el('span', '全选'));
    bar.append(selectAllWrap);
  }
  const searchInput = el('input');
  Object.assign(searchInput, {
    type: 'search',
    placeholder: '筛选当前目录的文件夹或文档…',
    'aria-label': '筛选当前目录的文件夹或文档',
  });
  const countBadge = el('span', '', 'kb-count');
  bar.append(searchInput, countBadge);
  return { bar, selectAllInput, searchInput, countBadge };
}

function renderEmptyList({ currentFolder, folderId, folderPathText, data, dialogs }) {
  const empty = el('div', null, 'kb-empty');
  empty.append(
    el('h3', currentFolder ? `「${currentFolder.name}」中还没有内容` : '知识库还是空的'),
    el('p', '可以按业务主题建文件夹分类管理，支持上传 Markdown、TXT、Word（.docx）和 PDF 文档。'),
  );
  if (data.can_write) {
    const cta = el('div', null, 'actions');
    cta.append(
      button('新建文件夹', () => dialogs.folder.openCreate(folderId)),
      button('批量导入', () => dialogs.batch.open(folderId, folderPathText)),
      button('上传文档', () => dialogs.upload.open(folderId, currentFolder?.name || ''), 'primary'),
    );
    empty.append(cta);
  }
  return empty;
}

function createMoveRunner({ ui, workspace, folderId, state, selection, syncSelectionUi, refreshWithNotice }) {
  return async function executeMove(items, targetId, targetLabel, { fromClipboard = false, clipId = null } = {}) {
    if (state.busyMove || !items.length) return;
    const expectedClipId = fromClipboard ? clipId : (getLibraryClipboard()?.id ?? null);
    state.busyMove = true;
    syncSelectionUi();
    try {
      const result = await moveLibraryItems(items, targetId);
      if (fromClipboard) consumeLibraryClipboard(expectedClipId);
      else clearLibraryClipboardIfOverlapping(items, expectedClipId);
      if (!ui.fresh()) return;
      selection.clear();
      const movedDoc = targetId !== folderId && items.some(i => i.kind === 'document' && i.id === state.selectedDocId);
      const notice = result.moved_count === 0
        ? { text: `所选项目已在「${targetLabel}」中，无需移动`, tone: 'info' }
        : { text: `${fromClipboard ? '已粘贴移动' : '已移动'} ${result.moved_count} 个项目到「${targetLabel}」`, tone: 'success' };
      await refreshWithNotice(folderId, movedDoc ? null : state.selectedDocId, notice);
    } catch (failure) {
      if (!ui.fresh()) return;
      if (failure.status === 401) { ui.fail(failure); return; }
      setNotice({
        text: failure.message, tone: 'error',
        refreshAction: failure.status === 409, onAction: () => ui.reload(),
      });
    } finally {
      state.busyMove = false;
      if (ui.fresh() && workspace.isConnected) syncSelectionUi();
    }
  };
}

function renderListItems(ctx) {
  const { listWrap, data, folderId, folderPathText, currentFolder, state, selection, dialogs, countBadge, searchInput } = ctx;
  const { folders, docs, ordered } = visibleEntries(data, folderId, state.filterTerm);
  selection.prune(ordered.map(item => item.key));
  countBadge.textContent = `${folders.length} 个目录 · ${docs.length} 份文档`;
  listWrap.replaceChildren();
  listWrap.scrollTop = 0;

  if (data.folders.length === 0 && data.documents.length === 0) {
    listWrap.append(renderEmptyList({ currentFolder, folderId, folderPathText, data, dialogs }));
    return ctx.syncSelectionUi();
  }
  if (folders.length === 0 && docs.length === 0) {
    const empty = el('div', null, 'kb-empty');
    empty.append(
      el('h3', '没有匹配的文件夹或文档'),
      el('p', '换个关键词试试，或清空筛选查看当前目录全部内容。'),
      button('清空筛选', () => { searchInput.value = ''; state.filterTerm = ''; renderListItems(ctx); }),
    );
    listWrap.append(empty);
    return ctx.syncSelectionUi();
  }

  const folderEntries = ordered.filter(item => item.kind === 'folder');
  if (folderEntries.length > 0) {
    const list = el('ul', null, 'kb-items kb-folders');
    list.setAttribute('aria-label', '子文件夹');
    for (const entry of folderEntries) {
      list.append(buildFolderRow(entry, {
        canWrite: data.can_write, isSelected: selection.has(entry.key), drag: ctx.drag,
        onCheckClick: ctx.onCheckClick, onRowClick: ctx.onRowClick,
        onRename: folder => dialogs.folder.openRename(folder),
        onDelete: folder => dialogs.batchDelete.open([{
          kind: 'folder',
          id: folder.id,
          parent_id: folder.parent_id ?? folderId ?? null,
          name: folder.name,
        }]),
      }));
    }
    listWrap.append(list);
  }

  const docEntries = ordered.filter(item => item.kind === 'document');
  if (docEntries.length > 0) {
    const list = el('ul', null, 'kb-items kb-docs');
    list.setAttribute('aria-label', '文档列表');
    for (const entry of docEntries) {
      list.append(buildDocumentRow(entry, {
        canWrite: data.can_write, isSelected: selection.has(entry.key),
        selectedDocId: state.selectedDocId, drag: ctx.drag,
        onCheckClick: ctx.onCheckClick, onRowClick: ctx.onRowClick,
      }));
    }
    listWrap.append(list);
  }
  ctx.syncSelectionUi();
}

function createSelectionSync({ selectAllInput, listWrap, selection, getOrdered, state, data, selectionBar, clipboardBar, folderId }) {
  return () => {
    const ordered = getOrdered();
    const picked = selection.selectedItems(ordered);
    if (selectAllInput) {
      selectAllInput.disabled = ordered.length === 0 || state.busyMove;
      selectAllInput.checked = ordered.length > 0 && picked.length === ordered.length;
      selectAllInput.indeterminate = picked.length > 0 && picked.length < ordered.length;
    }
    for (const row of listWrap.querySelectorAll('.kb-row')) {
      const key = row.dataset.itemKey;
      const checked = selection.has(key);
      row.dataset.selected = String(checked);
      const [kind, id] = key.split(':');
      row.dataset.cut = String(isClipboardItem(kind, id));
      const box = row.querySelector('.kb-row-check');
      if (box) box.checked = checked;
    }
    if (data.can_write) {
      selectionBar.sync(picked, state.busyMove);
      clipboardBar.sync(folderId, state.busyMove);
    }
  };
}

function mountLibraryWorkspace({ ui, data, folderId, state, navigate, refreshWithNotice }) {
  const currentFolder = data.breadcrumbs.at(-1) ?? null;
  const folderPathText = data.breadcrumbs.length ? data.breadcrumbs.map(c => c.name).join(' / ') : '根目录';
  const selection = createSelectionModel();
  const dialogs = createLibraryDialogs({ ui, folderId, state, selection, refreshWithNotice });

  if (data.can_write) {
    ui.setRefreshHidden?.(false);
    ui.pageActions.append(
      button('新建文件夹', () => dialogs.folder.openCreate(folderId)),
      button('批量导入', () => dialogs.batch.open(folderId, folderPathText)),
      button('上传文档', () => dialogs.upload.open(folderId, currentFolder?.name || ''), 'primary'),
    );
  }

  const workspace = el('section', null, 'kb-workspace');
  const browserPanel = el('section', null, 'panel kb-browser');
  const detailPanel = el('section', null, 'panel kb-detail');
  workspace.append(browserPanel, detailPanel);
  ui.view.replaceChildren(workspace, ...Object.values(dialogs).map(d => d.dialog));

  const getOrdered = () => visibleEntries(data, folderId, state.filterTerm).ordered;
  const listWrap = scrollRegion('文件夹与文档列表', 'kb-list-wrap');
  const { bar: searchBar, selectAllInput, searchInput, countBadge } = buildSearchToolbar(data.can_write);

  let syncSelectionUi = () => {};
  const executeMove = createMoveRunner({
    ui, workspace, folderId, state, selection, syncSelectionUi: () => syncSelectionUi(), refreshWithNotice,
  });
  const cutItems = items => {
    if (!items.length) return;
    setLibraryClipboard({ sourceFolderId: folderId, sourcePathText: folderPathText, items });
    const stats = formatItemSummary(items);
    syncSelectionUi();
    setNotice({
      text: `已剪切 ${stats.total} 项（${stats.detail}），进入目标文件夹后可按 Ctrl+V 或点击「粘贴到此处」`,
      tone: 'info',
    });
  };
  const pasteClipboard = () => {
    const clip = getLibraryClipboard();
    if (!clip?.items?.length) return;
    if (clip.items.every(item => (item.parent_id ?? null) === (folderId ?? null))) {
      return setNotice({ text: '所选项目已在当前目录，请先进入目标文件夹后再粘贴', tone: 'info' });
    }
    executeMove(clip.items, folderId, currentFolder?.name || '根目录', {
      fromClipboard: true,
      clipId: clip.id,
    });
  };

  const selectionBar = createSelectionBar({
    onMove: () => { const picked = selection.selectedItems(getOrdered()); if (picked.length) dialogs.move.open(picked, folderId); },
    onCut: () => cutItems(selection.selectedItems(getOrdered())),
    onDelete: () => { const picked = selection.selectedItems(getOrdered()); if (picked.length) dialogs.batchDelete.open(picked); },
    onClear: () => { selection.clear(); syncSelectionUi(); },
  });
  const clipboardBar = createClipboardBar({
    onPaste: pasteClipboard,
    onCancel: () => { clearLibraryClipboard(); syncSelectionUi(); setNotice({ text: '已取消剪切', tone: 'info' }); },
  });
  syncSelectionUi = createSelectionSync({
    selectAllInput, listWrap, selection, getOrdered, state, data, selectionBar, clipboardBar, folderId,
  });
  subscribeLibraryClipboard(() => {
    if (!ui.fresh() || !workspace.isConnected) return false;
    syncSelectionUi();
    return true;
  });

  const drag = createDragController({
    browserPanel, folderId, selection, getOrdered, isBusy: () => state.busyMove,
    onMove: (items, targetId, targetLabel) => executeMove(items, targetId, targetLabel),
  });
  const breadcrumbs = renderBreadcrumbs(data.breadcrumbs, {
    onNavigate: nextId => navigate(nextId), canWrite: data.can_write, drag,
  });
  let browserHead = breadcrumbs;
  if (!data.can_write && ui.dockRefresh) {
    browserHead = el('div', null, 'kb-browser-head');
    browserHead.append(breadcrumbs);
    ui.dockRefresh(browserHead, { describedBy: 'title' });
  }
  browserPanel.append(browserHead, searchBar, selectionBar.el, clipboardBar.el, listWrap);

  const renderDetail = () => detailPanel.replaceChildren(...buildDetailContent({
    ui, doc: state.selectedDoc, totalDocs: data.documents.length,
    folderPathText, folderId, dialogs, refreshWithNotice,
  }));
  const onCheckClick = (entry, event) => {
    const keys = getOrdered().map(item => item.key);
    if (event.shiftKey) selection.selectRange(keys, entry.key, true);
    else selection.toggle(entry.key);
    syncSelectionUi();
  };
  const onRowClick = (entry, event) => {
    if (data.can_write && (event.ctrlKey || event.metaKey) && !event.shiftKey) {
      event.preventDefault();
      selection.toggle(entry.key);
      return syncSelectionUi();
    }
    if (data.can_write && event.shiftKey) {
      event.preventDefault();
      selection.selectRange(getOrdered().map(i => i.key), entry.key, event.ctrlKey || event.metaKey);
      return syncSelectionUi();
    }
    if (entry.kind === 'folder') return navigate(entry.id);
    if (data.can_write && selection.size() === 0) selection.setAnchor(entry.key);
    const doc = entry.raw;
    if (doc.id === state.selectedDocId) return;
    state.selectedDoc = doc;
    state.selectedDocId = doc.id;
    for (const rowBtn of listWrap.querySelectorAll('.kb-doc-row .kb-row-main')) {
      rowBtn.setAttribute('aria-pressed', String(rowBtn.dataset.docId === doc.id));
    }
    renderDetail();
  };

  const listCtx = {
    listWrap, data, folderId, folderPathText, currentFolder, state, selection, dialogs,
    countBadge, searchInput, drag, onCheckClick, onRowClick, syncSelectionUi,
  };
  if (selectAllInput) {
    selectAllInput.addEventListener('change', () => {
      if (selectAllInput.checked) selection.selectAll(getOrdered().map(item => item.key));
      else selection.clear();
      syncSelectionUi();
    });
  }
  searchInput.oninput = () => { state.filterTerm = searchInput.value; renderListItems(listCtx); };
  bindLibraryShortcuts({
    ui, workspace, browserPanel, canWrite: data.can_write, selection, getOrdered,
    handlers: {
      sync: syncSelectionUi, onCut: cutItems, onPaste: pasteClipboard,
      onDelete: items => dialogs.batchDelete.open(items),
      onCancelCut: () => { clearLibraryClipboard(); syncSelectionUi(); setNotice({ text: '已取消剪切', tone: 'info' }); },
    },
  });
  renderListItems(listCtx);
  renderDetail();
}

export async function knowledge(ui, query = new URLSearchParams()) {
  const folderId = query.get('folder') || null;
  const navigate = (nextFolderId, nextDocId = null) => {
    const target = knowledgeHash(nextFolderId, nextDocId);
    if (location.hash.slice(1) === target) ui.reload();
    else location.hash = target;
  };
  const refreshWithNotice = async (nextFolderId, nextDocId, notice) => {
    const target = knowledgeHash(nextFolderId, nextDocId);
    if (location.hash.slice(1) === target) await ui.reload();
    else location.hash = target;
    if (notice) setNotice(notice);
  };

  ui.setRefreshHidden?.(true);
  ui.view.replaceChildren(renderLibraryLoading());
  let data;
  try {
    data = await loadLibrary(folderId);
  } catch (error) {
    if (!ui.fresh()) return;
    if (error.status === 401) return ui.fail(error);
    if (error.status === 403) {
      await ui.fail(error);
      if (!ui.fresh()) return;
      setNotice('');
    }
    ui.setRefreshHidden?.(true);
    ui.view.replaceChildren(renderLibraryError(error, {
      folderId, onRetry: () => ui.reload(), onRoot: () => navigate(null),
    }));
    return;
  }
  if (!ui.fresh()) return;

  const requestedDocId = query.get('doc') || null;
  const selectedDoc = data.documents.find(d => d.id === requestedDocId) ?? data.documents[0] ?? null;
  const state = {
    selectedDoc,
    selectedDocId: selectedDoc?.id ?? null,
    filterTerm: '',
    busyMove: false,
  };
  mountLibraryWorkspace({ ui, data, folderId, state, navigate, refreshWithNotice });
}
