import { button, element as el, refreshButton } from './ui.js';
import { enhanceSelect } from './select.js';
import {
  deleteLibraryItems,
  listAllFolders,
  moveLibraryItems,
  previewDeleteLibraryItems,
} from './knowledge-api.js';
import { folderTreeOptions } from './knowledge-dialogs.js';
import {
  clearLibraryClipboardIfOverlapping,
  computeBlockedTargetIds,
  formatItemSummary,
  getLibraryClipboard,
} from './knowledge-selection.js';

function setSelectOptions(select, options, value = '') {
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

function renderSelectedChips(container, items) {
  container.replaceChildren();
  const maxVisible = 6;
  for (const item of items.slice(0, maxVisible)) {
    const label = `${item.kind === 'folder' ? '文件夹' : '文档'}：${item.name || item.id}`;
    container.append(el('li', label));
  }
  if (items.length > maxVisible) {
    container.append(el('li', `另有 ${items.length - maxVisible} 个已选项目…`, 'kb-muted'));
  }
}

function formatImpactPath(folderPath, name) {
  return folderPath?.length ? `${folderPath.join(' / ')} / ${name}` : name;
}

function renderImpactList(listWrap, preview) {
  listWrap.replaceChildren();
  const hasFolders = Array.isArray(preview.folders) && preview.folders.length > 0;
  const hasDocs = Array.isArray(preview.documents) && preview.documents.length > 0;
  if (!hasFolders && !hasDocs) return;

  if (hasFolders) {
    const caption = el('p', `涉及文件夹（${preview.folder_count}）：`, 'kb-preview-caption');
    const ul = el('ul', null, 'kb-delete-list');
    for (const folder of preview.folders) {
      ul.append(el('li', formatImpactPath(folder.folder_path, folder.name)));
    }
    listWrap.append(caption, ul);
  }
  if (hasDocs) {
    const caption = el('p', `涉及文档（${preview.document_count}）：`, 'kb-preview-caption');
    const ul = el('ul', null, 'kb-delete-list');
    for (const doc of preview.documents) {
      const li = el('li');
      li.append(el('strong', formatImpactPath(doc.folder_path, doc.name)));
      if (doc.filename && doc.name !== doc.filename) li.append(el('small', doc.filename));
      ul.append(li);
    }
    listWrap.append(caption, ul);
  }
}

export function moveItemsDialog(ui, { onDone, onRefresh }) {
  const dialog = el('dialog', null, 'confirmation kb-dialog kb-move-dialog');
  const form = el('form', null, 'kb-dialog-form');
  const heading = el('h2', '移动所选项目');
  const summary = el('p', null, 'kb-dialog-hint');
  const previewList = el('ul', null, 'kb-move-items');

  const pickerGroup = el('div', null, 'kb-field');
  const pickerLabel = el('label', '目标文件夹', 'kb-field');
  const targetSelect = el('select');
  targetSelect.setAttribute('aria-label', '目标文件夹');
  pickerLabel.append(enhanceSelect(targetSelect));
  const pickerFeedback = el('div', null, 'kb-picker-feedback');
  pickerFeedback.hidden = true;
  const pickerError = el('p', null, 'kb-dialog-error');
  pickerError.setAttribute('role', 'alert');
  const retryLoad = button('重试加载目录', () => loadTargets(), 'secondary kb-inline-retry');
  pickerFeedback.append(pickerError, retryLoad);
  pickerGroup.append(pickerLabel, pickerFeedback);

  const errorBox = el('div', null, 'kb-picker-feedback');
  errorBox.hidden = true;
  const error = el('p', null, 'kb-dialog-error');
  error.setAttribute('role', 'alert');
  const refreshBtn = refreshButton(() => { dialog.close(); onRefresh?.(); }, { className: 'quiet kb-inline-retry' });
  refreshBtn.hidden = true;
  errorBox.append(error, refreshBtn);

  const cancel = button('取消', () => dialog.close());
  const submit = el('button', '移动到此目录', 'primary');
  submit.type = 'submit';
  const actions = el('div', null, 'actions');
  actions.append(cancel, submit);
  form.append(heading, summary, previewList, pickerGroup, errorBox, actions);
  dialog.append(form);

  let currentItems = [];
  let currentFolderId = null;
  let folderLabels = new Map();
  let targetsReady = false;
  let loadSeq = 0;

  function showError(message, showRefresh = false) {
    error.textContent = message;
    refreshBtn.hidden = !showRefresh;
    errorBox.hidden = !message;
  }

  async function loadTargets() {
    const seq = ++loadSeq;
    targetsReady = false;
    submit.disabled = true;
    pickerFeedback.hidden = true;
    pickerError.textContent = '';
    setSelectOptions(targetSelect, [{ id: '', label: '正在加载目录…' }], '');
    targetSelect.disabled = true;
    try {
      const folders = await listAllFolders();
      if (!dialog.open || seq !== loadSeq) return;
      const blocked = computeBlockedTargetIds(folders, currentItems);
      const rawOptions = folderTreeOptions(folders);
      folderLabels = new Map(rawOptions.map(opt => [opt.id, opt.label]));
      const options = rawOptions.map(opt => (
        opt.id && blocked.has(opt.id)
          ? { id: opt.id, label: `${opt.label}（不可移入）`, disabled: true }
          : opt
      ));
      const initial = currentFolderId && !blocked.has(currentFolderId) ? currentFolderId : '';
      setSelectOptions(targetSelect, options, initial);
      targetSelect.disabled = false;
      targetsReady = true;
      submit.disabled = false;
    } catch (failure) {
      if (!dialog.open || seq !== loadSeq) return;
      if (failure.status === 401) { dialog.close(); if (ui.fresh()) ui.fail(failure); return; }
      setSelectOptions(targetSelect, [{ id: '', label: '目录加载失败' }], '');
      targetSelect.disabled = true;
      pickerError.textContent = `无法加载目录列表：${failure.message}`;
      pickerFeedback.hidden = false;
    }
  }

  dialog.oncancel = event => { if (submit.textContent === '正在移动…') event.preventDefault(); };
  form.onsubmit = async event => {
    event.preventDefault();
    if (!targetsReady || !currentItems.length) return;
    const targetId = targetSelect.value || null;
    const targetName = folderLabels.get(targetSelect.value || '') || '根目录';
    cancel.disabled = submit.disabled = retryLoad.disabled = true;
    submit.textContent = '正在移动…';
    showError('');
    const expectedClipId = getLibraryClipboard()?.id ?? null;
    try {
      const result = await moveLibraryItems(currentItems, targetId);
      clearLibraryClipboardIfOverlapping(currentItems, expectedClipId);
      dialog.close();
      if (ui.fresh()) await onDone({ result, targetId, targetName, items: currentItems });
    } catch (failure) {
      if (failure.status === 401) { dialog.close(); if (ui.fresh()) ui.fail(failure); }
      else showError(failure.message, failure.status === 409 || failure.status === 404);
    } finally {
      cancel.disabled = retryLoad.disabled = false;
      submit.disabled = !targetsReady;
      submit.textContent = '移动到此目录';
    }
  };

  return {
    dialog,
    async open(items, folderId) {
      currentItems = items.map(item => ({ ...item }));
      currentFolderId = folderId || null;
      const stats = formatItemSummary(currentItems);
      heading.textContent = `移动 ${stats.total} 个项目`;
      summary.textContent = `已选 ${stats.detail}。移动会保留原文档编号、内容与检索引用，不会覆盖同名项目。`;
      renderSelectedChips(previewList, currentItems);
      showError('');
      dialog.showModal();
      cancel.focus();
      await loadTargets();
    },
  };
}

export function batchDeleteDialog(ui, { onDone, onRefresh }) {
  const dialog = el('dialog', null, 'confirmation kb-dialog kb-batch-delete-dialog');
  const heading = el('h2', '删除所选项目？');
  const summary = el('p', null, 'kb-delete-summary');
  const listWrap = el('div', null, 'kb-delete-preview');
  const errorBox = el('div', null, 'kb-picker-feedback');
  errorBox.hidden = true;
  const error = el('p', null, 'kb-dialog-error');
  error.setAttribute('role', 'alert');
  const errorActions = el('div', null, 'kb-inline-actions');
  errorBox.append(error, errorActions);

  const cancel = button('取消', () => dialog.close());
  const confirm = button('确认删除', () => submitDelete(), 'danger');
  const actions = el('div', null, 'actions');
  actions.append(cancel, confirm);
  dialog.append(heading, summary, listWrap, errorBox, actions);

  let currentItems = [];
  let previewToken = null;
  let loadSeq = 0;
  let deleting = false;

  function setError(message, { canRetryPreview = false, canRefresh = false } = {}) {
    error.textContent = message;
    errorActions.replaceChildren();
    if (canRetryPreview) errorActions.append(button('重新获取删除预览', () => loadPreview(), 'secondary kb-inline-retry'));
    if (canRefresh) errorActions.append(refreshButton(() => { dialog.close(); onRefresh?.(); }, { className: 'quiet kb-inline-retry' }));
    errorBox.hidden = !message;
  }

  async function loadPreview() {
    const seq = ++loadSeq;
    previewToken = null;
    confirm.disabled = true;
    listWrap.replaceChildren();
    setError('');
    summary.textContent = '正在统计将被同步删除的文件夹与文档…';
    try {
      const preview = await previewDeleteLibraryItems(currentItems);
      if (!dialog.open || seq !== loadSeq) return;
      previewToken = preview.token;
      const singleFolder = currentItems.length === 1 && currentItems[0].kind === 'folder' ? currentItems[0] : null;
      if (singleFolder && preview.folder_count === 1 && preview.document_count === 0) {
        summary.textContent = `该文件夹为空，确认后将永久删除「${singleFolder.name}」，不会影响其他知识库文档。`;
      } else {
        const parts = [];
        if (preview.folder_count > 0) parts.push(`${preview.folder_count} 个文件夹`);
        if (preview.document_count > 0) parts.push(`${preview.document_count} 份文档`);
        summary.textContent = `确认后将永久删除 ${parts.join('和 ')}（含所有子目录内容、索引及关联追踪记录），且无法恢复。`;
      }
      renderImpactList(listWrap, preview);
      confirm.disabled = false;
    } catch (failure) {
      if (!dialog.open || seq !== loadSeq) return;
      if (failure.status === 401) { dialog.close(); if (ui.fresh()) ui.fail(failure); return; }
      summary.textContent = failure.status === 403 ? '当前无权删除所选项目。' : '无法获取待删除清单。';
      setError(failure.message, {
        canRetryPreview: failure.status !== 403,
        canRefresh: failure.status === 409,
      });
    }
  }

  async function submitDelete() {
    if (deleting || !previewToken || !currentItems.length) return;
    deleting = true;
    cancel.disabled = confirm.disabled = true;
    confirm.textContent = '正在删除…';
    setError('');
    const expectedClipId = getLibraryClipboard()?.id ?? null;
    try {
      const result = await deleteLibraryItems(currentItems, previewToken);
      clearLibraryClipboardIfOverlapping(currentItems, expectedClipId);
      dialog.close();
      if (ui.fresh()) await onDone(result, currentItems);
    } catch (failure) {
      if (failure.status === 401) { dialog.close(); if (ui.fresh()) ui.fail(failure); return; }
      const isConflict = failure.status === 409;
      if (isConflict) previewToken = null;
      setError(failure.message, {
        canRetryPreview: isConflict,
        canRefresh: isConflict,
      });
    } finally {
      deleting = false;
      cancel.disabled = false;
      confirm.disabled = !previewToken;
      confirm.textContent = '确认删除';
    }
  }

  dialog.oncancel = event => { if (deleting) event.preventDefault(); };

  return {
    dialog,
    async open(items) {
      currentItems = items.map(item => ({ ...item }));
      const stats = formatItemSummary(currentItems);
      if (currentItems.length === 1 && currentItems[0].name) {
        const noun = currentItems[0].kind === 'folder' ? '文件夹' : '文档';
        heading.textContent = `删除${noun}「${currentItems[0].name}」？`;
      } else {
        heading.textContent = `删除所选 ${stats.total} 个项目？`;
      }
      dialog.showModal();
      cancel.focus();
      await loadPreview();
    },
  };
}
