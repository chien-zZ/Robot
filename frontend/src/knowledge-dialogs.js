import { button, element as el } from './ui.js';
import {
  ACCEPTED_TYPES,
  createFolder,
  deleteFolder,
  editDocument,
  folderDeletePreview,
  formatBytes,
  listAllFolders,
  renameFolder,
  replaceDocument,
  uploadDocument,
  validateUploadFile,
} from './knowledge-api.js';

function folderTreeOptions(folders) {
  const children = new Map();
  for (const folder of folders) {
    const key = folder.parent_id ?? '';
    if (!children.has(key)) children.set(key, []);
    children.get(key).push(folder);
  }
  const options = [{ id: '', label: '根目录' }];
  const visit = (parentKey, prefix) => {
    for (const folder of children.get(parentKey) ?? []) {
      const path = prefix ? `${prefix} / ${folder.name}` : folder.name;
      options.push({ id: folder.id, label: path });
      visit(folder.id, path);
    }
  };
  visit('', '');
  return options;
}

export function folderNameDialog(ui, onDone) {
  const dialog = el('dialog', null, 'confirmation kb-dialog');
  const form = el('form', null, 'kb-dialog-form');
  const heading = el('h2');
  const field = el('label', '文件夹名称', 'kb-field');
  const input = el('input');
  Object.assign(input, { type: 'text', required: true, maxLength: 200, placeholder: '例如：规章制度、常见问题' });
  field.append(input);
  const error = el('p', null, 'kb-dialog-error');
  error.setAttribute('role', 'alert');
  const cancel = button('取消', () => dialog.close());
  const submit = el('button', '创建文件夹', 'primary');
  submit.type = 'submit';
  const actions = el('div', null, 'actions');
  actions.append(cancel, submit);
  form.append(heading, field, error, actions);
  dialog.append(form);
  let state;
  dialog.oncancel = event => { if (submit.disabled) event.preventDefault(); };
  form.onsubmit = async event => {
    event.preventDefault();
    const name = input.value.trim();
    if (!name) { error.textContent = '请输入文件夹名称。'; return; }
    cancel.disabled = submit.disabled = true;
    submit.textContent = state.mode === 'create' ? '正在创建…' : '正在保存…';
    error.textContent = '';
    try {
      const saved = state.mode === 'create'
        ? await createFolder(name, state.parentId)
        : await renameFolder(state.folder.id, name);
      dialog.close();
      if (ui.fresh()) await onDone(state.mode === 'create' ? `已新建文件夹「${saved.name}」` : `已重命名为「${saved.name}」`);
    } catch (failure) {
      if (failure.status === 401) { dialog.close(); if (ui.fresh()) ui.fail(failure); }
      else error.textContent = failure.message;
    } finally {
      cancel.disabled = submit.disabled = false;
      submit.textContent = state.mode === 'create' ? '创建文件夹' : '保存名称';
    }
  };
  return {
    dialog,
    openCreate(parentId) {
      state = { mode: 'create', parentId };
      heading.textContent = '新建文件夹';
      input.value = '';
      submit.textContent = '创建文件夹';
      error.textContent = '';
      dialog.showModal();
      input.focus();
    },
    openRename(folder) {
      state = { mode: 'rename', folder };
      heading.textContent = '重命名文件夹';
      input.value = folder.name;
      submit.textContent = '保存名称';
      error.textContent = '';
      dialog.showModal();
      input.focus();
      input.select();
    },
  };
}

