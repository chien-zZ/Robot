import { button, element as el } from './ui.js';
import { formatBytes, preflightDocuments } from './knowledge-api.js';
import { buildBatchPreview, executeBatchUpload, extractDroppedInputs, scanBatchFiles } from './knowledge-batch.js';

const TAGS = {
  create: ['新增', 'tag active'],
  duplicate: ['已有重复', 'tag'],
  intra_duplicate: ['批内重复', 'tag'],
  intra_path_conflict: ['批内同名', 'tag warn'],
  invalid: ['不可导入', 'tag danger'],
  pending: ['等待导入', 'tag'],
  running: ['正在导入…', 'tag active'],
  succeeded: ['已导入', 'tag active'],
  replaced: ['已替换', 'tag active'],
  deduplicated: ['已沿用', 'tag'],
  skipped: ['已跳过', 'tag'],
  cancelled: ['已取消', 'tag warn'],
  failed: ['导入失败', 'tag danger'],
};

const DIR_LABELS = {
  new: ['新建 · 空目录', '新建', 'tag active'],
  existing: ['已有 · 空目录', '已有目录', 'tag'],
  unknown: ['空目录（未核验）', '未核验目录', 'tag'],
  invalid: ['名称不规范', '名称不规范', 'tag danger'],
  created: ['已创建', '已创建', 'tag active'],
  reused: ['已复用', '已复用', 'tag'],
  failed: ['创建失败', '创建失败', 'tag danger'],
  cancelled: ['已取消', '已取消', 'tag warn'],
  skipped: ['已跳过', '已跳过', 'tag'],
};

function renderFileNode(item, ctx, onToggle) {
  const li = el('li');
  const head = el('div', null, 'kb-tree-head');
  head.append(el('span', item.filename, 'kb-row-title'), el('span', formatBytes(item.size), 'kb-muted'));
  if (!item.execState && item.kind === 'conflict') {
    head.append(el('span', item.canOverwrite ? '同名冲突' : '禁止覆盖', item.canOverwrite ? 'tag warn' : 'tag danger'));
    if (item.canOverwrite) {
      const box = Object.assign(el('input'), { type: 'checkbox', checked: item.overwrite, disabled: ctx.running || ctx.committed });
      box.onchange = () => {
        item.overwrite = box.checked;
        onToggle();
      };
      const toggle = el('label', null, 'kb-overwrite-toggle');
      toggle.append(box, el('span', '覆盖已有文档'));
      head.append(toggle);
    }
    head.append(el('small', item.conflictReason, 'kb-tree-note'));
  } else {
    const [label, cls] = TAGS[item.execState || item.kind] || ['已跳过', 'tag'];
    head.append(el('span', label, cls));
    const note = item.execError || item.execNote || (item.kind === 'duplicate' ? `已存在于：${item.existingLocation}` : item.reason);
    if (note) head.append(el('small', note, item.execState === 'failed' ? 'kb-tree-note kb-tree-note-error' : 'kb-tree-note'));
  }
  li.append(head);
  return li;
}

function renderDirNode(node, ctx, onToggle) {
  const li = el('li');
  const head = el('div', null, 'kb-tree-head');
  head.append(el('span', node.isRoot ? `目标目录：${node.name}` : node.name, 'kb-row-title'));
  if (!node.isRoot) {
    const [emptyText, normalText, cls] = DIR_LABELS[node.execState || node.dirState];
    head.append(el('span', node.execState ? normalText : (node.isEmpty ? emptyText : normalText), cls));
    const dirNote = node.execError || node.execNote;
    if (dirNote) head.append(el('small', dirNote, node.execState === 'failed' ? 'kb-tree-note kb-tree-note-error' : 'kb-tree-note'));
  }
  li.append(head);
  if (node.children.length || node.files.length) {
    const sub = el('ul', null, 'kb-items kb-tree-children');
    node.children.forEach(c => sub.append(renderDirNode(c, ctx, onToggle)));
    node.files.forEach(f => sub.append(renderFileNode(f, ctx, onToggle)));
    li.append(sub);
  }
  return li;
}

