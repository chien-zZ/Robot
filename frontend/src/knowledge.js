import { button, element as el } from './ui.js';
import { confirmation } from './confirmation.js';
import {
  deleteDocument,
  fileExtension,
  loadChunkPage,
  loadLibrary,
  sourceDownloadUrl,
} from './knowledge-api.js';
import {
  deleteFolderDialog,
  editDocumentDialog,
  folderNameDialog,
  replaceFileDialog,
  uploadDialog,
} from './knowledge-dialogs.js';
import { batchUploadDialog } from './knowledge-batch-dialog.js';

function knowledgeHash(folderId, docId) {
  const params = new URLSearchParams();
  if (folderId) params.set('folder', folderId);
  if (docId) params.set('doc', docId);
  const qs = params.toString();
  return qs ? `knowledge?${qs}` : 'knowledge';
}

function folderIcon() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'kb-icon');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('fill', 'currentColor');
  path.setAttribute('d', 'M2.5 5.25A2.25 2.25 0 0 1 4.75 3h3.1a2.25 2.25 0 0 1 1.6.66l.89.9c.14.14.33.22.53.22h4.38A2.25 2.25 0 0 1 17.5 7v7.75A2.25 2.25 0 0 1 15.25 17H4.75a2.25 2.25 0 0 1-2.25-2.25v-9.5Z');
  svg.append(path);
  return svg;
}

function chunkLocation(chunk) {
  if (chunk.page) return `第 ${chunk.page} 页`;
  if (chunk.line_start) return `第 ${chunk.line_start}–${chunk.line_end} 行`;
  return `第 ${chunk.ordinal} 段`;
}

function setNotice(text) {
  const node = document.querySelector('#notice');
  if (node) node.textContent = text;
}

function renderBreadcrumbs(breadcrumbs, onNavigate) {
  const nav = el('nav', null, 'kb-breadcrumbs');
  nav.setAttribute('aria-label', '目录路径');
  const list = el('ol');
  const rootItem = el('li');
  if (breadcrumbs.length === 0) {
    rootItem.append(el('span', '根目录', 'kb-crumb-current'));
  } else {
    rootItem.append(button('根目录', () => onNavigate(null), 'quiet kb-crumb'));
  }
  list.append(rootItem);
  breadcrumbs.forEach((crumb, index) => {
    const li = el('li');
    const isLast = index === breadcrumbs.length - 1;
    if (isLast) {
      li.append(el('span', crumb.name, 'kb-crumb-current'));
    } else {
      li.append(button(crumb.name, () => onNavigate(crumb.id), 'quiet kb-crumb'));
    }
    list.append(li);
  });
  nav.append(list);
  return nav;
}

