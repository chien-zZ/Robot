import test from 'node:test';
import assert from 'node:assert/strict';
import { knowledge } from '../src/knowledge.js';
import { getLibraryClipboard } from '../src/knowledge-selection.js';
import {
  clickBtn,
  clickWith,
  D1,
  D2,
  dispatchDrag,
  F1,
  F1_CHILD,
  F2,
  F3,
  json,
  makeDataTransfer,
  pressKey,
  sampleLibrary,
  setup,
  stubDialogs,
  tick,
  TOKEN_1,
  TOKEN_2,
} from './knowledge-explorer-helpers.mjs';

function createNavigationRaceFetch() {
  const resolvers = [];
  const handler = async (path, options = {}) => {
    if (path === '/api/knowledge/library') return json(sampleLibrary());
    if (path === `/api/knowledge/library?folder_id=${F2}`) {
      return json({ breadcrumbs: [{ id: F2, name: '财务规范' }], folders: [], documents: [], can_write: true });
    }
    if (path === `/api/knowledge/library?folder_id=${F3}`) {
      return json({
        breadcrumbs: [{ id: F3, name: '归档目录' }],
        folders: [],
        documents: [{ id: D2, name: '报销流程', filename: 'expense.md', folder_id: F3, visibility: 'workspace', can_manage: true }],
        can_write: true,
      });
    }
    if (path === '/api/knowledge/library/batch/move' && options.method === 'POST') {
      return new Promise(resolve => { resolvers.push(() => resolve(json({ moved_count: 1 }))); });
    }
    if (path.includes('/chunks/page')) return json({ chunks: [], next_cursor: null });
    throw Error('Unexpected: ' + path);
  };
  return { handler, resolvers };
}

function createMoveAndDragFetch(moveCalls) {
  return async (path, options = {}) => {
    if (path === '/api/knowledge/library') return json(sampleLibrary());
    if (path === `/api/knowledge/library?folder_id=${F2}`) {
      return json({
        breadcrumbs: [{ id: F2, name: '财务规范' }],
        folders: [],
        documents: [{ id: D2, name: '报销流程', filename: 'expense.md', folder_id: F2, visibility: 'workspace', can_manage: true }],
        can_write: true,
      });
    }
    if (path === '/api/knowledge/folders') {
      return json([
        { id: F1, name: '人事制度', parent_id: null },
        { id: F1_CHILD, name: '考勤细则', parent_id: F1 },
        { id: F2, name: '财务规范', parent_id: null },
      ]);
    }
    if (path === '/api/knowledge/library/batch/move') {
      const body = JSON.parse(options.body);
      moveCalls.push(body);
      return json({ moved_count: body.items.length });
    }
    if (path.includes('/chunks/page')) return json({ chunks: [], next_cursor: null });
    throw Error('Unexpected: ' + path);
  };
}

test('混合选择支持复选框、Ctrl 切换、Shift 跨类型范围选择、Ctrl+A 全选，并保持单击预览独立', async t => {
  const ui = setup(t);
  globalThis.fetch = async path => {
    if (path === '/api/knowledge/library') return json(sampleLibrary());
    if (path.includes('/chunks/page')) return json({ chunks: [], next_cursor: null });
    throw Error('Unexpected: ' + path);
  };

  await knowledge(ui);
  await tick();
  assert.equal(ui.view.querySelector('.kb-detail-head h2').textContent, '差旅标准');

  // Ctrl+Click folder F1 selects it without navigating
  clickWith(ui.view.querySelector(`.kb-folder-row[data-folder-id="${F1}"] .kb-row-main`), { ctrlKey: true });
  assert.equal(location.hash, '#knowledge');
  assert.equal(ui.view.querySelector('.kb-selection-bar').hidden, false);
  assert.match(ui.view.querySelector('.kb-selection-bar').textContent, /已选 1 项（1 个文件夹）/);

  // Shift+Click doc D1 selects F1, F2, D1 (contiguous across folders and documents)
  clickWith(ui.view.querySelector(`.kb-doc-row .kb-row-main[data-doc-id="${D1}"]`), { shiftKey: true });
  assert.match(ui.view.querySelector('.kb-selection-bar').textContent, /已选 3 项（2 个文件夹、1 份文档）/);

  // Plain click on D2 updates preview independently without clearing bulk selection
  clickWith(ui.view.querySelector(`.kb-doc-row .kb-row-main[data-doc-id="${D2}"]`));
  await tick();
  assert.equal(ui.view.querySelector('.kb-detail-head h2').textContent, '报销流程');
  assert.match(ui.view.querySelector('.kb-selection-bar').textContent, /已选 3 项/);

  // Ctrl+A in browser selects all 4 items
  const listWrap = ui.view.querySelector('.kb-list-wrap');
  listWrap.focus();
  pressKey(listWrap, { key: 'a', ctrlKey: true });
  assert.match(ui.view.querySelector('.kb-selection-bar').textContent, /已选 4 项（2 个文件夹、2 份文档）/);
  assert.equal(ui.view.querySelector('.kb-select-all').checked, true);

  // Filtering prunes hidden items from selection
  const search = ui.view.querySelector('.kb-toolbar input[type=search]');
  search.value = '报销';
  search.dispatchEvent(new ui.win.Event('input'));
  assert.match(ui.view.querySelector('.kb-selection-bar').textContent, /已选 1 项（1 份文档）/);
});

