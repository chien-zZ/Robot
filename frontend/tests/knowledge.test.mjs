import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { knowledge } from '../src/knowledge.js';
import { classifyBatchOutcome } from '../src/knowledge-batch-dialog.js';

function setup(t) {
  const dom = new JSDOM('<span id="context-actions"></span><p id="notice"></p><div id="view"></div>', { url: 'http://localhost/#knowledge' });
  const original = globalThis.fetch;
  globalThis.document = dom.window.document;
  globalThis.location = dom.window.location;
  t.after(() => {
    globalThis.fetch = original;
    dom.window.close();
    delete globalThis.document;
    delete globalThis.location;
  });
  let reloads = 0;
  return {
    view: document.querySelector('#view'),
    pageActions: document.querySelector('#context-actions'),
    fresh: () => true,
    reload: async () => { reloads++; },
    reloads: () => reloads,
    fail() {},
  };
}

function stubDialogs(root) {
  for (const dialog of root.querySelectorAll('dialog')) {
    dialog.showModal = () => dialog.setAttribute('open', '');
    dialog.close = () => {
      if (!dialog.hasAttribute('open')) return;
      dialog.removeAttribute('open');
      dialog.dispatchEvent(new document.defaultView.Event('close'));
    };
  }
}

const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status,
  headers: { 'Content-Type': 'application/json' },
});
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
async function waitFor(check, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) throw Error('waitFor timed out');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

test('知识库展示文件夹与文档、支持分片分页预览和本地筛选', async t => {
  const ui = setup(t);
  const folderId = 'a'.repeat(32);
  const docId = 'b'.repeat(32);
  globalThis.fetch = async path => {
    if (path === '/api/knowledge/library') {
      return json({
        breadcrumbs: [],
        folders: [{ id: folderId, name: '人事制度', parent_id: null }],
        documents: [{
          id: docId,
          name: '报销规范',
          filename: 'reimbursement.md',
          folder_id: null,
          visibility: 'workspace',
          can_manage: true,
        }],
        can_write: true,
      });
    }
    if (path === `/api/knowledge/documents/${docId}/chunks/page`) {
      return json({
        chunks: [{ ordinal: 1, line_start: 1, line_end: 8, text: '差旅费须在返回后七日内提交。', section_path: ['总则', '时限'] }],
        next_cursor: `${docId}.1`,
      });
    }
    if (path === `/api/knowledge/documents/${docId}/chunks/page?cursor=${docId}.1`) {
      return json({
        chunks: [{ ordinal: 2, line_start: 9, line_end: 15, text: '住宿标准按城市级别执行。', section_path: ['标准'] }],
        next_cursor: null,
      });
    }
    throw Error('Unexpected path: ' + path);
  };

  await knowledge(ui);
  await tick();

  assert.match(ui.view.textContent, /人事制度/);
  assert.match(ui.view.textContent, /报销规范/);
  assert.match(ui.view.textContent, /默认可在对话中检索/);
  assert.match(ui.view.textContent, /差旅费须在返回后七日内提交/);
  assert.match(ui.view.textContent, /总则 › 时限/);

  const more = [...ui.view.querySelectorAll('button')].find(btn => btn.textContent === '加载更多片段');
  assert.ok(more);
  more.click();
  await tick();
  assert.match(ui.view.textContent, /住宿标准按城市级别执行/);

  const filter = ui.view.querySelector('input[type=search]');
  filter.value = '不存在的词';
  filter.dispatchEvent(new document.defaultView.Event('input'));
  assert.match(ui.view.textContent, /没有匹配的文件夹或文档/);
});

