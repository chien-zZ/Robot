import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_ZIP_BYTES } from '../src/knowledge-api.js';
import { readZipArchive } from '../src/knowledge-zip.js';
import { buildBatchPreview, executeBatchUpload, scanBatchFiles } from '../src/knowledge-batch.js';

function makeRecord(len, fields) {
  const buf = new Uint8Array(len);
  const view = new DataView(buf.buffer);
  fields.forEach(([off, val, is16]) => (is16 ? view.setUint16(off, val, true) : view.setUint32(off, val, true)));
  return buf;
}

async function makeZip(entries) {
  const parts = [], cds = [], enc = new TextEncoder();
  let offset = 0;
  for (const e of entries) {
    const name = e.nameBytes || enc.encode(e.name);
    const raw = e.data ? (typeof e.data === 'string' ? enc.encode(e.data) : e.data) : new Uint8Array(0);
    const method = e.method ?? 0;
    const comp = method === 8
      ? new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer())
      : raw;
    const [decl, flags] = [e.declaredSize ?? raw.byteLength, e.flags ?? (e.nameBytes ? 0 : 0x0800)];
    const lfh = makeRecord(30 + name.length, [
      [0, 0x04034b50], [6, flags, 1], [8, method, 1], [18, comp.byteLength], [22, decl], [26, name.length, 1],
    ]);
    lfh.set(name, 30);
    const cd = makeRecord(46 + name.length, [
      [0, 0x02014b50], [8, flags, 1], [10, method, 1], [20, comp.byteLength], [24, decl], [28, name.length, 1], [42, offset],
    ]);
    cd.set(name, 46);
    parts.push(lfh, comp);
    cds.push(cd);
    offset += lfh.byteLength + comp.byteLength;
  }
  const cdSize = cds.reduce((n, b) => n + b.byteLength, 0);
  const eocd = makeRecord(22, [[0, 0x06054b50], [8, entries.length, 1], [10, entries.length, 1], [12, cdSize], [16, offset]]);
  return new Uint8Array([...parts.flatMap(p => [...p]), ...cds.flatMap(p => [...p]), ...eocd]);
}

const mockFile = (name, text, rel = '') => Object.assign(new File([text], name), rel ? { webkitRelativePath: rel } : {});

test('支持普通文件、webkitRelativePath 与原生目录句柄，保留顶层与空目录并过滤系统文件', async () => {
  const folderRes = await scanBatchFiles([
    mockFile('顶层.md', '# 顶层'),
    mockFile('请假.md', '# 请假', '2026制度/考勤/请假.md'),
    mockFile('.DS_Store', 'junk', '2026制度/.DS_Store'),
  ]);
  assert.equal(folderRes.ignoredCount, 1);
  assert.deepEqual(folderRes.directories, [['2026制度'], ['2026制度', '考勤']]);
  assert.match(folderRes.items[0].digest, /^[0-9a-f]{64}$/);

  const dirHandle = {
    kind: 'directory',
    name: '选定目录',
    async *values() {
      yield { kind: 'file', name: '制度.md', async getFile() { return new File(['# 制度'], '制度.md'); } };
      yield { kind: 'file', name: '~$制度.md', async getFile() { return new File(['lock'], '~$制度.md'); } };
      yield { kind: 'directory', name: '空目录', async *values() {} };
    },
  };
  const handleRes = await scanBatchFiles([dirHandle]);
  assert.equal(handleRes.ignoredCount, 1);
  assert.deepEqual(handleRes.directories, [['选定目录'], ['选定目录', '空目录']]);
  assert.deepEqual(handleRes.emptyDirectories, [['选定目录', '空目录']]);
  assert.equal(handleRes.items[0].relativePath, '选定目录/制度.md');
});

test('ZIP 支持 store/deflate、UTF-8/GB18030、空目录、过滤系统文件、去重且不递归嵌套 ZIP', async () => {
  const gbkPath = new Uint8Array([0xd6, 0xd0, 0xce, 0xc4, 0x2f, 0xd6, 0xc6, 0xb6, 0xc8, 0x2e, 0x6d, 0x64]);
  const innerZip = await makeZip([{ name: 'nested.md', data: 'should-not-unpack' }]);
  const zipBytes = await makeZip([
    { name: '2026制度/空目录/' },
    { name: '2026制度/store.txt', data: '相同内容', method: 0 },
    { name: '2026制度/deflate.md', data: '相同内容', method: 8 },
    { nameBytes: gbkPath, data: '# GB18030', method: 8 },
    { name: 'inner.zip', data: innerZip, method: 0 },
    { name: '__MACOSX/._x.md', data: 'mac' },
    { name: '2026制度/Thumbs.db', data: 'win' },
    { name: '2026制度/.hidden.md', data: 'dot' },
  ]);
  const res = await scanBatchFiles(new File([zipBytes], 'bundle.zip'));
  assert.equal(res.ignoredCount, 3);
  assert.deepEqual(res.emptyDirectories, [['2026制度', '空目录']]);
  assert.equal(res.items.filter(i => i.status === 'ready').length, 2);
  assert.equal(res.items.filter(i => i.status === 'intra_duplicate').length, 1);
  assert.equal(res.items.filter(i => i.status === 'invalid').length, 1);
  assert.ok(res.items.some(i => i.relativePath === '中文/制度.md' && i.status === 'ready'));
  assert.match(res.items.find(i => i.filename === 'inner.zip').reason, /仅支持/);
  assert.equal(res.items.some(i => i.filename === 'nested.md'), false);
});

