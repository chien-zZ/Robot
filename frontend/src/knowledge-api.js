import { requestJson } from './http.js';

const base = '/api/knowledge/';
export const ACCEPTED_TYPES = '.md,.txt,.docx,.pdf';
export const SUPPORTED_EXTENSIONS = new Set(['.md', '.txt', '.docx', '.pdf']);
const MB = 1024 * 1024;
export const MAX_BATCH_FILES = 200;
export const MAX_ZIP_BYTES = 100 * MB;

export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < MB) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / MB).toFixed(2)} MB`;
}

export function fileExtension(name) {
  const index = name.lastIndexOf('.');
  return index >= 0 ? name.slice(index).toLowerCase() : '';
}

export function maxFileBytes(name) {
  return fileExtension(name) === '.md' ? 4 * MB : 2 * MB;
}

export function validateUploadFile(file) {
  if (!file) return '请选择要上传的文件。';
  const ext = fileExtension(file.name);
  if (!SUPPORTED_EXTENSIONS.has(ext)) return '仅支持 .md、.txt、.docx、.pdf 格式的文件。';
  const max = maxFileBytes(file.name);
  if (file.size > max) return `${ext === '.md' ? 'Markdown' : '该格式'}文件不能超过 ${ext === '.md' ? '4' : '2'} MB。`;
  if (file.size === 0 && ext !== '.md') return '文件内容不能为空。';
  return '';
}

function request(path, options = {}) {
  return requestJson(base + path, options, { allowNoContent: true, acceptDetail: true });
}

export function loadLibrary(folderId) {
  const query = folderId ? `?folder_id=${encodeURIComponent(folderId)}` : '';
  return request('library' + query);
}

export function listAllFolders() {
  return request('folders');
}

export function createFolder(name, parentId) {
  return request('folders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, parent_id: parentId || null }),
  });
}

export function renameFolder(folderId, name) {
  return request(`folders/${encodeURIComponent(folderId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
}

export function folderDeletePreview(folderId) {
  return request(`folders/${encodeURIComponent(folderId)}/delete-preview`);
}

export function deleteFolder(folderId) {
  return request(`folders/${encodeURIComponent(folderId)}`, { method: 'DELETE' });
}

export function uploadDocument(file, folderId) {
  const params = new URLSearchParams({ filename: file.name, visibility: 'workspace' });
  if (folderId) params.set('folder_id', folderId);
  return request(`documents?${params}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: file,
  });
}

function requireText(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw Error(`预检参数 ${label} 必须为非空字符串。`);
  }
  return value;
}

function normalizePreflightItem(item, index) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw Error(`预检项 #${index + 1} 格式无效。`);
  }
  const { folder_path: path } = item;
  if (!Array.isArray(path) || path.some(seg => typeof seg !== 'string' || seg.trim().length === 0)) {
    throw Error(`预检项 #${index + 1} 的 folder_path 必须为非空字符串数组。`);
  }
  return {
    key: requireText(item.key, `items[${index}].key`),
    folder_path: [...path],
    filename: requireText(item.filename, `items[${index}].filename`),
    digest: requireText(item.digest, `items[${index}].digest`),
  };
}

export async function preflightDocuments(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw Error('预检参数格式无效。');
  }
  const { folder_id = null, visibility, items } = payload;
  if (folder_id !== null && (typeof folder_id !== 'string' || folder_id.trim().length === 0)) {
    throw Error('预检参数 folder_id 必须为非空字符串或 null。');
  }
  requireText(visibility, 'visibility');
  if (!Array.isArray(items) || items.length === 0) {
    throw Error('请提供至少一个待预检文件。');
  }
  if (items.length > MAX_BATCH_FILES) {
    throw Error(`单次批量上传最多支持 ${MAX_BATCH_FILES} 个文件。`);
  }
  return request('documents/preflight', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      folder_id,
      visibility,
      items: items.map(normalizePreflightItem),
    }),
  });
}

export function editDocument(documentId, patch) {
  return request(`documents/${encodeURIComponent(documentId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
}

export function replaceDocument(documentId, file) {
  const params = new URLSearchParams({ filename: file.name });
  return request(`documents/${encodeURIComponent(documentId)}?${params}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: file,
  });
}

export function deleteDocument(documentId) {
  return request(`documents/${encodeURIComponent(documentId)}`, { method: 'DELETE' });
}

export function loadChunkPage(documentId, cursor) {
  const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
  return request(`documents/${encodeURIComponent(documentId)}/chunks/page${query}`);
}

export function sourceDownloadUrl(documentId) {
  return `${base}documents/${encodeURIComponent(documentId)}/source`;
}