test('聚焦搜索框、右侧详情区或已打开弹窗时，知识库不拦截文本快捷键', async t => {
  const ui = setup(t);
  globalThis.fetch = async path => {
    if (path === '/api/knowledge/library') return json(sampleLibrary());
    if (path.includes('/chunks/page')) return json({ chunks: [], next_cursor: null });
    throw Error('Unexpected: ' + path);
  };

  await knowledge(ui);
  stubDialogs(ui.view);
  await tick();

  const search = ui.view.querySelector('.kb-toolbar input[type=search]');
  search.focus();
  pressKey(search, { key: 'a', ctrlKey: true });
  assert.equal(ui.view.querySelector('.kb-selection-bar').hidden, true);

  const detailHeading = ui.view.querySelector('.kb-detail-head h2');
  detailHeading.focus();
  pressKey(detailHeading, { key: 'a', ctrlKey: true });
  assert.equal(ui.view.querySelector('.kb-selection-bar').hidden, true);

  clickBtn(ui.pageActions, '新建文件夹');
  const openDialog = ui.view.querySelector('dialog[open]');
  assert.ok(openDialog);
  pressKey(openDialog.querySelector('input'), { key: 'a', ctrlKey: true });
  assert.equal(ui.view.querySelector('.kb-selection-bar').hidden, true);
});

test('跨目录 Ctrl+X / Ctrl+V 剪切粘贴仅生效一次，且支持取消与会话切换清空', async t => {
  const ui = setup(t);
  const moveCalls = [];
  globalThis.fetch = createMoveAndDragFetch(moveCalls);

  await knowledge(ui);
  await tick();
  ui.view.querySelector(`.kb-row[data-item-key="folder:${F1}"] .kb-row-check`).click();
  ui.view.querySelector(`.kb-row[data-item-key="document:${D1}"] .kb-row-check`).click();
  const listWrap = ui.view.querySelector('.kb-list-wrap');
  listWrap.focus();
  pressKey(listWrap, { key: 'x', ctrlKey: true });

  assert.equal(getLibraryClipboard().items.length, 2);
  assert.equal(ui.view.querySelector(`.kb-row[data-item-key="folder:${F1}"]`).dataset.cut, 'true');
  assert.equal(ui.view.querySelector('.kb-clipboard-bar').hidden, false);
  const pasteInRoot = [...ui.view.querySelectorAll('.kb-clipboard-bar button')].find(b => b.textContent === '粘贴到此处');
  assert.equal(pasteInRoot.disabled, true);

  ui.pageActions.replaceChildren();
  location.hash = `knowledge?folder=${F2}`;
  await knowledge(ui, new URLSearchParams(`folder=${F2}`));
  await tick();

  const pasteInF2 = [...ui.view.querySelectorAll('.kb-clipboard-bar button')].find(b => b.textContent === '粘贴到此处');
  assert.equal(pasteInF2.disabled, false);
  const f2Wrap = ui.view.querySelector('.kb-list-wrap');
  f2Wrap.focus();
  pressKey(f2Wrap, { key: 'v', ctrlKey: true });
  await tick();

  assert.equal(moveCalls.length, 1);
  assert.deepEqual(moveCalls[0], {
    items: [
      { kind: 'folder', id: F1, parent_id: null },
      { kind: 'document', id: D1, parent_id: null },
    ],
    target_folder_id: F2,
  });
  assert.equal(getLibraryClipboard(), null);

  // Second Ctrl+V sends nothing (paste once)
  pressKey(f2Wrap, { key: 'v', ctrlKey: true });
  await tick();
  assert.equal(moveCalls.length, 1);
});