const canStartBatch = p => Boolean(p) && (
  p.items.some(i => i.file && (i.kind === 'create' || (i.kind === 'conflict' && i.overwrite)))
  || p.directories.some(d => d.dirState === 'new' || d.dirState === 'unknown')
);

const hasRetryableFailures = ctx => Boolean(ctx.preview)
  && ctx.lastSummary?.fatalError?.status !== 403
  && (ctx.preview.items.some(i => i.execState === 'failed') || ctx.preview.directories.some(d => d.execState === 'failed'));

function formatSummary(ctx) {
  const s = ctx.lastSummary;
  if (s) {
    const ok = s.succeeded + s.replaced + s.deduplicated;
    const dirs = s.reusedDirs ? `新建目录 ${s.createdDirs} · 复用目录 ${s.reusedDirs}` : `新建目录 ${s.createdDirs}`;
    const parts = [dirs, `成功 ${ok}`, `跳过 ${s.skipped}`, `失败 ${s.failed + s.failedDirs}`];
    const cancelled = (s.cancelled || 0) + (s.cancelledDirs || 0);
    if (cancelled) parts.push(`已取消 ${cancelled}`);
    return `批量结果：${parts.join(' · ')}`;
  }
  const p = ctx.preview;
  if (!p) return '';
  if (ctx.running) {
    const ok = p.items.filter(i => ['succeeded', 'replaced', 'deduplicated'].includes(i.execState)).length;
    const failed = p.items.filter(i => i.execState === 'failed').length + p.directories.filter(d => d.execState === 'failed').length;
    const pending = p.items.filter(i => i.execState === 'pending' || i.execState === 'running').length;
    return `进行中：成功 ${ok} · 失败 ${failed} · 待处理 ${pending}`;
  }
  const c = p.items.filter(i => i.kind === 'create').length;
  const r = p.items.filter(i => i.kind === 'conflict' && i.overwrite).length;
  const dirs = p.directories.filter(d => d.dirState === 'new' || d.dirState === 'unknown').length;
  return `预览：新增 ${c} · 覆盖 ${r} · 跳过 ${p.items.length - c - r} · 待处理目录 ${dirs}`;
}

export function classifyBatchOutcome(summary, stopped = false) {
  if (!summary) return { tone: 'info', statusText: '' };
  const failedTotal = (summary.failed || 0) + (summary.failedDirs || 0);
  const cancelledTotal = (summary.cancelled || 0) + (summary.cancelledDirs || 0);
  const writtenTotal = (summary.succeeded || 0) + (summary.replaced || 0) + (summary.deduplicated || 0) + (summary.createdDirs || 0);
  const skippedTotal = summary.skipped || 0;
  if (summary.fatalError?.status === 403) return { tone: 'error', statusText: '' };
  if (failedTotal > 0 && writtenTotal === 0) {
    return {
      tone: 'error',
      statusText: stopped ? '已停止剩余导入；已处理项目均失败，请查看下方原因。' : '本批导入未能完成，请查看下方原因。',
    };
  }
  if (stopped || cancelledTotal > 0) {
    return {
      tone: 'warning',
      statusText: failedTotal ? '已停止剩余导入；部分项目失败，可重试失败项。' : '已停止剩余导入；已完成的写入已保留。',
    };
  }
  if (failedTotal > 0) return { tone: 'warning', statusText: '部分目录或文件未能完成，请查看下方原因。' };
  if (skippedTotal > 0) {
    return {
      tone: 'info',
      statusText: writtenTotal > 0 ? '本批导入已处理完成，部分文件已跳过。' : '本批导入已处理完成，所有文件均已跳过。',
    };
  }
  if (writtenTotal > 0) return { tone: 'success', statusText: '本批导入已处理完成。' };
  return { tone: 'info', statusText: '本批导入已处理完成。' };
}

