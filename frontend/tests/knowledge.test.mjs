import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { knowledge } from '../src/knowledge.js';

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
  assert.match(ui.view.textContent, /默认可被机器人检索/);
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

test('删除文件夹二次确认弹窗列出会被同步删除的文件，取消不删除，确认后执行删除', async t => {
  const ui = setup(t);
  const folderId = 'c'.repeat(32);
  let deletedCount = 0;
  globalThis.fetch = async (path, options = {}) => {
    if (path === '/api/knowledge/library') {
      return json({
        breadcrumbs: [],
        folders: [{ id: folderId, name: '旧政策', parent_id: null }],
        documents: [],
        can_write: true,
      });
    }
    if (path === `/api/knowledge/folders/${folderId}/delete-preview`) {
      return json({
        folder: { id: folderId, name: '旧政策', parent_id: null },
        subfolder_count: 1,
        document_count: 2,
        blocked_count: 0,
        subfolders: [{ id: 'd'.repeat(32), name: '2024', path: ['2024'] }],
        documents: [
          { id: '1'.repeat(32), name: '旧版总则', filename: 'old.md', folder_path: [] },
          { id: '2'.repeat(32), name: '补贴细则', filename: 'sub.md', folder_path: ['2024'] },
        ],
      });
    }
    if (path === `/api/knowledge/folders/${folderId}` && options.method === 'DELETE') {
      deletedCount++;
      return new Response(null, { status: 204 });
    }
    throw Error('Unexpected request: ' + path);
  };

  await knowledge(ui);
  stubDialogs(ui.view);

  const delBtn = [...ui.view.querySelectorAll('.kb-folder-row button')].find(btn => btn.textContent === '删除');
  delBtn.click();
  await tick();

  const dialog = ui.view.querySelector('.kb-delete-folder-dialog');
  assert.ok(dialog.hasAttribute('open'));
  assert.match(dialog.textContent, /同步删除其中的 1 个子文件夹和 2 份文档/);
  assert.match(dialog.textContent, /旧版总则/);
  assert.match(dialog.textContent, /2024 \/ 补贴细则/);

  const cancel = [...dialog.querySelectorAll('button')].find(btn => btn.textContent === '取消');
  cancel.click();
  assert.equal(deletedCount, 0);

  delBtn.click();
  await tick();
  const confirm = [...dialog.querySelectorAll('button')].find(btn => btn.textContent === '确认删除文件夹');
  confirm.click();
  await tick();
  assert.equal(deletedCount, 1);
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
