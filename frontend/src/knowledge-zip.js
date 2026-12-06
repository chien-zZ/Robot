import { MAX_BATCH_FILES, MAX_ZIP_BYTES, maxFileBytes, validateUploadFile } from './knowledge-api.js';

const MAX_ZIP_ENTRIES = 4096;
const utf8Fatal = new TextDecoder('utf-8', { fatal: true });
const gb18030 = new TextDecoder('gb18030');

export function isIgnoredSegments(segments) {
  return segments.some(s => (
    s === '__MACOSX' || s.startsWith('.') || s.startsWith('~$') || s.toLowerCase() === 'thumbs.db'
  ));
}

export function parseSafeSegments(rawPath, allowDir = false) {
  if (typeof rawPath !== 'string' || !rawPath || /[\x00-\x1f\x7f]/.test(rawPath)) {
    throw Error(`不安全的路径：${rawPath}`);
  }
  if (/^[\\/]|^[A-Za-z]:/.test(rawPath)) {
    throw Error(`不允许绝对路径或盘符路径：${rawPath}`);
  }
  const isDir = allowDir && /[\\/]$/.test(rawPath);
  const parts = (isDir ? rawPath.replace(/[\\/]+$/, '') : rawPath).split(/[\\/]/);
  if (!parts[0] || parts.some(p => !p || !p.trim() || p === '.' || p === '..' || p.includes(':'))) {
    throw Error(`不允许路径穿越或非法名称：${rawPath}`);
  }
  return { isDir, parts };
}

function findEocd(bytes, view) {
  for (let pos = bytes.length - 22; pos >= Math.max(0, bytes.length - 65557); pos--) {
    if (view.getUint32(pos, true) !== 0x06054b50) continue;
    if (pos + 22 + view.getUint16(pos + 20, true) !== bytes.length) continue;
    const count = view.getUint16(pos + 10, true);
    const cdSize = view.getUint32(pos + 12, true);
    const cdOffset = view.getUint32(pos + 16, true);
    if (view.getUint16(pos + 4, true) || view.getUint16(pos + 6, true)
      || count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      throw Error('暂不支持分卷或 ZIP64 格式的压缩包。');
    }
    if (cdOffset + cdSize > pos) throw Error('ZIP 目录结构已损坏。');
    return { count, cdOffset, cdEnd: cdOffset + cdSize };
  }
  throw Error('无效的 ZIP 压缩包（未找到目录尾）。');
}

function decodeName(nameBytes, flags) {
  if (flags & 0x0800) return utf8Fatal.decode(nameBytes);
  try {
    return utf8Fatal.decode(nameBytes);
  } catch {
    return gb18030.decode(nameBytes);
  }
}

async function inflateRaw(compressed, maxBytes) {
  let total = 0;
  const guard = new TransformStream({
    transform(chunk, ctrl) {
      total += chunk.byteLength;
      if (total > maxBytes) ctrl.error(Error('ZIP 条目解压体积超出限制，已中止解压。'));
      else ctrl.enqueue(chunk);
    },
  });
  const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('deflate-raw')).pipeThrough(guard);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function readEntryData(bytes, view, entry, cdOffset, limit) {
  const off = entry.localOffset;
  if (off + 30 > cdOffset || view.getUint32(off, true) !== 0x04034b50) {
    throw Error(`ZIP 本地文件头损坏：${entry.parts.join('/')}`);
  }
  const start = off + 30 + view.getUint16(off + 26, true) + view.getUint16(off + 28, true);
  const end = start + entry.compressedSize;
  if (end > cdOffset) throw Error(`ZIP 条目数据越界：${entry.parts.join('/')}`);
  const slice = bytes.subarray(start, end);
  if (entry.method === 0) {
    if (entry.compressedSize !== entry.uncompressedSize) throw Error('ZIP 存储条目长度不一致。');
    return slice;
  }
  const out = await inflateRaw(slice, Math.min(limit, entry.uncompressedSize));
  if (out.byteLength !== entry.uncompressedSize) throw Error('ZIP 解压长度与目录头不一致。');
  return out;
}

/** 读取并校验 ZIP 归档，输出安全路径下的目录、文件列表与已解压字节数。 */
export async function readZipArchive(input, { maxFiles = MAX_BATCH_FILES, maxDecompressed = MAX_ZIP_BYTES } = {}) {
  const byteSize = input instanceof Uint8Array ? input.byteLength : (input?.byteLength ?? input?.size ?? 0);
  if (byteSize > MAX_ZIP_BYTES) throw Error('ZIP 压缩包不能超过 100 MB。');
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input instanceof ArrayBuffer ? input : await input.arrayBuffer());
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const { count, cdOffset, cdEnd } = findEocd(bytes, view);
  if (count > MAX_ZIP_ENTRIES) throw Error(`ZIP 条目数超出安全上限（${MAX_ZIP_ENTRIES}）。`);
  const directories = [];
  const fileEntries = [];
  let ignoredCount = 0;
  for (let i = 0, off = cdOffset; i < count; i++) {
    if (off + 46 > cdEnd || view.getUint32(off, true) !== 0x02014b50) throw Error('ZIP 中央目录条目损坏。');
    const flags = view.getUint16(off + 8, true);
    const method = view.getUint16(off + 10, true);
    const nameLen = view.getUint16(off + 28, true);
    const entryLen = 46 + nameLen + view.getUint16(off + 30, true) + view.getUint16(off + 32, true);
    if (off + entryLen > cdEnd) throw Error('ZIP 中央目录越界。');
    const { isDir, parts } = parseSafeSegments(decodeName(bytes.subarray(off + 46, off + 46 + nameLen), flags), true);
    const entry = {
      parts,
      method,
      compressedSize: view.getUint32(off + 20, true),
      uncompressedSize: view.getUint32(off + 24, true),
      localOffset: view.getUint32(off + 42, true),
    };
    off += entryLen;
    if (isIgnoredSegments(parts)) {
      if (!isDir) ignoredCount++;
      continue;
    }
    if (flags & 0x0001) throw Error('暂不支持加密的 ZIP 压缩包。');
    if (method !== 0 && method !== 8) throw Error(`不支持的 ZIP 压缩方式（${method}），仅支持 store 与 deflate。`);
    if (isDir) directories.push(parts);
    else fileEntries.push(entry);
  }
  if (fileEntries.length > maxFiles) throw Error(`单次批量导入最多支持 ${MAX_BATCH_FILES} 个文件。`);
  const files = [];
  let decompressedBytes = 0;
  for (const entry of fileEntries) {
    if (entry.uncompressedSize > MAX_ZIP_BYTES) throw Error('压缩包内单文件声明体积异常，已拒绝解压。');
    const folderPath = entry.parts.slice(0, -1);
    const filename = entry.parts.at(-1);
    const preError = validateUploadFile({ name: filename, size: entry.uncompressedSize });
    if (preError) {
      files.push({ folderPath, filename, size: entry.uncompressedSize, file: null, error: preError });
      continue;
    }
    if (decompressedBytes + entry.uncompressedSize > maxDecompressed) throw Error('ZIP 解压总体积超出 100 MB 安全上限。');
    const data = await readEntryData(bytes, view, entry, cdOffset, maxFileBytes(filename));
    decompressedBytes += data.byteLength;
    if (decompressedBytes > maxDecompressed) throw Error('ZIP 解压总体积超出 100 MB 安全上限。');
    files.push({ folderPath, filename, size: data.byteLength, file: new File([data], filename), error: '' });
  }
  return { files, directories, ignoredCount, decompressedBytes };
}