export function deleteFolderDialog(ui, onDone) {
  const dialog = el('dialog', null, 'confirmation kb-dialog kb-delete-folder-dialog');
  const heading = el('h2');
  const summary = el('p', null, 'kb-delete-summary');
  const listWrap = el('div', null, 'kb-delete-preview');
  const error = el('p', null, 'kb-dialog-error');
  error.setAttribute('role', 'alert');
  const cancel = button('取消', () => dialog.close());
  const confirm = button('确认删除文件夹', async () => {
    if (!currentFolder) return;
    cancel.disabled = confirm.disabled = true;
    confirm.textContent = '正在删除…';
    error.textContent = '';
    try {
      await deleteFolder(currentFolder.id);
      dialog.close();
      if (ui.fresh()) await onDone(currentFolder);
    } catch (failure) {
      if (failure.status === 401) { dialog.close(); if (ui.fresh()) ui.fail(failure); }
      else error.textContent = failure.message;
    } finally {
      cancel.disabled = false;
      confirm.disabled = blocked;
      confirm.textContent = '确认删除文件夹';
    }
  }, 'danger');
  const actions = el('div', null, 'actions');
  actions.append(cancel, confirm);
  dialog.append(heading, summary, listWrap, error, actions);
  let currentFolder = null;
  let blocked = false;
  let token = 0;
  dialog.oncancel = event => { if (confirm.textContent === '正在删除…') event.preventDefault(); };

  function renderPreview(preview) {
    blocked = preview.blocked_count > 0;
    confirm.disabled = blocked;
    listWrap.replaceChildren();
    if (preview.document_count === 0 && preview.subfolder_count === 0) {
      summary.textContent = '该文件夹为空，删除后不会影响其他知识库文档。';
      return;
    }
    const parts = [];
    if (preview.subfolder_count > 0) parts.push(`${preview.subfolder_count} 个子文件夹`);
    if (preview.document_count > 0) parts.push(`${preview.document_count} 份文档`);
    summary.textContent = `删除「${preview.folder.name}」会同步删除其中的 ${parts.join('和 ')}，且无法恢复。`;
    if (blocked) {
      error.textContent = `包含 ${preview.blocked_count} 份其他归属者的文档，当前无法删除此文件夹。`;
    }
    if (preview.documents.length > 0) {
      const caption = el('p', '以下文件将被同步删除：', 'kb-preview-caption');
      const ul = el('ul', null, 'kb-delete-list');
      for (const doc of preview.documents) {
        const li = el('li');
        const pathPrefix = doc.folder_path.length ? `${doc.folder_path.join(' / ')} / ` : '';
        li.append(el('strong', pathPrefix + doc.name));
        if (doc.name !== doc.filename) li.append(el('small', doc.filename));
        ul.append(li);
      }
      listWrap.append(caption, ul);
    } else if (preview.subfolders.length > 0) {
      const caption = el('p', '以下空子文件夹将被同步删除：', 'kb-preview-caption');
      const ul = el('ul', null, 'kb-delete-list');
      for (const sub of preview.subfolders) ul.append(el('li', sub.path.join(' / ')));
      listWrap.append(caption, ul);
    }
  }

  async function loadPreview(folder) {
    const reqToken = ++token;
    summary.textContent = '正在检查文件夹内将被同步删除的内容…';
    listWrap.replaceChildren();
    error.textContent = '';
    blocked = true;
    confirm.disabled = true;
    try {
      const preview = await folderDeletePreview(folder.id);
      if (reqToken !== token || !dialog.open) return;
      renderPreview(preview);
    } catch (failure) {
      if (reqToken !== token || !dialog.open) return;
      if (failure.status === 401) { dialog.close(); if (ui.fresh()) ui.fail(failure); return; }
      summary.textContent = '无法获取待删除文件清单。';
      error.textContent = failure.message;
      listWrap.replaceChildren(button('重新检查', () => loadPreview(folder)));
    }
  }

  return {
    dialog,
    open(folder) {
      currentFolder = folder;
      heading.textContent = `删除文件夹「${folder.name}」？`;
      dialog.showModal();
      cancel.focus();
      loadPreview(folder);
    },
  };
}