test('删除文件夹二次确认弹窗走批量快照预览与令牌确认，取消不删除、409 拒绝旧快照、刷新预览后执行删除', async t => {
  const ui = setup(t);
  const folderId = 'c'.repeat(32);
  const token1 = 'a'.repeat(64);
  const token2 = 'b'.repeat(64);
  let previewSeq = 0;
  const deleteAttempts = [];
  globalThis.fetch = async (path, options = {}) => {
    if (path === '/api/knowledge/library') {
      return json({
        breadcrumbs: [],
        folders: [{ id: folderId, name: '旧政策', parent_id: null }],
        documents: [],
        can_write: true,
      });
    }
    if (path === '/api/knowledge/library/batch/delete-preview' && options.method === 'POST') {
      previewSeq++;
      return json({
        token: previewSeq <= 2 ? token1 : token2,
        folder_count: 2,
        document_count: 2,
        folders: [
          { id: folderId, name: '旧政策', parent_id: null, folder_path: [] },
          { id: 'd'.repeat(32), name: '2024', parent_id: folderId, folder_path: ['旧政策'] },
        ],
        documents: [
          { id: '1'.repeat(32), name: '旧版总则', filename: 'old.md', folder_id: folderId, folder_path: ['旧政策'] },
          { id: '2'.repeat(32), name: '补贴细则', filename: 'sub.md', folder_id: 'd'.repeat(32), folder_path: ['旧政策', '2024'] },
        ],
      });
    }
    if (path === '/api/knowledge/library/batch/delete' && options.method === 'POST') {
      const body = JSON.parse(options.body);
      deleteAttempts.push(body);
      if (body.token === token1) {
        return json({ message: '待删除内容已变化，请重新预览并确认' }, 409);
      }
      return json({ folder_count: 2, document_count: 2 });
    }
    throw Error('Unexpected request: ' + path);
  };

  await knowledge(ui);
  stubDialogs(ui.view);

  const delBtn = [...ui.view.querySelectorAll('.kb-folder-row button')].find(btn => btn.textContent === '删除');
  delBtn.click();
  await tick();

  const dialog = ui.view.querySelector('.kb-batch-delete-dialog');
  assert.ok(dialog.hasAttribute('open'));
  assert.match(dialog.textContent, /删除文件夹「旧政策」？/);
  assert.match(dialog.textContent, /永久删除 2 个文件夹和 2 份文档/);
  assert.match(dialog.textContent, /旧政策 \/ 旧版总则/);
  assert.match(dialog.textContent, /旧政策 \/ 2024 \/ 补贴细则/);

  const cancel = [...dialog.querySelectorAll('button')].find(btn => btn.textContent === '取消');
  cancel.click();
  assert.equal(deleteAttempts.length, 0);

  delBtn.click();
  await tick();
  const confirm = [...dialog.querySelectorAll('button')].find(btn => btn.textContent === '确认删除');
  confirm.click();
  await tick();
  // Stale preview token1 rejected with 409; confirm disabled until fresh preview
  assert.equal(dialog.hasAttribute('open'), true);
  assert.equal(confirm.disabled, true);
  assert.match(dialog.textContent, /待删除内容已变化/);

  const refreshPreview = [...dialog.querySelectorAll('button')].find(btn => btn.textContent === '重新获取删除预览');
  refreshPreview.click();
  await tick();
  assert.equal(confirm.disabled, false);

  confirm.click();
  await tick();
  assert.equal(deleteAttempts.length, 2);
  assert.equal(deleteAttempts[0].token, token1);
  assert.equal(deleteAttempts[1].token, token2);
  assert.equal(ui.reloads(), 1);
});

test('重命名文件夹调用 PATCH，空目录展示新建与上传引导', async t => {
  const ui = setup(t);
  const folderId = 'e'.repeat(32);
  let patchedName = '';
  globalThis.fetch = async (path, options = {}) => {
    if (path === '/api/knowledge/library') {
      return json({
        breadcrumbs: [],
        folders: [{ id: folderId, name: '草稿箱', parent_id: null }],
        documents: [],
        can_write: true,
      });
    }
    if (path === `/api/knowledge/folders/${folderId}` && options.method === 'PATCH') {
      patchedName = JSON.parse(options.body).name;
      return json({ id: folderId, name: patchedName, parent_id: null });
    }
    throw Error('Unexpected request: ' + path);
  };

  await knowledge(ui);
  stubDialogs(ui.view);
  const renameBtn = [...ui.view.querySelectorAll('.kb-folder-row button')].find(btn => btn.textContent === '重命名');
  renameBtn.click();
  const dialog = ui.view.querySelector('dialog[open]');
  const input = dialog.querySelector('input');
  input.value = '正式制度';
  dialog.querySelector('form').dispatchEvent(new document.defaultView.Event('submit', { cancelable: true }));
  await tick();
  assert.equal(patchedName, '正式制度');
});