test('粘贴请求完成前发生目录导航：成功后仍消费对应剪切项并同步隐藏新视图剪切栏，且不误清更新的剪切', async t => {
  const ui = setup(t);
  const { handler, resolvers } = createNavigationRaceFetch();
  globalThis.fetch = handler;

  let gen = 0;
  const openView = async query => {
    ui.pageActions.replaceChildren();
    const myGen = ++gen;
    await knowledge({ ...ui, fresh: () => gen === myGen }, query ? new URLSearchParams(query) : undefined);
    await tick();
  };

  // Case A: Cut D1 in root, start paste in F2, navigate to F3 before paste finishes -> consumes cut #1 & hides F3 bar
  await openView();
  ui.view.querySelector(`.kb-row[data-item-key="document:${D1}"] .kb-row-check`).click();
  clickBtn(ui.view.querySelector('.kb-selection-bar'), '剪切');
  assert.ok(getLibraryClipboard());

  await openView(`folder=${F2}`);
  clickBtn(ui.view.querySelector('.kb-clipboard-bar'), '粘贴到此处');
  await openView(`folder=${F3}`);
  assert.equal(ui.view.querySelector('.kb-clipboard-bar').hidden, false);

  resolvers[0]();
  await tick();
  assert.equal(getLibraryClipboard(), null);
  assert.equal(ui.view.querySelector('.kb-clipboard-bar').hidden, true);

  // Case B: Cut D1 in root, start paste #2 in F2, navigate to F3 and make a NEW cut (D2) -> paste #2 does not clear cut #2
  await openView();
  ui.view.querySelector(`.kb-row[data-item-key="document:${D1}"] .kb-row-check`).click();
  clickBtn(ui.view.querySelector('.kb-selection-bar'), '剪切');
  const cut1Id = getLibraryClipboard().id;

  await openView(`folder=${F2}`);
  clickBtn(ui.view.querySelector('.kb-clipboard-bar'), '粘贴到此处');
  await openView(`folder=${F3}`);
  ui.view.querySelector(`.kb-row[data-item-key="document:${D2}"] .kb-row-check`).click();
  clickBtn(ui.view.querySelector('.kb-selection-bar'), '剪切');
  const cut2Id = getLibraryClipboard().id;
  assert.notEqual(cut2Id, cut1Id);

  resolvers[1]();
  await tick();
  assert.equal(getLibraryClipboard()?.id, cut2Id);
  assert.equal(ui.view.querySelector('.kb-clipboard-bar').hidden, false);
});

test('批量移动弹窗使用自定义下拉禁用自身及子目录，拖拽支持移入文件夹和面包屑上级', async t => {
  const ui = setup(t);
  const moveCalls = [];
  globalThis.fetch = createMoveAndDragFetch(moveCalls);

  await knowledge(ui);
  stubDialogs(ui.view);
  await tick();

  ui.view.querySelector(`.kb-row[data-item-key="folder:${F1}"] .kb-row-check`).click();
  ui.view.querySelector(`.kb-row[data-item-key="document:${D1}"] .kb-row-check`).click();
  clickBtn(ui.view.querySelector('.kb-selection-bar'), '移动到…');
  await tick();

  const moveDialog = ui.view.querySelector('.kb-move-dialog');
  assert.ok(moveDialog.hasAttribute('open'));
  const nativeSelect = moveDialog.querySelector('select');
  assert.ok(nativeSelect.classList.contains('select-native'));
  assert.ok(moveDialog.querySelector('.select-trigger'));

  const opt = id => [...nativeSelect.options].find(o => o.value === id);
  assert.equal(opt(F1).disabled, true);
  assert.equal(opt(F1_CHILD).disabled, true);
  assert.equal(opt(F2).disabled, false);

  moveDialog.querySelector('.select-trigger').click();
  [...moveDialog.querySelectorAll('.select-option')].find(n => n.dataset.value === F2).click();
  moveDialog.querySelector('form').dispatchEvent(new ui.win.Event('submit', { cancelable: true }));
  await tick();
  assert.equal(moveCalls.length, 1);
  assert.equal(moveCalls[0].target_folder_id, F2);

  // Dragging F1 onto itself is ignored; onto F2 submits move
  const dt1 = makeDataTransfer();
  const f1Row = ui.view.querySelector(`.kb-folder-row[data-folder-id="${F1}"]`);
  const f2Row = ui.view.querySelector(`.kb-folder-row[data-folder-id="${F2}"]`);
  dispatchDrag(ui.win, f1Row, 'dragstart', dt1);
  dispatchDrag(ui.win, f1Row, 'drop', dt1);
  await tick();
  assert.equal(moveCalls.length, 1);

  dispatchDrag(ui.win, f2Row, 'drop', dt1);
  await tick();
  assert.equal(moveCalls.length, 2);
  assert.deepEqual(moveCalls[1], { items: [{ kind: 'folder', id: F1, parent_id: null }], target_folder_id: F2 });

  // Inside F2, drag D2 onto root breadcrumb
  ui.pageActions.replaceChildren();
  await knowledge(ui, new URLSearchParams(`folder=${F2}`));
  await tick();
  const dt2 = makeDataTransfer();
  dispatchDrag(ui.win, ui.view.querySelector(`.kb-row[data-item-key="document:${D2}"]`), 'dragstart', dt2);
  dispatchDrag(ui.win, [...ui.view.querySelectorAll('.kb-crumb')].find(b => b.textContent === '根目录'), 'drop', dt2);
  await tick();
  assert.equal(moveCalls.length, 3);
  assert.deepEqual(moveCalls[2], { items: [{ kind: 'document', id: D2, parent_id: F2 }], target_folder_id: null });
});

