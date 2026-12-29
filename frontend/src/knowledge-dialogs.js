import { button, element as el } from './ui.js';
import { enhanceSelect } from './select.js';
import {
  ACCEPTED_TYPES,
  createFolder,
  editDocument,
  formatBytes,
  listAllFolders,
  renameFolder,
  replaceDocument,
  uploadDocument,
  validateUploadFile,
} from './knowledge-api.js';

export function folderTreeOptions(folders) {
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

function populateFolderSelect(select, options, value = '') {
  select.replaceChildren();
  for (const item of options) {
    const option = el('option', item.label);
    option.value = item.id;
    if (item.disabled) option.disabled = true;
    select.append(option);
  }
  select.value = value;
  select.dispatchEvent(new select.ownerDocument.defaultView.Event('change'));
}

export function editDocumentDialog(ui, onDone) {
  const dialog = el('dialog', null, 'confirmation kb-dialog');
  const form = el('form', null, 'kb-dialog-form');
  const heading = el('h2', '编辑文档信息');
  const nameField = el('label', '展示名称', 'kb-field');
  const nameInput = el('input');
  Object.assign(nameInput, { type: 'text', required: true, maxLength: 200 });
  nameField.append(nameInput);

  const folderGroup = el('div', null, 'kb-field');
  const folderLabel = el('label', '所属文件夹', 'kb-field');
  const folderSelect = el('select');
  folderSelect.setAttribute('aria-label', '所属文件夹');
  folderLabel.append(enhanceSelect(folderSelect));
  const folderStatusRow = el('div', null, 'kb-picker-feedback');
  folderStatusRow.hidden = true;
  const folderError = el('p', null, 'kb-dialog-error');
  folderError.setAttribute('role', 'alert');
  const retryFolders = button('重试加载目录', () => loadFolders(), 'secondary kb-inline-retry');
  folderStatusRow.append(folderError, retryFolders);
  folderGroup.append(folderLabel, folderStatusRow);

  const error = el('p', null, 'kb-dialog-error');
  error.setAttribute('role', 'alert');
  const cancel = button('取消', () => dialog.close());
  const submit = el('button', '保存修改', 'primary');
  submit.type = 'submit';
  const actions = el('div', null, 'actions');
  actions.append(cancel, submit);
  form.append(heading, nameField, folderGroup, error, actions);
  dialog.append(form);

  let targetDoc = null;
  let foldersState = 'idle';
  let loadSeq = 0;

  async function loadFolders() {
    if (!targetDoc) return;
    const doc = targetDoc;
    const seq = ++loadSeq;
    foldersState = 'loading';
    folderStatusRow.hidden = true;
    folderError.textContent = '';
    populateFolderSelect(folderSelect, [{ id: '', label: '正在加载目录…' }], '');
    folderSelect.disabled = true;
    try {
      const folders = await listAllFolders();
      if (!dialog.open || seq !== loadSeq || targetDoc?.id !== doc.id) return;
      populateFolderSelect(folderSelect, folderTreeOptions(folders), doc.folder_id || '');
      folderSelect.disabled = false;
      foldersState = 'ready';
    } catch (failure) {
      if (!dialog.open || seq !== loadSeq || targetDoc?.id !== doc.id) return;
      if (failure.status === 401) { dialog.close(); if (ui.fresh()) ui.fail(failure); return; }
      foldersState = 'error';
      populateFolderSelect(folderSelect, [{ id: '', label: '目录暂不可用（保持原位置）' }], '');
      folderSelect.disabled = true;
      folderError.textContent = `目录列表加载失败，仍可直接保存新名称：${failure.message}`;
      folderStatusRow.hidden = false;
    }
  }

  dialog.oncancel = event => { if (submit.disabled) event.preventDefault(); };
  form.onsubmit = async event => {
    event.preventDefault();
    if (!targetDoc) return;
    const name = nameInput.value.trim();
    if (!name) { error.textContent = '请输入文档展示名称。'; return; }
    const patch = {};
    if (name !== targetDoc.name) patch.name = name;
    if (foldersState === 'ready') {
      const folderId = folderSelect.value || null;
      if (folderId !== (targetDoc.folder_id || null)) patch.folder_id = folderId;
    }
    if (!Object.keys(patch).length) { dialog.close(); return; }
    cancel.disabled = submit.disabled = true;
    retryFolders.disabled = true;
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
      retryFolders.disabled = false;
      submit.textContent = '保存修改';
    }
  };

  return {
    dialog,
    async open(doc) {
      targetDoc = doc;
      nameInput.value = doc.name;
      error.textContent = '';
      dialog.showModal();
      nameInput.focus();
      await loadFolders();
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