test('强制逐文件、跨多归档 200 文件限额、100 MiB 总解压上限、不安全路径与防无限解压', async () => {
  await assert.rejects(() => scanBatchFiles({ name: 'huge.zip', size: MAX_ZIP_BYTES + 1, arrayBuffer() { throw Error('no'); } }), /100 MB/);
  const half = Array.from({ length: 120 }, (_, i) => ({ name: `a-${i}.md`, data: `# ${i}` }));
  const zip1 = new File([await makeZip(half)], 'z1.zip');
  const zip2 = new File([await makeZip(half)], 'z2.zip');
  const third = { name: 'z3.zip', size: 100, arrayBuffer() { throw Error('should-not-buffer'); } };
  await assert.rejects(() => scanBatchFiles([zip1, zip2, third]), /200/);

  const fourMb = new Uint8Array(4 * 1024 * 1024);
  const bigZip = await makeZip(Array.from({ length: 26 }, (_, i) => ({ name: `b-${i}.md`, data: fourMb, method: 8 })));
  await assert.rejects(async () => readZipArchive(bigZip), /100 MB/);

  const badFiles = await scanBatchFiles([new File([new Uint8Array(2 * 1024 * 1024 + 1)], 'oversize.txt'), mockFile('empty.txt', '')]);
  assert.equal(badFiles.items.filter(i => i.status === 'invalid').length, 2);

  for (const bad of ['../evil.md', '/etc/passwd', 'C:\\evil.md']) {
    await assert.rejects(async () => readZipArchive(await makeZip([{ name: bad, data: 'x' }])), /不安全|绝对路径|穿越/);
  }
  await assert.rejects(async () => readZipArchive(await makeZip([{ name: 'a.md', data: 'x', method: 9 }])), /压缩方式/);
  await assert.rejects(
    async () => readZipArchive(await makeZip([{ name: 'b.md', data: 'A'.repeat(4096), method: 8, declaredSize: 16 }])),
    /超出限制|中止解压/,
  );
});

const deferred = () => {
  let resolve, reject;
  return { promise: new Promise((res, rej) => { resolve = res; reject = rej; }), resolve, reject };
};
const okMatches = items => ({ matches: Object.fromEntries(items.map(i => [i.key, { status: 'ok' }])) });

test('停止剩余会阻止未开始的目录和文档写入，同时保留进行中与已完成结果', async () => {
  const scan = await scanBatchFiles([mockFile('a.md', '# a', 'A/a.md'), mockFile('b.md', '# b', 'A/B/b.md'), mockFile('c.md', '# c', 'C/c.md')]);
  const preview = buildBatchPreview(scan, { existing_folders: [], ...okMatches(scan.items) });
  const created = [], uploaded = [], dA = deferred(), ctrl = new AbortController();
  const api = {
    preflightDocuments: async ({ items }) => okMatches(items),
    listAllFolders: async () => [],
    createFolder: async (name, p) => { created.push(name); return name === 'A' ? dA.promise : { id: `f-${name}`, name, parent_id: p }; },
    uploadDocument: async file => { uploaded.push(file.name); return { id: `doc-${file.name}` }; },
    replaceDocument: async () => { throw Error('unexpected'); },
  };
  const run = executeBatchUpload(preview, { api, signal: ctrl.signal });
  await new Promise(r => setTimeout(r, 10));
  ctrl.abort();
  dA.resolve({ id: 'f-A', name: 'A', parent_id: null });
  const summary = await run;
  assert.deepEqual(created, ['A']);
  assert.deepEqual(uploaded, []);
  assert.equal(summary.createdDirs, 1);
  assert.equal(summary.cancelledDirs, 2);
  assert.equal(summary.cancelled, 3);
  assert.equal(summary.hasChanges, true);
});