function setTone(node, tone) {
  if (tone) node.dataset.tone = tone;
  else delete node.dataset.tone;
}

function syncControls(ctx) {
  ctx.summaryBox.textContent = formatSummary(ctx);
  setTone(ctx.summaryBox, ctx.lastSummary ? ctx.lastTone : '');
  setTone(ctx.statusBox, ctx.lastSummary ? ctx.lastTone : '');
  ctx.pickFilesBtn.disabled = ctx.pickFolderBtn.disabled = ctx.closeBtn.disabled = ctx.running;
  ctx.dropzone.classList.toggle('disabled', ctx.running);
  ctx.closeBtn.textContent = !ctx.running && ctx.hasChanges ? '完成' : '关闭';
  ctx.confirmBtn.hidden = !ctx.preview || ctx.committed || ctx.running;
  ctx.confirmBtn.disabled = ctx.running || !canStartBatch(ctx.preview);
  ctx.stopBtn.hidden = !ctx.running;
  ctx.stopBtn.disabled = !ctx.running || ctx.stopping;
  ctx.stopBtn.textContent = ctx.stopping ? '正在停止…' : '停止剩余';
  ctx.retryBtn.hidden = ctx.running || !ctx.committed || !hasRetryableFailures(ctx);
  ctx.retryBtn.disabled = ctx.running;
}

const renderTree = ctx => ctx.treeWrap.replaceChildren(
  ...(ctx.preview ? [renderDirNode(ctx.preview.root, ctx, () => syncControls(ctx))] : []),
);

function stopBatch(ctx) {
  if (!ctx.running || !ctx.abortController || ctx.stopping) return;
  ctx.stopping = true;
  ctx.abortController.abort();
  ctx.statusBox.textContent = '正在停止剩余项，等待进行中的请求完成…';
  syncControls(ctx);
}

async function runBatch(ui, ctx, retryFailed = false) {
  if (ctx.running) return;
  if (!retryFailed && (ctx.committed || !canStartBatch(ctx.preview))) return;
  if (retryFailed && !hasRetryableFailures(ctx)) return;
  const fromAction = document.activeElement === ctx.confirmBtn || document.activeElement === ctx.retryBtn;
  const abortController = new AbortController();
  Object.assign(ctx, { running: true, committed: true, stopping: false, abortController, lastSummary: null, lastTone: '' });
  ctx.errorBox.replaceChildren();
  ctx.statusBox.textContent = retryFailed ? '正在重新核验并重试失败项…' : '正在核验最新状态并导入…';
  syncControls(ctx);
  if (fromAction && ctx.dialog.open) ctx.stopBtn.focus();
  const summary = await executeBatchUpload(ctx.preview, {
    folderId: ctx.folderId,
    signal: abortController.signal,
    retryFailed,
    onProgress: () => { renderTree(ctx); syncControls(ctx); },
  });
  const wasStopBtn = document.activeElement === ctx.stopBtn;
  const stopped = abortController.signal.aborted;
  const outcome = classifyBatchOutcome(summary, stopped);
  Object.assign(ctx, { running: false, stopping: false, abortController: null, lastSummary: summary, lastTone: outcome.tone });
  if (summary.hasChanges) ctx.hasChanges = true;
  if (summary.fatalError?.status === 401) {
    ctx.suppressRefresh = true;
    ctx.dialog.close();
    if (ui.fresh()) ui.fail(summary.fatalError);
    return;
  }
  if (summary.fatalError?.status === 403) {
    ctx.statusBox.textContent = '';
    ctx.errorBox.replaceChildren(el('p', '当前会话无权执行知识库批量导入。', 'kb-dialog-error'));
  } else {
    ctx.statusBox.textContent = outcome.statusText;
  }
  ctx.summaryNotice = { text: formatSummary(ctx), tone: outcome.tone };
  renderTree(ctx);
  syncControls(ctx);
  if (wasStopBtn && ctx.dialog.open) (!ctx.retryBtn.hidden ? ctx.retryBtn : ctx.closeBtn).focus();
}