function renderChunkPreview(ui, doc) {
  const section = el('section', null, 'kb-chunks');
  const head = el('div', null, 'kb-chunks-head');
  head.append(el('h3', '解析片段预览'));
  const body = el('div', null, 'kb-chunks-body');
  const footer = el('div', null, 'kb-chunks-footer');
  section.append(head, body, footer);
  let cursor = null;
  let loaded = 0;

  async function loadMore(initial = false) {
    if (initial) body.replaceChildren(el('p', '正在读取解析片段…', 'kb-muted'));
    footer.replaceChildren();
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
        const text = el('p', chunk.text, 'kb-chunk-text');
        card.append(meta, text);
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

export async function knowledge(ui, query = new URLSearchParams()) {
  const folderId = query.get('folder') || null;
  let selectedDocId = query.get('doc') || null;
  let filterTerm = '';
  const data = await loadLibrary(folderId);
  if (!ui.fresh()) return;

  const currentFolder = data.breadcrumbs.at(-1) ?? null;
  const folderPathText = data.breadcrumbs.length ? data.breadcrumbs.map(c => c.name).join(' / ') : '根目录';

  const navigate = (nextFolderId, nextDocId = null) => {
    const target = knowledgeHash(nextFolderId, nextDocId);
    if (location.hash.slice(1) === target) ui.reload();
    else location.hash = target;
  };

  const refreshWithNotice = async (nextFolderId, nextDocId, message) => {
    const target = knowledgeHash(nextFolderId, nextDocId);
    if (location.hash.slice(1) === target) await ui.reload();
    else location.hash = target;
    if (message) setNotice(message);
  };

  const folderModal = folderNameDialog(ui, message => refreshWithNotice(folderId, selectedDocId, message));
  const deleteFolderModal = deleteFolderDialog(ui, folder =>
    refreshWithNotice(folderId, selectedDocId, `已删除文件夹「${folder.name}」及其中内容`));
  const uploadModal = uploadDialog(ui, (docId, message) => refreshWithNotice(folderId, docId, message));
  const editDocModal = editDocumentDialog(ui, (updated, message) =>
    refreshWithNotice(updated.folder_id || null, updated.id, message));
  const replaceModal = replaceFileDialog(ui, (docId, message) => refreshWithNotice(folderId, docId, message));
  const batchModal = batchUploadDialog(ui, message => refreshWithNotice(folderId, selectedDocId, message));
  const deleteDocModal = confirmation(ui, 'delete-doc', '删除文档', '正在删除…');

  if (data.can_write) {
    ui.pageActions.append(
      button('新建文件夹', () => folderModal.openCreate(folderId)),
      button('批量导入', () => batchModal.open(folderId, folderPathText)),
      button('上传文档', () => uploadModal.open(folderId, currentFolder?.name || ''), 'primary'),
    );
  }

  const workspace = el('section', null, 'kb-workspace');
  const browserPanel = el('section', null, 'panel kb-browser');
  const detailPanel = el('section', null, 'panel kb-detail');
  workspace.append(browserPanel, detailPanel);
  ui.view.append(
    workspace,
    folderModal.dialog,
    deleteFolderModal.dialog,
    uploadModal.dialog,
    batchModal.dialog,
    editDocModal.dialog,
    replaceModal.dialog,
    deleteDocModal.dialog,
  );

  const listWrap = el('div', null, 'kb-list-wrap');
  const searchBar = el('div', null, 'kb-toolbar');
  const searchInput = el('input');
  Object.assign(searchInput, {
    type: 'search',
    placeholder: '筛选当前目录的文件夹或文档…',
    'aria-label': '筛选当前目录的文件夹或文档',
  });
  const countBadge = el('span', '', 'kb-count');
  searchBar.append(searchInput, countBadge);
  browserPanel.append(
    renderBreadcrumbs(data.breadcrumbs, nextId => navigate(nextId)),
    searchBar,
    listWrap,
  );

  let selectedDoc = data.documents.find(d => d.id === selectedDocId) ?? data.documents[0] ?? null;
  selectedDocId = selectedDoc?.id ?? null;

  function renderDetail() {
    detailPanel.replaceChildren();
    if (!selectedDoc) {
      const empty = el('div', null, 'kb-detail-empty');
      empty.append(
        el('h2', '文档详情'),
        el('p', data.documents.length
          ? '从左侧选择一篇文档，查看元数据、管理文件或预览解析片段。'
          : '当前目录下还没有文档。点击右上角「上传文档」添加到知识库，默认即可被机器人检索。', 'kb-muted'),
      );
      detailPanel.append(empty);
      return;
    }
    const doc = selectedDoc;
    const header = el('div', null, 'kb-detail-head');
    const title = el('h2', doc.name);
    title.tabIndex = -1;
    header.append(title);
    if (doc.name !== doc.filename) header.append(el('p', doc.filename, 'kb-detail-subtitle'));

    const meta = el('dl', null, 'kb-meta');
    const rows = [
      ['源文件名', doc.filename],
      ['所在目录', folderPathText],
      ['检索状态', doc.visibility === 'workspace' ? '默认可被机器人检索' : '仅管理员可见（私有）'],
      ['文档编号', doc.id],
    ];
    for (const [k, v] of rows) {
      meta.append(el('dt', k), el('dd', v, k === '文档编号' ? 'mono' : undefined));
    }

    const actions = el('div', null, 'kb-detail-actions');
    const download = el('a', '下载原文件', 'kb-download-link');
    download.href = sourceDownloadUrl(doc.id);
    download.setAttribute('download', doc.filename);
    if (doc.can_manage) {
      actions.append(
        button('重命名 / 移动', () => editDocModal.open(doc)),
        button('替换文件', () => replaceModal.open(doc)),
        download,
        button('删除文档', () => deleteDocModal.open({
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

    detailPanel.append(header, meta, actions, renderChunkPreview(ui, doc));
  }

  function renderList() {
    const needle = filterTerm.trim().toLocaleLowerCase();
    const folders = data.folders.filter(f => !needle || f.name.toLocaleLowerCase().includes(needle));
    const docs = data.documents.filter(d => !needle || [d.name, d.filename].some(v => v.toLocaleLowerCase().includes(needle)));
    countBadge.textContent = `${folders.length} 个目录 · ${docs.length} 份文档`;
    listWrap.replaceChildren();

    if (data.folders.length === 0 && data.documents.length === 0) {
      const empty = el('div', null, 'kb-empty');
      empty.append(
        el('h3', currentFolder ? `「${currentFolder.name}」中还没有内容` : '知识库还是空的'),
        el('p', '可以按业务主题建文件夹分类管理，支持上传 Markdown、TXT、Word（.docx）和 PDF 文档。'),
      );
      if (data.can_write) {
        const cta = el('div', null, 'actions');
        cta.append(
          button('新建文件夹', () => folderModal.openCreate(folderId)),
          button('批量导入', () => batchModal.open(folderId, folderPathText)),
          button('上传文档', () => uploadModal.open(folderId, currentFolder?.name || ''), 'primary'),
        );
        empty.append(cta);
      }
      listWrap.append(empty);
      return;
    }

    if (folders.length === 0 && docs.length === 0) {
      const empty = el('div', null, 'kb-empty');
      empty.append(
        el('h3', '没有匹配的文件夹或文档'),
        el('p', '换个关键词试试，或清空筛选查看当前目录全部内容。'),
        button('清空筛选', () => { searchInput.value = ''; filterTerm = ''; renderList(); }),
      );
      listWrap.append(empty);
      return;
    }

    if (folders.length > 0) {
      const list = el('ul', null, 'kb-items kb-folders');
      list.setAttribute('aria-label', '子文件夹');
      for (const folder of folders) {
        const li = el('li', null, 'kb-row kb-folder-row');
        const openBtn = el('button', null, 'kb-row-main');
        openBtn.type = 'button';
        openBtn.append(folderIcon(), el('span', folder.name, 'kb-row-title'));
        openBtn.onclick = () => navigate(folder.id);
        li.append(openBtn);
        if (data.can_write) {
          const rowActions = el('div', null, 'kb-row-actions');
          rowActions.append(
            button('重命名', () => folderModal.openRename(folder), 'quiet kb-row-btn'),
            button('删除', () => deleteFolderModal.open(folder), 'quiet kb-row-btn kb-row-danger'),
          );
          li.append(rowActions);
        }
        list.append(li);
      }
      listWrap.append(list);
    }

    if (docs.length > 0) {
      const list = el('ul', null, 'kb-items kb-docs');
      list.setAttribute('aria-label', '文档列表');
      for (const doc of docs) {
        const li = el('li', null, 'kb-row kb-doc-row');
        const ext = fileExtension(doc.filename).replace('.', '').toUpperCase() || 'FILE';
        const btn = el('button', null, 'kb-row-main');
        btn.type = 'button';
        btn.setAttribute('aria-pressed', String(doc.id === selectedDocId));
        const copy = el('span', null, 'kb-doc-copy');
        copy.append(el('span', doc.name, 'kb-row-title'));
        const subParts = [];
        if (doc.name !== doc.filename) subParts.push(doc.filename);
        if (doc.visibility !== 'workspace') subParts.push('仅管理员可见');
        if (subParts.length) copy.append(el('small', subParts.join(' · ')));
        btn.append(el('span', ext, 'kb-ext'), copy);
        btn.onclick = () => {
          selectedDoc = doc;
          selectedDocId = doc.id;
          renderList();
          renderDetail();
        };
        li.append(btn);
        list.append(li);
      }
      listWrap.append(list);
    }
  }

  searchInput.oninput = () => { filterTerm = searchInput.value; renderList(); };
  renderList();
  renderDetail();
}