export function uploadDialog(ui, onDone) {
  const dialog = el('dialog', null, 'confirmation kb-dialog');
  const form = el('form', null, 'kb-dialog-form');
  const heading = el('h2', '上传文档');
  const hint = el('p', '支持 .md（≤ 4 MB）以及 .txt、.docx、.pdf（≤ 2 MB）。上传后默认可直接被机器人检索。', 'kb-dialog-hint');
  const dropzone = el('label', null, 'kb-dropzone');
  const fileInput = el('input');
  Object.assign(fileInput, { type: 'file', accept: ACCEPTED_TYPES, className: 'sr-only' });
  const fileTitle = el('strong', '点击选择文件，或拖拽文件到这里');
  const fileMeta = el('small', '支持 Markdown、纯文本、Word（.docx）和 PDF');
  dropzone.append(fileInput, fileTitle, fileMeta);
  const error = el('p', null, 'kb-dialog-error');
  error.setAttribute('role', 'alert');
  const cancel = button('取消', () => dialog.close());
  const submit = el('button', '开始上传', 'primary');
  submit.type = 'submit';
  const actions = el('div', null, 'actions');
  actions.append(cancel, submit);
  form.append(heading, hint, dropzone, error, actions);
  dialog.append(form);
  let selectedFile = null;
  let targetFolderId = null;

  function choose(file) {
    selectedFile = file || null;
    error.textContent = '';
    if (!selectedFile) {
      fileTitle.textContent = '点击选择文件，或拖拽文件到这里';
      fileMeta.textContent = '支持 Markdown、纯文本、Word（.docx）和 PDF';
      return;
    }
    fileTitle.textContent = selectedFile.name;
    fileMeta.textContent = formatBytes(selectedFile.size);
    const problem = validateUploadFile(selectedFile);
    if (problem) error.textContent = problem;
  }

  fileInput.onchange = () => choose(fileInput.files?.[0]);
  dropzone.ondragover = event => { event.preventDefault(); dropzone.classList.add('dragging'); };
  dropzone.ondragleave = () => dropzone.classList.remove('dragging');
  dropzone.ondrop = event => {
    event.preventDefault();
    dropzone.classList.remove('dragging');
    choose(event.dataTransfer?.files?.[0]);
  };
  dialog.oncancel = event => { if (submit.disabled) event.preventDefault(); };
  form.onsubmit = async event => {
    event.preventDefault();
    const problem = validateUploadFile(selectedFile);
    if (problem) { error.textContent = problem; return; }
    cancel.disabled = submit.disabled = true;
    submit.textContent = '正在解析并入库…';
    error.textContent = '';
    try {
      const result = await uploadDocument(selectedFile, targetFolderId);
      dialog.close();
      if (ui.fresh()) {
        const notice = result.duplicate
          ? `内容已存在，已沿用原文档（共 ${result.chunk_count} 个片段）`
          : `已上传「${selectedFile.name}」，切分为 ${result.chunk_count} 个片段`;
        await onDone(result.id, notice);
      }
    } catch (failure) {
      if (failure.status === 401) { dialog.close(); if (ui.fresh()) ui.fail(failure); }
      else error.textContent = failure.message;
    } finally {
      cancel.disabled = submit.disabled = false;
      submit.textContent = '开始上传';
    }
  };
  return {
    dialog,
    open(folderId, folderLabel) {
      targetFolderId = folderId || null;
      heading.textContent = folderLabel ? `上传文档到「${folderLabel}」` : '上传文档到根目录';
      fileInput.value = '';
      choose(null);
      dialog.showModal();
      cancel.focus();
    },
  };
}

export function editDocumentDialog(ui, onDone) {
  const dialog = el('dialog', null, 'confirmation kb-dialog');
  const form = el('form', null, 'kb-dialog-form');
  const heading = el('h2', '编辑文档信息');
  const nameField = el('label', '展示名称', 'kb-field');
  const nameInput = el('input');
  Object.assign(nameInput, { type: 'text', required: true, maxLength: 200 });
  nameField.append(nameInput);
  const folderField = el('label', '所属文件夹', 'kb-field');
  const folderSelect = el('select');
  folderField.append(folderSelect);
  const error = el('p', null, 'kb-dialog-error');
  error.setAttribute('role', 'alert');
  const cancel = button('取消', () => dialog.close());
  const submit = el('button', '保存修改', 'primary');
  submit.type = 'submit';
  const actions = el('div', null, 'actions');
  actions.append(cancel, submit);
  form.append(heading, nameField, folderField, error, actions);
  dialog.append(form);
  let targetDoc = null;
  dialog.oncancel = event => { if (submit.disabled) event.preventDefault(); };
  form.onsubmit = async event => {
    event.preventDefault();
    const name = nameInput.value.trim();
    if (!name) { error.textContent = '请输入文档展示名称。'; return; }
    const folderId = folderSelect.value || null;
    const patch = {};
    if (name !== targetDoc.name) patch.name = name;
    if (folderId !== (targetDoc.folder_id || null)) patch.folder_id = folderId;
    if (!Object.keys(patch).length) { dialog.close(); return; }
    cancel.disabled = submit.disabled = true;
    submit.textContent = '正在保存…';
    error.textContent = '';
    try {
      const updated = await editDocument(targetDoc.id, patch);
      dialog.close();
      if (ui.fresh()) await onDone(updated, '已更新文档信息');
    } catch (failure) {
      if (failure.status === 401) { dialog.close(); if (ui.fresh()) ui.fail(failure); }
      else error.textContent = failure.message;
    } finally {
      cancel.disabled = submit.disabled = false;
      submit.textContent = '保存修改';
    }
  };
  return {
    dialog,
    async open(doc) {
      targetDoc = doc;
      nameInput.value = doc.name;
      error.textContent = '';
      folderSelect.replaceChildren(el('option', '正在加载目录…'));
      folderSelect.disabled = true;
      dialog.showModal();
      nameInput.focus();
      try {
        const folders = await listAllFolders();
        if (!dialog.open || targetDoc?.id !== doc.id) return;
        folderSelect.replaceChildren();
        for (const item of folderTreeOptions(folders)) {
          const option = el('option', item.label);
          option.value = item.id;
          folderSelect.append(option);
        }
        folderSelect.value = doc.folder_id || '';
        folderSelect.disabled = false;
      } catch (failure) {
        if (!dialog.open) return;
        if (failure.status === 401) { dialog.close(); if (ui.fresh()) ui.fail(failure); return; }
        error.textContent = '目录列表加载失败，仍可修改名称：' + failure.message;
      }
    },
  };
}