async function loadPreview(ui, ctx, inputs, retryScan = null) {
  if (ctx.running) return;
  const token = ++ctx.token;
  Object.assign(ctx, { preview: null, committed: false, lastSummary: null, lastTone: '', stopping: false, abortController: null });
  if (!retryScan) {
    ctx.scan = null;
    ctx.treeWrap.replaceChildren();
  }
  syncControls(ctx);
  ctx.errorBox.replaceChildren();
  ctx.statusBox.textContent = retryScan ? '正在重试预检…' : '正在扫描本地文件并预检重复与冲突…';
  try {
    const scan = retryScan || await scanBatchFiles(inputs);
    if (token !== ctx.token || !ctx.dialog.open) return;
    ctx.scan = scan;
    if (!scan.items.length && !scan.directories.length) {
      ctx.statusBox.textContent = scan.ignoredCount
        ? `已自动忽略 ${scan.ignoredCount} 个系统隐藏文件，未发现可导入的目录或文档。`
        : '未检测到可导入的文档或目录。';
      return;
    }
    const ready = scan.items.filter(i => i.status === 'ready');
    const preflight = ready.length
      ? await preflightDocuments({
        folder_id: ctx.folderId,
        visibility: 'workspace',
        items: ready.map(i => ({ key: i.key, folder_path: i.folderPath, filename: i.filename, digest: i.digest })),
      })
      : null;
    if (token !== ctx.token || !ctx.dialog.open) return;
    ctx.preview = buildBatchPreview(scan, preflight, ctx.label);
    ctx.statusBox.textContent = '';
    renderTree(ctx);
    syncControls(ctx);
  } catch (failure) {
    if (token !== ctx.token || !ctx.dialog.open) return;
    ctx.preview = null;
    ctx.treeWrap.replaceChildren();
    ctx.statusBox.textContent = '';
    syncControls(ctx);
    if (failure.status === 401) {
      ctx.suppressRefresh = true;
      ctx.dialog.close();
      if (ui.fresh()) ui.fail(failure);
      return;
    }
    const msg = failure.status === 403 ? '当前会话无权执行知识库批量预检。' : (failure.message || '预检失败');
    ctx.errorBox.replaceChildren(el('p', msg, 'kb-dialog-error'));
    if (ctx.scan && failure.status !== 403) {
      ctx.errorBox.append(button('重试预检', () => loadPreview(ui, ctx, null, ctx.scan)));
    }
  }
}

function resetBatchDialog(ctx, heading, filesInput, folderInput, folderId, folderLabel) {
  Object.assign(ctx, {
    folderId: folderId || null, label: folderLabel || '根目录', scan: null, preview: null,
    running: false, stopping: false, abortController: null, committed: false, lastSummary: null, lastTone: '',
    hasChanges: false, suppressRefresh: false, summaryNotice: null,
  });
  ctx.token++;
  heading.textContent = `批量导入到「${ctx.label}」`;
  filesInput.value = folderInput.value = '';
  ctx.treeWrap.replaceChildren();
  ctx.statusBox.textContent = ctx.summaryBox.textContent = '';
  ctx.errorBox.replaceChildren();
  syncControls(ctx);
  ctx.dialog.showModal();
  ctx.pickFilesBtn.focus();
}