test('批量导入预览支持预检重试、403 清空旧结果且零写入，保留单文件上传', async t => {
  const ui = setup(t);
  const calls = [];
  let mode = 'retry';
  globalThis.fetch = async (path, options = {}) => {
    calls.push({ path, method: options.method || 'GET' });
    if (path.startsWith('/api/knowledge/library')) {
      return json({ breadcrumbs: [{ id: 'f'.repeat(32), name: '制度' }], folders: [], documents: [], can_write: true });
    }
    if (path === '/api/knowledge/documents/preflight') {
      if (mode === 'retry') {
        mode = 'ok';
        return json({ detail: '预检服务暂不可用' }, 503);
      }
      if (mode === '403') return json({ detail: 'Forbidden' }, 403);
      const { items } = JSON.parse(options.body);
      return json({
        existing_folders: [],
        matches: {
          [items[0].key]: { status: 'duplicate', existing_document: { name: '老制度', filename: 'a.md', folder_path: ['归档'] } },
          [items[1].key]: { status: 'conflict', ambiguous: false, existing_document: { name: 'b.md', filename: 'b.md', can_manage: true } },
        },
      });
    }
    throw Error('Unexpected request: ' + path);
  };
  await knowledge(ui, new URLSearchParams('folder=' + 'f'.repeat(32)));
  stubDialogs(ui.view);
  [...ui.pageActions.querySelectorAll('button')].find(b => b.textContent === '批量导入').click();
  const dialog = ui.view.querySelector('.kb-batch-dialog');
  const emptyEntry = { isFile: false, isDirectory: true, name: '空目录', createReader: () => ({ readEntries: cb => cb([]) }) };
  const files = ['a.md', 'b.md'].map(n => ({ isFile: true, isDirectory: false, name: n, file: cb => cb(new File([n], n)) }));
  const drop = entries => {
    const ev = new document.defaultView.Event('drop', { cancelable: true });
    ev.dataTransfer = { items: entries.map(entry => ({ kind: 'file', webkitGetAsEntry: () => entry })) };
    dialog.querySelector('.kb-dropzone').dispatchEvent(ev);
  };
  drop([emptyEntry, ...files]);
  await waitFor(() => /预检服务暂不可用/.test(dialog.textContent));
  assert.match(dialog.textContent, /预检服务暂不可用/);
  assert.equal(dialog.querySelectorAll('.kb-tree-head').length, 0);
  [...dialog.querySelectorAll('button')].find(b => b.textContent === '重试预检').click();
  await waitFor(() => /新建 · 空目录/.test(dialog.textContent));
  assert.match(dialog.textContent, /新建 · 空目录/);
  assert.match(dialog.textContent, /已存在于：归档 \/ a\.md（老制度）/);
  assert.equal(dialog.querySelectorAll('input[type=checkbox]')[0].checked, false);
  mode = '403';
  drop([files[0]]);
  await waitFor(() => /无权执行知识库批量预检/.test(dialog.textContent));
  assert.match(dialog.textContent, /无权执行知识库批量预检/);
  assert.equal(dialog.querySelectorAll('.kb-tree-head').length, 0);
  [...dialog.querySelectorAll('button')].find(b => b.textContent === '关闭').click();
  assert.ok(calls.every(c => c.path.startsWith('/api/knowledge/library') || c.path === '/api/knowledge/documents/preflight'));
  assert.ok([...ui.pageActions.querySelectorAll('button')].some(b => b.textContent === '上传文档'));
});