test('批量删除预览展示完整影响，409 快照变更拒绝旧令牌并要求重新预览确认', async t => {
  const ui = setup(t);
  let previewCount = 0;
  const deleteTokens = [];
  globalThis.fetch = async (path, options = {}) => {
    if (path === '/api/knowledge/library') return json(sampleLibrary());
    if (path === '/api/knowledge/library/batch/delete-preview') {
      previewCount++;
      return json({
        token: previewCount === 1 ? TOKEN_1 : TOKEN_2,
        folder_count: previewCount === 1 ? 1 : 2,
        document_count: 2,
        folders: [{ id: F1, name: '人事制度', parent_id: null, folder_path: [] }],
        documents: [
          { id: D1, name: '差旅标准', filename: 'travel.md', folder_id: null, folder_path: [] },
          { id: D2, name: '考勤办法', filename: 'att.md', folder_id: F1, folder_path: ['人事制度'] },
        ],
      });
    }
    if (path === '/api/knowledge/library/batch/delete') {
      const body = JSON.parse(options.body);
      deleteTokens.push(body.token);
      if (body.token === TOKEN_1) return json({ message: '待删除内容已变化，请重新预览并确认' }, 409);
      return json({ folder_count: 2, document_count: 2 });
    }
    if (path.includes('/chunks/page')) return json({ chunks: [], next_cursor: null });
    throw Error('Unexpected: ' + path);
  };

  await knowledge(ui);
  stubDialogs(ui.view);
  await tick();

  ui.view.querySelector(`.kb-row[data-item-key="folder:${F1}"] .kb-row-check`).click();
  ui.view.querySelector(`.kb-row[data-item-key="document:${D1}"] .kb-row-check`).click();
  clickBtn(ui.view.querySelector('.kb-selection-bar'), '删除');
  await tick();

  const dialog = ui.view.querySelector('.kb-batch-delete-dialog');
  assert.ok(dialog.hasAttribute('open'));
  assert.match(dialog.textContent, /1 个文件夹和 2 份文档/);
  assert.match(dialog.textContent, /人事制度 \/ 考勤办法/);

  const confirmBtn = clickBtn(dialog, '确认删除');
  await tick();
  assert.equal(dialog.hasAttribute('open'), true);
  assert.equal(confirmBtn.disabled, true);
  assert.match(dialog.textContent, /待删除内容已变化/);

  clickBtn(dialog, '重新获取删除预览');
  await tick();
  assert.equal(confirmBtn.disabled, false);
  assert.match(dialog.textContent, /2 个文件夹和 2 份文档/);

  confirmBtn.click();
  await tick();
  assert.deepEqual(deleteTokens, [TOKEN_1, TOKEN_2]);
  assert.equal(dialog.hasAttribute('open'), false);
  assert.equal(ui.reloads(), 1);
});