export function replaceFileDialog(ui, onDone) {
  const dialog = el('dialog', null, 'confirmation kb-dialog');
  const form = el('form', null, 'kb-dialog-form');
  const heading = el('h2', '替换文档文件');
  const hint = el('p', '保留当前展示名与所属目录，使用新文件内容重新切分并更新索引。', 'kb-dialog-hint');
  const dropzone = el('label', null, 'kb-dropzone');
  const fileInput = el('input');
  Object.assign(fileInput, { type: 'file', accept: ACCEPTED_TYPES, className: 'sr-only' });
  const fileTitle = el('strong', '选择新文件');
  const fileMeta = el('small', '支持 .md（≤ 4 MB）、.txt / .docx / .pdf（≤ 2 MB）');
  dropzone.append(fileInput, fileTitle, fileMeta);
  const error = el('p', null, 'kb-dialog-error');
  error.setAttribute('role', 'alert');
  const cancel = button('取消', () => dialog.close());
  const submit = el('button', '替换文件', 'primary');
  submit.type = 'submit';
  const actions = el('div', null, 'actions');
  actions.append(cancel, submit);
  form.append(heading, hint, dropzone, error, actions);
  dialog.append(form);
  let targetDoc = null;
  let selectedFile = null;
  fileInput.onchange = () => {
    selectedFile = fileInput.files?.[0] || null;
    error.textContent = '';
    if (!selectedFile) { fileTitle.textContent = '选择新文件'; fileMeta.textContent = ''; return; }
    fileTitle.textContent = selectedFile.name;
    fileMeta.textContent = formatBytes(selectedFile.size);
    const problem = validateUploadFile(selectedFile);
    if (problem) error.textContent = problem;
  };
  dialog.oncancel = event => { if (submit.disabled) event.preventDefault(); };
  form.onsubmit = async event => {
    event.preventDefault();
    const problem = validateUploadFile(selectedFile);
    if (problem) { error.textContent = problem; return; }
    cancel.disabled = submit.disabled = true;
    submit.textContent = '正在替换并重建索引…';
    error.textContent = '';
    try {
      const result = await replaceDocument(targetDoc.id, selectedFile);
      dialog.close();
      if (ui.fresh()) await onDone(result.id, `已替换文档内容，当前共 ${result.chunk_count} 个片段`);
    } catch (failure) {
      if (failure.status === 401) { dialog.close(); if (ui.fresh()) ui.fail(failure); }
      else error.textContent = failure.message;
    } finally {
      cancel.disabled = submit.disabled = false;
      submit.textContent = '替换文件';
    }
  };
  return {
    dialog,
    open(doc) {
      targetDoc = doc;
      selectedFile = null;
      heading.textContent = `替换「${doc.name}」的源文件`;
      fileInput.value = '';
      fileTitle.textContent = '选择新文件';
      fileMeta.textContent = `当前文件：${doc.filename}`;
      error.textContent = '';
      dialog.showModal();
      cancel.focus();
    },
  };
}