test('仅重试失败项，不重发已创建目录并复用依赖，且不隐式批准新增冲突或变更的替换目标', async () => {
  const scan = await scanBatchFiles([
    mockFile('ok.md', '# ok', 'A/ok.md'),
    mockFile('fail-sub.md', '# sub', 'A/B/fail-sub.md'),
    mockFile('rep.md', '# rep-v2', 'A/rep.md'),
    mockFile('skip.md', '# skip', 'A/skip.md'),
    mockFile('stop.md', '# stop', 'A/stop.md'),
  ]);
  const preview = buildBatchPreview(scan, {
    existing_folders: [],
    matches: {
      ...okMatches(scan.items).matches,
      [scan.items[2].key]: { status: 'conflict', ambiguous: false, existing_document: { id: 'doc-orig', filename: 'rep.md', can_manage: true } },
      [scan.items[3].key]: { status: 'duplicate', existing_document: { filename: 'skip.md', folder_path: [] } },
    },
  });
  preview.items[2].overwrite = true;
  const ctrl = new AbortController(), gates = [deferred(), deferred()];
  const calls = { preflight: [], createDir: [], upload: [], replace: [] }, folders = [];
  let failDirB = true, repMode = '503', subMode = 'ok';
  const api = {
    preflightDocuments: async ({ items }) => {
      calls.preflight.push(items.map(i => i.filename));
      return {
        matches: Object.fromEntries(items.map(i => [i.key, i.filename === 'fail-sub.md'
          ? (subMode === 'conflict' ? { status: 'conflict', ambiguous: false, existing_document: { id: 'doc-new', can_manage: true } } : { status: 'ok' })
          : (i.filename === 'rep.md'
            ? { status: 'conflict', ambiguous: false, existing_document: { id: repMode === 'changed' ? 'doc-other' : 'doc-orig', can_manage: true } }
            : { status: 'ok' })])),
      };
    },
    listAllFolders: async () => [...folders],
    createFolder: async (name, p) => {
      calls.createDir.push(`${p}:${name}`);
      if (name === 'B' && failDirB) throw Object.assign(Error('目录创建失败'), { status: 503 });
      const created = { id: `f-${name}`, name, parent_id: p };
      folders.push(created);
      return created;
    },
    uploadDocument: async (f, dir) => { calls.upload.push(`${dir}:${f.name}`); return f.name === 'ok.md' ? gates[0].promise : { id: `id-${f.name}` }; },
    replaceDocument: async (id, f) => { calls.replace.push(`${id}:${f.name}`); return repMode === '503' ? gates[1].promise : { id }; },
  };
  const firstRun = executeBatchUpload(preview, { api, signal: ctrl.signal });
  await new Promise(r => setTimeout(r, 15));
  ctrl.abort();
  gates[0].resolve({ id: 'id-ok' });
  gates[1].reject(Object.assign(Error('替换超时'), { status: 503 }));
  const s1 = await firstRun;
  assert.deepEqual([s1.succeeded, s1.failed, s1.cancelled, s1.skipped], [1, 2, 1, 1]);
  assert.deepEqual(calls.createDir, ['null:A', 'f-A:B']);

  failDirB = false;
  subMode = 'conflict';
  repMode = 'changed';
  calls.preflight.length = calls.createDir.length = calls.upload.length = calls.replace.length = 0;
  const s2 = await executeBatchUpload(preview, { api, retryFailed: true });
  assert.deepEqual(calls.preflight, [['fail-sub.md', 'rep.md']]);
  assert.deepEqual(calls.createDir, ['f-A:B']);
  assert.deepEqual(calls.upload, []);
  assert.deepEqual(calls.replace, []);
  assert.equal(s2.failed, 2);

  subMode = 'ok';
  repMode = 'ok';
  calls.preflight.length = calls.createDir.length = 0;
  const s3 = await executeBatchUpload(preview, { api, retryFailed: true });
  assert.deepEqual(calls.createDir, []);
  assert.deepEqual(calls.upload, ['f-B:fail-sub.md']);
  assert.deepEqual(calls.replace, ['doc-orig:rep.md']);
  assert.deepEqual([s3.succeeded, s3.replaced, s3.failed, s3.cancelled, s3.skipped], [2, 1, 0, 1, 1]);
});

test('401 与 403 会话失效时立即停止派发后续写入请求', async () => {
  for (const [statuses, expected] of [[{ a: 401 }, 401], [{ a: 403 }, 403], [{ a: 401, b: 403 }, 401], [{ a: 403, b: 401 }, 401]]) {
    const scan = await scanBatchFiles([mockFile('a.md', '# a'), mockFile('b.md', '# b'), mockFile('c.md', '# c')]);
    const preview = buildBatchPreview(scan, { existing_folders: [], ...okMatches(scan.items) });
    const uploaded = [];
    const api = {
      preflightDocuments: async ({ items }) => okMatches(items),
      listAllFolders: async () => [],
      createFolder: async () => { throw Error('unexpected'); },
      uploadDocument: async f => {
        uploaded.push(f.name);
        if (f.name === 'b.md') await new Promise(r => setTimeout(r, 0));
        return statuses[f.name[0]] ? Promise.reject(Object.assign(Error('auth'), { status: statuses[f.name[0]] })) : { id: f.name };
      },
      replaceDocument: async () => { throw Error('unexpected'); },
    };
    const summary = await executeBatchUpload(preview, { api });
    assert.equal(summary.fatalError?.status, expected);
    assert.equal(uploaded.includes('c.md'), false);
    assert.equal(preview.items[0].execState, 'failed');
    assert.equal(preview.items[1].execState, statuses.b ? 'failed' : 'succeeded');
    assert.equal(preview.items[2].execState, 'skipped');
  }
});
