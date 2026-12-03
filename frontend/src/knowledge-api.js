const base = '/api/knowledge/';
export const ACCEPTED_TYPES = '.md,.txt,.docx,.pdf';
export const SUPPORTED_EXTENSIONS = new Set(['.md', '.txt', '.docx', '.pdf']);
const MB = 1024 * 1024;

export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < MB) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / MB).toFixed(2)} MB`;
}

export function fileExtension(name) {
  const index = name.lastIndexOf('.');
  return index >= 0 ? name.slice(index).toLowerCase() : '';
}

export function validateUploadFile(file) {
  if (!file) return '请选择要上传的文件。';
  const ext = fileExtension(file.name);
  if (!SUPPORTED_EXTENSIONS.has(ext)) return '仅支持 .md、.txt、.docx、.pdf 格式的文件。';
  const max = ext === '.md' ? 4 * MB : 2 * MB;
  if (file.size > max) return `${ext === '.md' ? 'Markdown' : '该格式'}文件不能超过 ${ext === '.md' ? '4' : '2'} MB。`;
  if (file.size === 0 && ext !== '.md') return '文件内容不能为空。';
  return '';
}

async function request(path, options = {}) {
  const res = await fetch(base + path, options);
  if (res.status === 204) return null;
  let data = null;
  const type = res.headers.get('content-type') || '';
  if (type.includes('application/json')) {
    try { data = await res.json(); } catch { data = null; }
  }
  if (!res.ok) {
    const message = data?.message || data?.detail || `请求失败（${res.status}）`;
    throw Object.assign(Error(message), { status: res.status });
  }
  return data;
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