test('编辑文档弹窗复用自定义下拉、目录加载失败时保存重命名不提交 folder_id 且支持重试', async t => {
  const ui = setup(t);
  let failFolders = true;
  const patches = [];
  globalThis.fetch = async (path, options = {}) => {
    if (path === `/api/knowledge/library?folder_id=${F1}`) {
      return json({
        breadcrumbs: [{ id: F1, name: '人事制度' }],
        folders: [],
        documents: [{ id: D1, name: '旧名称', filename: 'travel.md', folder_id: F1, visibility: 'workspace', can_manage: true }],
        can_write: true,
      });
    }
    if (path === '/api/knowledge/folders') {
      if (failFolders) return json({ message: '目录服务暂不可用' }, 503);
      return json([{ id: F1, name: '人事制度', parent_id: null }, { id: F2, name: '财务规范', parent_id: null }]);
    }
    if (path === `/api/knowledge/documents/${D1}` && options.method === 'PATCH') {
      const body = JSON.parse(options.body);
      patches.push(body);
      return json({ id: D1, name: body.name || '旧名称', filename: 'travel.md', folder_id: body.folder_id === undefined ? F1 : body.folder_id });
    }
    if (path.includes('/chunks/page')) return json({ chunks: [], next_cursor: null });
    throw Error('Unexpected: ' + path);
  };

  await knowledge(ui, new URLSearchParams(`folder=${F1}`));
  stubDialogs(ui.view);
  await tick();

  clickBtn(ui.view.querySelector('.kb-detail-actions'), '重命名 / 移动');
  await tick();

  const dialog = ui.view.querySelector('dialog[open]');
  const nativeSelect = dialog.querySelector('select');
  assert.ok(nativeSelect.classList.contains('select-native'));
  assert.ok(dialog.querySelector('.select-trigger'));
  assert.equal(dialog.querySelector('.select-trigger').disabled, true);
  assert.match(dialog.textContent, /目录列表加载失败，仍可直接保存新名称/);

  dialog.querySelector('input[type=text]').value = '新差旅名称';
  dialog.querySelector('form').dispatchEvent(new ui.win.Event('submit', { cancelable: true }));
  await tick();
  assert.deepEqual(patches, [{ name: '新差旅名称' }]);
  assert.equal(Object.hasOwn(patches[0], 'folder_id'), false);

  clickBtn(ui.view.querySelector('.kb-detail-actions'), '重命名 / 移动');
  await tick();
  failFolders = false;
  clickBtn(dialog, '重试加载目录');
  await tick();
  assert.equal(dialog.querySelector('.select-trigger').disabled, false);
  assert.equal(nativeSelect.value, F1);
});

test('知识库完整覆盖加载态、403 无权、404 缺失、503 错误重试及只读权限隐藏写入口', async t => {
  const ui = setup(t);
  let resolveInitial;
  globalThis.fetch = async () => new Promise(resolve => { resolveInitial = resolve; });

  const pending = knowledge(ui);
  assert.match(ui.view.textContent, /正在加载知识库目录与文档/);
  assert.equal(ui.view.querySelector('.kb-state-panel').getAttribute('aria-busy'), 'true');
  resolveInitial(json(sampleLibrary({ can_write: false })));
  await pending;
  await tick();

  assert.equal(ui.view.querySelectorAll('.kb-row-check').length, 0);
  assert.equal(ui.view.querySelectorAll('.kb-select-all').length, 0);
  assert.equal(ui.pageActions.querySelectorAll('button').length, 0);
  assert.equal(ui.view.querySelector('.kb-row').draggable, false);

  globalThis.fetch = async () => json({ message: '需要知识库权限' }, 403);
  await knowledge(ui);
  assert.match(ui.view.textContent, /无权访问知识库/);
  assert.equal(ui.failures.at(-1)?.status, 403);

  globalThis.fetch = async () => json({ message: '知识库暂不可用' }, 503);
  await knowledge(ui);
  assert.match(ui.view.textContent, /无法加载知识库/);
  clickBtn(ui.view, '重试');
  assert.equal(ui.reloads(), 1);

  globalThis.fetch = async () => json({ message: '文件夹不存在或已被删除' }, 404);
  await knowledge(ui, new URLSearchParams(`folder=${F1}`));
  assert.match(ui.view.textContent, /目录不存在或已被删除/);
  assert.ok([...ui.view.querySelectorAll('button')].some(b => b.textContent === '返回根目录'));
});
