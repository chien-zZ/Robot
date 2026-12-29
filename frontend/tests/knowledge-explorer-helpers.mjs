import { JSDOM } from 'jsdom';
import { clearLibraryClipboard } from '../src/knowledge-selection.js';

export const F1 = '1'.repeat(32);
export const F2 = '2'.repeat(32);
export const F1_CHILD = '3'.repeat(32);
export const F3 = '4'.repeat(32);
export const D1 = 'a'.repeat(32);
export const D2 = 'b'.repeat(32);
export const TOKEN_1 = 'e'.repeat(64);
export const TOKEN_2 = 'f'.repeat(64);

export function setup(t, url = 'http://localhost/#knowledge') {
  clearLibraryClipboard();
  const dom = new JSDOM(
    '<span id="context-actions"></span><p id="notice"></p><main class="console"><div id="view"></div></main>',
    { url },
  );
  const original = globalThis.fetch;
  globalThis.document = dom.window.document;
  globalThis.location = dom.window.location;
  t.after(() => {
    clearLibraryClipboard();
    globalThis.fetch = original;
    dom.window.close();
    delete globalThis.document;
    delete globalThis.location;
  });
  let reloads = 0;
  const failures = [];
  return {
    win: dom.window,
    view: document.querySelector('#view'),
    pageActions: document.querySelector('#context-actions'),
    notice: document.querySelector('#notice'),
    fresh: () => true,
    reload: async () => { reloads++; },
    reloads: () => reloads,
    failures,
    fail(err) { failures.push(err); },
  };
}

export function stubDialogs(root) {
  for (const dialog of root.querySelectorAll('dialog')) {
    dialog.showModal = () => dialog.setAttribute('open', '');
    dialog.close = () => {
      if (!dialog.hasAttribute('open')) return;
      dialog.removeAttribute('open');
      dialog.dispatchEvent(new document.defaultView.Event('close'));
    };
  }
}

export const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status,
  headers: { 'Content-Type': 'application/json' },
});

export const tick = () => new Promise(resolve => setTimeout(resolve, 10));

export function sampleLibrary(overrides = {}) {
  return {
    breadcrumbs: [],
    folders: [
      { id: F1, name: '人事制度', parent_id: null },
      { id: F2, name: '财务规范', parent_id: null },
    ],
    documents: [
      { id: D1, name: '差旅标准', filename: 'travel.md', folder_id: null, visibility: 'workspace', can_manage: true },
      { id: D2, name: '报销流程', filename: 'expense.md', folder_id: null, visibility: 'workspace', can_manage: true },
    ],
    can_write: true,
    ...overrides,
  };
}

export function clickWith(node, init = {}) {
  node.dispatchEvent(new document.defaultView.MouseEvent('click', { bubbles: true, cancelable: true, ...init }));
}

export function pressKey(target, init) {
  target.dispatchEvent(new document.defaultView.KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
}

export function clickBtn(root, text) {
  const btn = [...root.querySelectorAll('button')].find(b => b.textContent === text);
  if (!btn) throw Error(`Button not found: ${text}`);
  btn.click();
  return btn;
}

export function makeDataTransfer() {
  const store = new Map();
  return {
    effectAllowed: '',
    dropEffect: '',
    setData: (k, v) => store.set(k, v),
    getData: k => store.get(k) || '',
  };
}

export function dispatchDrag(win, target, type, dataTransfer) {
  const ev = new win.Event(type, { bubbles: true, cancelable: true });
  ev.dataTransfer = dataTransfer;
  target.dispatchEvent(ev);
}
