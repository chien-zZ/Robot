import {
  MAX_BATCH_FILES, MAX_ZIP_BYTES, createFolder, fileExtension, listAllFolders,
  preflightDocuments, replaceDocument, uploadDocument, validateUploadFile,
} from './knowledge-api.js';
import { isIgnoredSegments, parseSafeSegments, readZipArchive } from './knowledge-zip.js';

const cmp = (a, b) => a.localeCompare(b, 'zh-CN');
const isCanonicalSegment = s => typeof s === 'string' && s.length > 0 && s.length <= 200
  && s === s.trim() && !/[\x00-\x1f\x7f\\/:]/.test(s) && s !== '.' && s !== '..';

async function sha256Hex(file) {
  const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function assertFileSlot(state) {
  if (state.files.length >= MAX_BATCH_FILES) {
    throw Error(`单次批量导入最多支持 ${MAX_BATCH_FILES} 个文件。`);
  }
}

async function addPickedFile(folderPath, filename, file, state) {
  if (folderPath.length === 0 && fileExtension(filename) === '.zip') {
    const archive = await readZipArchive(file, {
      maxFiles: MAX_BATCH_FILES - state.files.length,
      maxDecompressed: MAX_ZIP_BYTES - state.decompressedBytes,
    });
    state.ignoredCount += archive.ignoredCount;
    state.decompressedBytes += archive.decompressedBytes;
    state.directories.push(...archive.directories);
    state.files.push(...archive.files);
    return;
  }
  assertFileSlot(state);
  if (folderPath.length) state.directories.push(folderPath);
  state.files.push({ folderPath, filename, size: file.size, file, error: '' });
}

async function walkHandle(handle, parentPath, state) {
  const { parts } = parseSafeSegments(handle.name);
  if (parts.length !== 1) throw Error(`非法路径名称：${handle.name}`);
  const nextPath = [...parentPath, parts[0]];
  if (isIgnoredSegments(nextPath)) {
    if (handle.kind === 'file') state.ignoredCount++;
    return;
  }
  if (handle.kind === 'directory') {
    state.directories.push(nextPath);
    for await (const child of handle.values()) {
      await walkHandle(child, nextPath, state);
    }
    return;
  }
  if (handle.kind === 'file') {
    assertFileSlot(state);
    await addPickedFile(parentPath, parts[0], await handle.getFile(), state);
  }
}

async function collectFileList(files, state) {
  for (const file of files) {
    const rel = file.webkitRelativePath || '';
    const { parts } = parseSafeSegments(rel || file.name);
    if (isIgnoredSegments(parts)) {
      state.ignoredCount++;
      continue;
    }
    assertFileSlot(state);
    await addPickedFile(parts.slice(0, -1), parts.at(-1), file, state);
  }
}

async function collectInput(input, state) {
  const list = Array.isArray(input) ? input : (input && 'length' in input ? [...input] : [input].filter(Boolean));
  for (const entry of list) {
    if (entry && typeof entry === 'object' && (entry.kind === 'directory' || entry.kind === 'file')) {
      await walkHandle(entry, [], state);
    } else {
      await collectFileList([entry], state);
    }
  }
}

function summarizeDirectories(rawDirs, items) {
  const dirMap = new Map();
  const nonEmpty = new Set();
  const addAncestors = (parts, markSelf) => {
    for (let i = 1; i <= parts.length; i++) {
      const sub = parts.slice(0, i);
      const id = sub.join('\0');
      if (!dirMap.has(id)) dirMap.set(id, sub);
      if (markSelf || i < parts.length) nonEmpty.add(id);
    }
  };
  rawDirs.forEach(parts => addAncestors(parts, false));
  items.forEach(item => addAncestors(item.folderPath, true));
  const directories = [...dirMap.values()].sort((a, b) => a.length - b.length || cmp(a.join('/'), b.join('/')));
  const emptyDirectories = directories.filter(parts => !nonEmpty.has(parts.join('\0')));
  return { directories, emptyDirectories };
}

/** 扫描普通文件、webkitRelativePath、原生目录句柄或 ZIP，过滤系统文件、校验限额并去重。 */
export async function scanBatchFiles(input) {
  const state = { files: [], directories: [], ignoredCount: 0, decompressedBytes: 0 };
  await collectInput(input, state);
  const seen = new Map();
  const seenPaths = new Map();
  const items = [];
  for (let i = 0; i < state.files.length; i++) {
    const raw = state.files[i];
    const key = `item-${i}`;
    const relativePath = [...raw.folderPath, raw.filename].join('/');
    const badName = (!raw.folderPath.every(isCanonicalSegment) || !isCanonicalSegment(raw.filename))
      ? '目录或文件名首尾不能包含空白、非法字符或超过 200 字符' : '';
    const reason = raw.error || badName || validateUploadFile(raw.file || { name: raw.filename, size: raw.size });
    const item = { ...raw, key, relativePath, digest: null, status: 'ready', reason, duplicateOf: null };
    if (reason) {
      item.file = null;
      item.status = 'invalid';
    } else {
      item.digest = await sha256Hex(raw.file);
      const first = seen.get(item.digest);
      const pathKey = [...raw.folderPath, raw.filename].join('\0');
      const pathOwner = seenPaths.get(pathKey);
      if (first) {
        item.file = null;
        item.status = 'intra_duplicate';
        item.reason = `与「${first.relativePath}」内容重复，已自动跳过`;
        item.duplicateOf = first.key;
      } else if (pathOwner) {
        item.file = null;
        item.status = 'intra_path_conflict';
        item.reason = `与「${pathOwner.relativePath}」目标路径同名，已自动跳过`;
        item.duplicateOf = pathOwner.key;
      } else {
        seen.set(item.digest, item);
        seenPaths.set(pathKey, item);
      }
    }
    items.push(item);
  }
  const { directories, emptyDirectories } = summarizeDirectories(state.directories, items);
  return { items, directories, emptyDirectories, ignoredCount: state.ignoredCount };
}

function entryToHandle(entry) {
  if (entry.isFile) {
    return { kind: 'file', name: entry.name, getFile: () => new Promise((res, rej) => entry.file(res, rej)) };
  }
  return {
    kind: 'directory',
    name: entry.name,
    async *values() {
      const reader = entry.createReader();
      for (let b; (b = await new Promise((res, rej) => reader.readEntries(res, rej))).length;) {
        for (const child of b) yield entryToHandle(child);
      }
    },
  };
}

/** 从拖放 DataTransfer 提取目录或文件输入（支持嵌套与空子目录）。 */
export async function extractDroppedInputs(dataTransfer) {
  const entries = [...(dataTransfer?.items || [])]
    .filter(item => !item.kind || item.kind === 'file')
    .map(item => item.webkitGetAsEntry?.() ?? item.getAsFile?.())
    .filter(Boolean);
  if (!entries.length) return [...(dataTransfer?.files || [])];
  return entries.map(item => (typeof item.isFile === 'boolean' ? entryToHandle(item) : item));
}

function classifyPreviewItem(item, match) {
  if (item.status !== 'ready') return { ...item, kind: item.status, overwrite: false, canOverwrite: false };
  if (!match || typeof match.status !== 'string') {
    return { ...item, kind: 'invalid', reason: '预检结果缺失，暂不可导入', overwrite: false, canOverwrite: false };
  }
  const doc = match.existing_document;
  if (match.status === 'duplicate') {
    const dir = doc?.folder_path?.length ? doc.folder_path.join(' / ') : '根目录';
    const alias = doc?.name && doc.name !== doc.filename ? `（${doc.name}）` : '';
    return { ...item, kind: 'duplicate', existingLocation: `${dir} / ${doc.filename}${alias}`, overwrite: false, canOverwrite: false };
  }
  if (match.status === 'conflict') {
    const canOverwrite = !match.ambiguous && Boolean(doc?.can_manage);
    const label = doc?.name || doc?.filename || item.filename;
    const conflictReason = match.ambiguous
      ? '存在多份同名文档，禁止覆盖'
      : (canOverwrite ? `可覆盖「${label}」` : `无权覆盖「${label}」`);
    return { ...item, kind: 'conflict', existingDocument: doc, canOverwrite, conflictReason, overwrite: false };
  }
  if (match.status === 'ok') return { ...item, kind: 'create', overwrite: false, canOverwrite: false };
  return { ...item, kind: 'invalid', reason: '预检状态未知，暂不可导入', overwrite: false, canOverwrite: false };
}

/** 合并本地扫描与服务端只读预检结果，生成目标目录树模型。 */
export function buildBatchPreview(scanResult, preflightResult = null, targetLabel = '根目录') {
  const hasPreflight = Boolean(preflightResult);
  const existingSet = new Set((preflightResult?.existing_folders || []).map(p => p.join('\0')));
  const emptySet = new Set((scanResult.emptyDirectories || []).map(p => p.join('\0')));
  const root = { name: targetLabel || '根目录', path: [], isRoot: true, dirState: 'existing', isEmpty: false, children: [], files: [] };
  const dirMap = new Map([['', root]]);
  const ensureDir = parts => parts.reduce((parent, seg, idx) => {
    const sub = parts.slice(0, idx + 1);
    const id = sub.join('\0');
    if (!dirMap.has(id)) {
      const canonical = sub.every(isCanonicalSegment);
      const dirState = !canonical ? 'invalid' : (!hasPreflight ? 'unknown' : (existingSet.has(id) ? 'existing' : 'new'));
      const node = { name: seg, path: sub, isRoot: false, dirState, isEmpty: emptySet.has(id), children: [], files: [] };
      dirMap.set(id, node);
      parent.children.push(node);
    }
    return dirMap.get(id);
  }, root);
  for (const parts of scanResult.directories || []) ensureDir(parts);
  const items = (scanResult.items || []).map(item => {
    const classified = classifyPreviewItem(item, preflightResult?.matches?.[item.key]);
    ensureDir(item.folderPath).files.push(classified);
    return classified;
  });
  for (const node of dirMap.values()) {
    node.children.sort((a, b) => cmp(a.name, b.name));
    node.files.sort((a, b) => cmp(a.filename, b.filename));
  }
  const directories = [...dirMap.values()]
    .filter(n => !n.isRoot)
    .sort((a, b) => a.path.length - b.path.length || cmp(a.path.join('/'), b.path.join('/')));
  return { root, items, directories, ignoredCount: scanResult.ignoredCount || 0 };
}

const defaultApi = { listAllFolders, createFolder, preflightDocuments, uploadDocument, replaceDocument };
const isRunnable = i => Boolean(i.file && (i.kind === 'create' || (i.kind === 'conflict' && i.overwrite)));
const setExec = (obj, execState, extra = {}) => Object.assign(obj, { execState, ...extra });

async function runPreflightGate(candidates, folderId, api, isStopped) {
  if (!candidates.length || isStopped()) return [];
  let latest;
  try {
    latest = await api.preflightDocuments({
      folder_id: folderId,
      visibility: 'workspace',
      items: candidates.map(i => ({ key: i.key, folder_path: i.folderPath, filename: i.filename, digest: i.digest })),
    });
  } catch (err) {
    if (err.status === 401 || err.status === 403) throw err;
    candidates.forEach(item => setExec(item, 'failed', { execError: err.message || '最新预检失败' }));
    return [];
  }
  if (isStopped()) return [];
  const runnable = [];
  for (const item of candidates) {
    const m = latest?.matches?.[item.key], doc = m?.existing_document;
    if (m?.status === 'duplicate') {
      const dir = doc?.folder_path?.length ? doc.folder_path.join(' / ') : '根目录';
      setExec(item, 'skipped', { execNote: `已存在于：${dir} / ${doc?.filename || ''}` });
    } else if (item.kind === 'create') {
      if (m?.status === 'ok') runnable.push({ item, action: 'upload', targetDocId: null });
      else setExec(item, 'failed', { execError: m?.status === 'conflict' ? '目标位置已出现同名文档' : '最新预检缺失，已保守跳过' });
    } else if (item.existingDocument?.id && m?.status === 'conflict' && !m.ambiguous && doc?.can_manage && doc?.id === item.existingDocument.id) {
      runnable.push({ item, action: 'replace', targetDocId: item.existingDocument.id });
    } else {
      setExec(item, 'failed', { execError: m?.status === 'ok' ? '原目标文档已不存在' : '目标文档已变更或无权覆盖' });
    }
  }
  return runnable;
}

const indexFolders = folders => new Map((folders || []).map(f => [`${f.parent_id ?? ''}\0${f.name}`, f.id]));

async function ensureTargetFolders(dirs, folderId, api, seededIds, isStopped) {
  const folderIds = new Map([['', folderId ?? null], ...seededIds]);
  const canonical = dirs.filter(d => d.dirState !== 'invalid');
  if (!canonical.length || isStopped()) return folderIds;
  const all = await api.listAllFolders();
  if (folderId && !all.some(f => f.id === folderId)) {
    folderIds.clear();
    canonical.forEach(d => setExec(d, 'failed', { execError: '目标目录已不存在' }));
    return folderIds;
  }
  let folderMap = indexFolders(all);
  for (const dir of canonical) {
    if (isStopped()) break;
    const parentId = folderIds.get(dir.path.slice(0, -1).join('\0'));
    if (parentId === undefined) { setExec(dir, 'failed', { execError: '上级目录未就绪' }); continue; }
    const lookupKey = `${parentId ?? ''}\0${dir.name}`;
    let hit = folderMap.get(lookupKey);
    if (!hit) {
      try {
        const created = await api.createFolder(dir.name, parentId);
        if (!created?.id || created.name !== dir.name || (created.parent_id ?? null) !== (parentId ?? null)) throw Error('目录名称不一致');
        folderMap.set(lookupKey, hit = created.id);
        dir.folderId = hit;
        setExec(dir, 'created', { execError: '', execNote: '' });
      } catch (err) {
        if (err.status === 401 || err.status === 403) { setExec(dir, 'failed', { execError: err.message || '创建目录失败' }); throw err; }
        if (err.status === 409 && !isStopped()) hit = (folderMap = indexFolders(await api.listAllFolders())).get(lookupKey);
        if (!hit) setExec(dir, 'failed', { execError: err.message || '创建目录失败' });
      }
    }
    if (hit) {
      dir.folderId = hit;
      folderIds.set(dir.path.join('\0'), hit);
      if (dir.execState !== 'created') setExec(dir, 'reused', { execError: '', execNote: '' });
    }
  }
  return folderIds;
}

async function runUploadWorkers(tasks, folderIds, api, onProgress, isStopped) {
  let cursor = 0, fatalError = null;
  const written = new Set();
  const worker = async () => {
    while (cursor < tasks.length && !fatalError && !isStopped()) {
      const { item, action, targetDocId } = tasks[cursor++], targetFolderId = folderIds.get(item.folderPath.join('\0'));
      const targetKey = `${targetFolderId ?? ''}\0${item.filename}`;
      if (targetFolderId === undefined) setExec(item, 'failed', { execError: '目标目录创建失败' });
      else if (written.has(targetKey)) setExec(item, 'skipped', { execNote: '批内同目标路径已写入' });
      else {
        written.add(targetKey);
        setExec(item, 'running', { execError: '', execNote: '' });
        onProgress();
        try {
          const res = action === 'replace' ? await api.replaceDocument(targetDocId, item.file) : await api.uploadDocument(item.file, targetFolderId);
          item.resultId = res?.id || null;
          item.execState = res?.duplicate ? 'deduplicated' : (action === 'replace' ? 'replaced' : 'succeeded');
        } catch (err) {
          if (err.status === 401 || (err.status === 403 && fatalError?.status !== 401)) fatalError = err;
          setExec(item, 'failed', { execError: err.message || '导入失败' });
        }
      }
      onProgress();
    }
  };
  await Promise.all(Array.from({ length: Math.min(2, tasks.length) }, worker));
  return fatalError;
}

function summarizeExecution(preview, fatalError) {
  const [createdDirs, reusedDirs, failedDirs, cancelledDirs] = ['created', 'reused', 'failed', 'cancelled']
    .map(s => preview.directories.filter(d => d.execState === s).length);
  const counts = { createdDirs, reusedDirs, failedDirs, cancelledDirs, succeeded: 0, replaced: 0, deduplicated: 0, skipped: 0, failed: 0, cancelled: 0 };
  preview.items.forEach(item => { if (Object.hasOwn(counts, item.execState)) counts[item.execState]++; });
  return { ...counts, hasChanges: createdDirs > 0 || counts.succeeded + counts.replaced + counts.deduplicated > 0, fatalError };
}

/** 按最新预检门禁执行目录创建与 2 路并发文档上传/覆盖，支持停止剩余与仅重试失败项。 */
export async function executeBatchUpload(preview, { folderId = null, api = defaultApi, onProgress = () => {}, signal = null, retryFailed = false } = {}) {
  const isStopped = () => Boolean(signal?.aborted);
  const candidates = preview.items.filter(i => isRunnable(i) && (!retryFailed || i.execState === 'failed'));
  const failedDirKeys = new Set(retryFailed ? preview.directories.filter(d => d.execState === 'failed').map(d => d.path.join('\0')) : []);
  const seededIds = retryFailed
    ? preview.directories.filter(d => (d.execState === 'created' || d.execState === 'reused') && d.folderId).map(d => [d.path.join('\0'), d.folderId])
    : [];
  if (retryFailed) candidates.forEach(i => setExec(i, 'pending', { execError: '', execNote: '' }));
  else {
    preview.directories.forEach(d => setExec(d, '', { execError: '', execNote: '', folderId: null }));
    preview.items.forEach(i => setExec(i, isRunnable(i) ? 'pending' : 'skipped', { execError: '', execNote: '' }));
  }
  onProgress();
  let fatalError = null, dirsToEnsure = [];
  try {
    const runnable = await runPreflightGate(candidates, folderId, api, isStopped);
    onProgress();
    const neededKeys = new Set();
    const addPrefixes = parts => parts.forEach((_, idx) => neededKeys.add(parts.slice(0, idx + 1).join('\0')));
    runnable.forEach(({ item }) => addPrefixes(item.folderPath));
    preview.directories.forEach(d => { if (failedDirKeys.has(d.path.join('\0'))) addPrefixes(d.path); });
    dirsToEnsure = preview.directories.filter(d => {
      if (d.dirState === 'invalid') return false;
      if (retryFailed && (d.execState === 'created' || d.execState === 'reused') && d.folderId) return false;
      return retryFailed ? neededKeys.has(d.path.join('\0')) : (runnable.length > 0 || d.dirState === 'new' || d.dirState === 'unknown');
    });
    if (retryFailed) dirsToEnsure.forEach(d => setExec(d, '', { execError: '', execNote: '' }));
    if (!isStopped()) {
      const folderIds = dirsToEnsure.length
        ? await ensureTargetFolders(dirsToEnsure, folderId, api, seededIds, isStopped)
        : new Map([['', folderId ?? null], ...seededIds]);
      onProgress();
      if (runnable.length && !isStopped()) fatalError = await runUploadWorkers(runnable, folderIds, api, onProgress, isStopped);
    }
  } catch (err) {
    if (err.status === 401 || err.status === 403) fatalError = err;
    else {
      dirsToEnsure.forEach(d => { if (!d.execState) setExec(d, 'failed', { execError: err.message || '目录处理失败' }); });
      candidates.forEach(i => { if (i.execState === 'pending') setExec(i, 'failed', { execError: err.message || '导入失败' }); });
    }
  }
  if (isStopped() || fatalError) {
    const state = isStopped() && !fatalError ? 'cancelled' : 'skipped';
    dirsToEnsure.forEach(d => { if (!d.execState) setExec(d, state, { execNote: state === 'cancelled' ? '已停止，未开始创建' : '会话受限，未开始创建' }); });
    candidates.forEach(i => { if (i.execState === 'pending') setExec(i, state, { execNote: state === 'cancelled' ? '已停止，未开始导入' : '会话受限，未开始导入' }); });
  }
  return summarizeExecution(preview, fatalError);
}