test('批量导入弹窗支持停止剩余、仅重试失败项并区分状态，403/401 会话失效停止派发', async t => {
  const ui = setup(t);
  let failedErr = null;
  ui.fail = err => { failedErr = err; };
  const btn = (root, text) => [...root.querySelectorAll('button')].find(b => b.textContent === text);
  let resolveA, rejectB, failB = true, authStatus = 0;
  const uploaded = [];
  globalThis.fetch = async (path, options = {}) => {
    if (path === '/api/knowledge/library') return json({ breadcrumbs: [], folders: [], documents: [], can_write: true });
    if (path === '/api/knowledge/documents/preflight') {
      const { items } = JSON.parse(options.body);
      return json({ existing_folders: [], matches: Object.fromEntries(items.map(i => [i.key, { status: 'ok' }])) });
    }
    if (path.startsWith('/api/knowledge/documents?')) {
      const name = new URLSearchParams(path.split('?')[1]).get('filename');
      uploaded.push(name);
      if (authStatus) return json({ detail: 'auth' }, authStatus);
      if (name === 'a.md') return new Promise(r => { resolveA = () => r(json({ id: '1'.repeat(32) }, 201)); });
      if (name === 'b.md' && failB) return new Promise((_, rej) => { rejectB = () => rej(Object.assign(Error('上传超时'), { status: 503 })); });
      return json({ id: '2'.repeat(32) }, 201);
    }
    throw Error('Unexpected: ' + path);
  };
  await knowledge(ui);
  stubDialogs(ui.view);
  btn(ui.pageActions, '批量导入').click();
  const dialog = ui.view.querySelector('.kb-batch-dialog');
  const dropNames = names => {
    const ev = new document.defaultView.Event('drop', { cancelable: true });
    ev.dataTransfer = { files: names.map(n => new File([n], n)) };
    dialog.querySelector('.kb-dropzone').dispatchEvent(ev);
  };
  dropNames(['a.md', 'b.md', 'c.md']);
  await waitFor(() => !btn(dialog, '确认导入').disabled);
  btn(dialog, '确认导入').click();
  await waitFor(() => !btn(dialog, '停止剩余').hidden && Boolean(resolveA) && Boolean(rejectB));
  const stopBtn = btn(dialog, '停止剩余');
  assert.equal(stopBtn.hidden, false);
  stopBtn.click();
  assert.equal(stopBtn.disabled, true);
  resolveA();
  rejectB();
  await waitFor(() => dialog.querySelector('.kb-batch-summary').textContent.startsWith('批量结果：'));
  assert.deepEqual(uploaded, ['a.md', 'b.md']);
  assert.match(dialog.querySelector('.kb-batch-summary').textContent, /成功 1 · 跳过 0 · 失败 1 · 已取消 1/);
  assert.match(dialog.querySelector('.kb-tree-note-error').textContent, /上传超时/);
  assert.deepEqual([...dialog.querySelectorAll('.kb-tree-head .tag')].map(n => n.textContent), ['已导入', '导入失败', '已取消']);

  failB = false;
  uploaded.length = 0;
  btn(dialog, '重试失败项').click();
  await waitFor(() => dialog.querySelector('.kb-batch-summary').textContent.startsWith('批量结果：'));
  assert.deepEqual(uploaded, ['b.md']);
  assert.equal(btn(dialog, '重试失败项').hidden, true);
  assert.deepEqual([...dialog.querySelectorAll('.kb-tree-head .tag')].map(n => n.textContent), ['已导入', '已导入', '已取消']);
  btn(dialog, '完成').click();
  assert.equal(ui.reloads(), 1);

  for (const status of [403, 401]) {
    authStatus = status;
    uploaded.length = 0;
    btn(ui.pageActions, '批量导入').click();
    dropNames(['a.md', 'b.md', 'c.md']);
    await waitFor(() => !btn(dialog, '确认导入').disabled);
    btn(dialog, '确认导入').click();
    if (status === 403) {
      await waitFor(() => /无权执行/.test(dialog.querySelector('[role=alert]').textContent));
      assert.equal(uploaded.includes('c.md'), false);
      assert.match(dialog.querySelector('[role=alert]').textContent, /无权执行/);
      assert.equal(btn(dialog, '重试失败项').hidden, true);
      btn(dialog, '关闭').click();
    } else {
      await waitFor(() => !dialog.hasAttribute('open'));
      assert.equal(uploaded.includes('c.md'), false);
      assert.equal(dialog.hasAttribute('open'), false);
      assert.equal(failedErr?.status, 401);
    }
  }
});

