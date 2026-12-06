import test from 'node:test';
import assert from 'node:assert/strict';
import { formatBytes, MAX_BATCH_FILES, MAX_ZIP_BYTES, preflightDocuments } from '../src/knowledge-api.js';

function stubFetch(t, handler) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  t.after(() => { globalThis.fetch = original; });
}

const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status,
  headers: { 'Content-Type': 'application/json' },
});

const item = (over = {}) => ({
  key: 'item-1',
  folder_path: ['2026制度'],
  filename: 'rule.md',
  digest: '1'.repeat(64),
  ...over,
});

test('导出批量上限常量并遵循预检请求/响应契约', async t => {
  assert.equal(MAX_BATCH_FILES, 200);
  assert.equal(MAX_ZIP_BYTES, 100 * 1024 * 1024);

  const calls = [];
  const expected = {
    existing_folders: [['2026制度']],
    matches: {
      'item-1': {
        status: 'duplicate',
        existing_document: { id: 'b'.repeat(32), name: '手册', filename: 'rule.md', folder_path: [], can_manage: true },
      },
      'item-2': {
        status: 'conflict',
        ambiguous: false,
        existing_document: { id: 'c'.repeat(32), name: '请假', filename: 'leave.md', folder_path: ['2026制度'], can_manage: false },
      },
      'item-3': { status: 'ok' },
    },
  };
  stubFetch(t, async (path, options) => {
    calls.push({ path, method: options.method, headers: options.headers, body: JSON.parse(options.body) });
    return json(expected);
  });

  const payload = {
    folder_id: 'a'.repeat(32),
    visibility: 'private',
    items: [item(), item({ key: 'item-2', filename: 'leave.md' }), item({ key: 'item-3', folder_path: [], filename: 'new.md' })],
  };
  const res = await preflightDocuments(payload);
  assert.equal(calls[0].path, '/api/knowledge/documents/preflight');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].headers['Content-Type'], 'application/json');
  assert.deepEqual(calls[0].body, payload);
  assert.deepEqual(res, expected);

  const maxItems = Array.from({ length: MAX_BATCH_FILES }, (_, i) => item({ key: `k-${i}`, folder_path: [] }));
  await preflightDocuments({ visibility: 'workspace', items: maxItems });
  assert.equal(calls[1].body.folder_id, null);
  assert.equal(calls[1].body.items.length, MAX_BATCH_FILES);
});

test('预检严格校验契约：禁止缺失/畸形参数被静默降级或扩大可见范围', async t => {
  let called = 0;
  stubFetch(t, async () => { called++; return json({ existing_folders: [], matches: {} }); });

  const invalidCases = [
    null,
    { items: [item()] },
    { visibility: '', items: [item()] },
    { visibility: '   ', items: [item()] },
    { folder_id: '', visibility: 'private', items: [item()] },
    { visibility: 'private', items: [] },
    { visibility: 'private', items: [item({ key: undefined })] },
    { visibility: 'private', items: [item({ key: '' })] },
    { visibility: 'private', items: [item({ filename: undefined })] },
    { visibility: 'private', items: [item({ digest: undefined })] },
    { visibility: 'private', items: [item({ folder_path: undefined })] },
    { visibility: 'private', items: [item({ folder_path: '2026制度/考勤' })] },
    { visibility: 'private', items: [item({ folder_path: [123] })] },
    { visibility: 'private', items: [item({ folder_path: [''] })] },
    { visibility: 'private', items: Array.from({ length: MAX_BATCH_FILES + 1 }, (_, i) => item({ key: `k-${i}` })) },
  ];

  for (const bad of invalidCases) {
    await assert.rejects(() => preflightDocuments(bad));
  }
  assert.equal(called, 0);
});

test('预检透传后端 HTTP 错误状态与消息', async t => {
  stubFetch(t, async () => json({ detail: '超过单批预检上限' }, 422));
  await assert.rejects(
    () => preflightDocuments({ visibility: 'workspace', items: [item()] }),
    err => err.status === 422 && err.message === '超过单批预检上限',
  );

  stubFetch(t, async () => new Response('Bad Gateway', { status: 502 }));
  await assert.rejects(
    () => preflightDocuments({ visibility: 'workspace', items: [item()] }),
    err => err.status === 502 && /502/.test(err.message),
  );
});

test('formatBytes 按字节/KB/MB 阈值格式化文件大小', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1023), '1023 B');
  assert.equal(formatBytes(1024), '1.0 KB');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(1024 * 1024), '1.00 MB');
  assert.equal(formatBytes(2.5 * 1024 * 1024), '2.50 MB');
});