/** 创建知识库批量导入预览与执行弹窗（确认前只读不写入）。 */
export function batchUploadDialog(ui, onDone) {
  const dialog = el('dialog', null, 'confirmation kb-dialog kb-batch-dialog');
  const body = el('div', null, 'kb-dialog-form');
  const heading = Object.assign(el('h2', '批量导入到「根目录」'), { id: 'kb-batch-title' });
  dialog.setAttribute('aria-labelledby', heading.id);
  const dropzone = el('div', null, 'kb-dropzone');
  const filesInput = Object.assign(el('input', null, 'sr-only'), { type: 'file', multiple: true, accept: '.md,.txt,.docx,.pdf,.zip' });
  const folderInput = Object.assign(el('input', null, 'sr-only'), { type: 'file', multiple: true, webkitdirectory: true });
  const pickFilesBtn = button('选择文件 / ZIP', () => { if (!ctx.running) filesInput.click(); });
  const pickFolderBtn = button('选择文件夹', () => { if (!ctx.running) folderInput.click(); });
  const picks = el('div', null, 'actions');
  picks.style.justifyContent = 'center';
  picks.append(pickFilesBtn, pickFolderBtn);
  const statusBox = Object.assign(el('p', null, 'kb-dialog-hint'), { role: 'status' });
  statusBox.setAttribute('aria-live', 'polite');
  const summaryBox = el('p', null, 'kb-batch-summary');
  const errorBox = Object.assign(el('div', null, 'actions'), { role: 'alert' });
  const treeWrap = el('ul', null, 'kb-items');
  treeWrap.setAttribute('aria-label', '导入目标结构预览');
  const closeBtn = button('关闭', () => { if (!ctx.running) { ctx.token++; dialog.close(); } });
  const stopBtn = button('停止剩余', () => stopBatch(ctx));
  const retryBtn = button('重试失败项', () => runBatch(ui, ctx, true), 'primary');
  const confirmBtn = button('确认导入', () => runBatch(ui, ctx, false), 'primary');
  const actions = el('div', null, 'actions');
  actions.append(closeBtn, stopBtn, retryBtn, confirmBtn);
  const ctx = {
    dialog, dropzone, statusBox, summaryBox, errorBox, treeWrap,
    pickFilesBtn, pickFolderBtn, closeBtn, stopBtn, retryBtn, confirmBtn, token: 0,
  };
  dropzone.append(
    filesInput, folderInput,
    el('strong', '拖拽文件、文件夹或 ZIP 到这里'),
    el('small', '拖入目录或 ZIP 可完整保留空子目录；目录按钮受浏览器限制可能跳过空目录'),
    picks,
  );
  body.append(
    heading,
    el('p', '支持多文件、文件夹或 ZIP（≤ 100 MB，单批 ≤ 200 份，支持 .md/.txt/.docx/.pdf）。确认导入前仅做只读预检。', 'kb-dialog-hint'),
    dropzone, statusBox, summaryBox, errorBox, treeWrap, actions,
  );
  dialog.append(body);
  for (const input of [filesInput, folderInput]) {
    input.onchange = () => {
      const list = [...(input.files || [])];
      input.value = '';
      if (!ctx.running && list.length) loadPreview(ui, ctx, list);
    };
  }
  dropzone.ondragover = event => {
    event.preventDefault();
    if (!ctx.running) dropzone.classList.add('dragging');
  };
  dropzone.ondragleave = () => dropzone.classList.remove('dragging');
  dropzone.ondrop = async event => {
    event.preventDefault();
    dropzone.classList.remove('dragging');
    if (ctx.running) return;
    const dropped = await extractDroppedInputs(event.dataTransfer);
    if (dropped.length) await loadPreview(ui, ctx, dropped);
  };
  dialog.oncancel = event => { if (ctx.running) event.preventDefault(); else ctx.token++; };
  dialog.onclose = () => {
    if (ctx.hasChanges && !ctx.suppressRefresh && ui.fresh()) {
      onDone?.(ctx.summaryNotice || { text: '批量导入已完成', tone: 'success' });
    }
  };
  return { dialog, open: (folderId, folderLabel) => resetBatchDialog(ctx, heading, filesInput, folderInput, folderId, folderLabel) };
}