test('知识库目录/文档列表与解析片段预览均使用可聚焦有界滚动区，切文档与翻页保留滚动位置', async t => {
  const ui = setup(t);
  const docs = Array.from({ length: 40 }, (_, i) => ({
    id: `${String(i + 1).padStart(32, '0')}`,
    name: `制度文档 ${i + 1}`,
    filename: `policy-${i + 1}.md`,
    folder_id: null,
    visibility: 'workspace',
    can_manage: true,
  }));
  let failChunkPage2Once = true;
  globalThis.fetch = async path => {
    if (path === '/api/knowledge/library') {
      return json({
        breadcrumbs: [],
        folders: Array.from({ length: 12 }, (_, i) => ({ id: `f${String(i + 1).padStart(31, '0')}`, name: `目录 ${i + 1}`, parent_id: null })),
        documents: docs,
        can_write: true,
      });
    }
    if (path.endsWith('/chunks/page')) {
      return json({
        chunks: Array.from({ length: 8 }, (_, i) => ({ ordinal: i + 1, line_start: i * 10 + 1, line_end: (i + 1) * 10, text: `片段 ${i + 1}` })),
        next_cursor: 'c2',
      });
    }
    if (path.includes('cursor=c2')) {
      if (failChunkPage2Once) {
        failChunkPage2Once = false;
        return json({ detail: '分片读取超时' }, 503);
      }
      return json({
        chunks: Array.from({ length: 5 }, (_, i) => ({ ordinal: 9 + i, line_start: 81 + i * 10, line_end: 90 + i * 10, text: `片段 ${9 + i}` })),
        next_cursor: null,
      });
    }
    throw Error('Unexpected path: ' + path);
  };

  await knowledge(ui);
  await tick();

  const listWrap = ui.view.querySelector('.kb-list-wrap');
  const chunksScroll = ui.view.querySelector('.kb-chunks-scroll');
  assert.ok(listWrap.classList.contains('bounded-scroll'));
  assert.equal(listWrap.getAttribute('role'), 'region');
  assert.equal(listWrap.tabIndex, 0);
  assert.equal(listWrap.contains(ui.view.querySelector('.kb-toolbar')), false);

  assert.ok(chunksScroll.classList.contains('bounded-scroll'));
  assert.equal(chunksScroll.getAttribute('role'), 'region');
  assert.equal(chunksScroll.tabIndex, 0);
  assert.equal(chunksScroll.contains(ui.view.querySelector('.kb-detail-actions')), false);

  // Selecting a document near the bottom preserves listWrap.scrollTop
  listWrap.scrollTop = 920;
  const doc35Btn = ui.view.querySelector(`.kb-doc-row .kb-row-main[data-doc-id="${docs[34].id}"]`);
  doc35Btn.click();
  await tick();
  assert.equal(listWrap.scrollTop, 920);
  assert.equal(doc35Btn.getAttribute('aria-pressed'), 'true');
  assert.equal(ui.view.querySelector('.kb-detail-head h2').textContent, '制度文档 35');

  // Chunk pagination error and retry preserve chunksScroll.scrollTop
  const doc35Chunks = ui.view.querySelector('.kb-chunks-scroll');
  doc35Chunks.scrollTop = 360;
  const moreBtn = [...doc35Chunks.querySelectorAll('button')].find(b => b.textContent === '加载更多片段');
  moreBtn.focus();
  moreBtn.click();
  await tick();
  assert.equal(doc35Chunks.scrollTop, 360);
  assert.match(doc35Chunks.textContent, /分片读取超时/);
  assert.equal(document.activeElement, doc35Chunks);

  const retryBtn = [...doc35Chunks.querySelectorAll('button')].find(b => b.textContent === '重试加载片段');
  retryBtn.click();
  await tick();
  assert.equal(doc35Chunks.scrollTop, 360);
  assert.equal(doc35Chunks.querySelectorAll('.kb-chunk').length, 13);

  // Filtering resets listWrap.scrollTop to 0
  const search = ui.view.querySelector('.kb-toolbar input[type=search]');
  search.value = '制度文档 35';
  search.dispatchEvent(new document.defaultView.Event('input'));
  assert.equal(listWrap.scrollTop, 0);
});

test('批量导入结果按结构化计数区分成功、跳过、中断/部分失败与全失败，关闭刷新后不以红色错误展示成功提示', async t => {
  assert.equal(classifyBatchOutcome({ succeeded: 6, replaced: 0, deduplicated: 0, createdDirs: 0, skipped: 0, failed: 0, failedDirs: 0, cancelled: 0, cancelledDirs: 0 }, false).tone, 'success');
  assert.equal(classifyBatchOutcome({ succeeded: 2, replaced: 0, deduplicated: 0, createdDirs: 0, skipped: 1, failed: 0, failedDirs: 0, cancelled: 0, cancelledDirs: 0 }, false).tone, 'info');
  assert.equal(classifyBatchOutcome({ succeeded: 0, replaced: 0, deduplicated: 0, createdDirs: 0, skipped: 3, failed: 0, failedDirs: 0, cancelled: 0, cancelledDirs: 0 }, false).tone, 'info');
  assert.equal(classifyBatchOutcome({ succeeded: 1, replaced: 0, deduplicated: 0, createdDirs: 0, skipped: 0, failed: 0, failedDirs: 0, cancelled: 2, cancelledDirs: 0 }, true).tone, 'warning');
  assert.equal(classifyBatchOutcome({ succeeded: 1, replaced: 0, deduplicated: 0, createdDirs: 0, skipped: 0, failed: 1, failedDirs: 0, cancelled: 0, cancelledDirs: 0 }, false).tone, 'warning');
  assert.equal(classifyBatchOutcome({ succeeded: 0, replaced: 0, deduplicated: 0, createdDirs: 0, skipped: 0, failed: 2, failedDirs: 0, cancelled: 0, cancelledDirs: 0 }, false).tone, 'error');
  assert.equal(classifyBatchOutcome({ succeeded: 1, replaced: 0, deduplicated: 0, createdDirs: 0, skipped: 0, failed: 1, failedDirs: 0, cancelled: 0, cancelledDirs: 0, fatalError: { status: 403 } }, false).tone, 'error');

  const appCss = readFileSync(new URL('../src/app.css', import.meta.url), 'utf8');
  assert.match(appCss, /#notice\[data-tone="success"\]:not\(:empty\)/);
  assert.match(appCss, /--success-soft/);
  assert.match(appCss, /#notice\[data-tone="warning"\]:not\(:empty\)/);
  assert.match(appCss, /#notice\[data-tone="info"\]:not\(:empty\)/);

  const ui = setup(t);
  let mode = 'all_ok';
  globalThis.fetch = async (path, options = {}) => {
    if (path === '/api/knowledge/library') return json({ breadcrumbs: [], folders: [], documents: [], can_write: true });
    if (path === '/api/knowledge/documents/preflight') {
      const { items } = JSON.parse(options.body);
      if (mode === 'with_skip') {
        return json({
          existing_folders: [],
          matches: Object.fromEntries(items.map(i => [
            i.key,
            i.filename === 'dup.md'
              ? { status: 'duplicate', existing_document: { filename: 'dup.md', folder_path: [] } }
              : { status: 'ok' },
          ])),
        });
      }
      return json({ existing_folders: [], matches: Object.fromEntries(items.map(i => [i.key, { status: 'ok' }])) });
    }
    if (path.startsWith('/api/knowledge/documents?')) {
      const name = new URLSearchParams(path.split('?')[1]).get('filename');
      if (mode === 'all_fail') return json({ detail: '写入失败' }, 503);
      if (mode === 'partial_fail' && name === 'b.md') return json({ detail: '单文件失败' }, 503);
      return json({ id: '9'.repeat(32) }, 201);
    }
    throw Error('Unexpected: ' + path);
  };

  await knowledge(ui);
  stubDialogs(ui.view);
  const btn = (root, text) => [...root.querySelectorAll('button')].find(b => b.textContent === text);
  const dialog = ui.view.querySelector('.kb-batch-dialog');
  const dropNames = names => {
    const ev = new document.defaultView.Event('drop', { cancelable: true });
    ev.dataTransfer = { files: names.map(n => new File([n + '-body'], n)) };
    dialog.querySelector('.kb-dropzone').dispatchEvent(ev);
  };

  const runBatch = async names => {
    btn(ui.pageActions, '批量导入').click();
    dropNames(names);
    await waitFor(() => !btn(dialog, '确认导入').disabled);
    btn(dialog, '确认导入').click();
    await waitFor(() => dialog.querySelector('.kb-batch-summary').textContent.startsWith('批量结果：'));
  };

  // Full success -> dialog & post-close #notice have data-tone="success"
  await runBatch(['a.md', 'b.md']);
  assert.equal(dialog.querySelector('.kb-batch-summary').dataset.tone, 'success');
  btn(dialog, '完成').click();
  await tick();
  assert.equal(document.querySelector('#notice').dataset.tone, 'success');
  assert.match(document.querySelector('#notice').textContent, /成功 2 · 跳过 0 · 失败 0/);

  // Success with skip -> data-tone="info"
  mode = 'with_skip';
  await runBatch(['new.md', 'dup.md']);
  assert.equal(dialog.querySelector('.kb-batch-summary').dataset.tone, 'info');
  btn(dialog, '完成').click();
  await tick();
  assert.equal(document.querySelector('#notice').dataset.tone, 'info');

  // Partial failure -> data-tone="warning"
  mode = 'partial_fail';
  await runBatch(['a.md', 'b.md']);
  assert.equal(dialog.querySelector('.kb-batch-summary').dataset.tone, 'warning');
  btn(dialog, '完成').click();
  await tick();
  assert.equal(document.querySelector('#notice').dataset.tone, 'warning');

  // Total failure -> data-tone="error" inside dialog
  mode = 'all_fail';
  await runBatch(['x.md']);
  assert.equal(dialog.querySelector('.kb-batch-summary').dataset.tone, 'error');
  btn(dialog, '关闭').click();
});
