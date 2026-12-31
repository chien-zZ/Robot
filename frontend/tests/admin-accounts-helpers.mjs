import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';

const adminBundle = buildSync({
  entryPoints: [fileURLToPath(new URL('../src/app.js', import.meta.url))],
  bundle: true, format: 'esm', write: false,
}).outputFiles[0].text;
const adminHtml = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

export const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { 'Content-Type': 'application/json' },
});

export const tick = (ms = 25) => new Promise(resolve => setTimeout(resolve, ms));

export function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

export function stubDialogs(document) {
  for (const dialog of document.querySelectorAll('dialog')) {
    if (dialog.showModal) continue;
    dialog.showModal = () => dialog.setAttribute('open', '');
    dialog.close = () => {
      if (!dialog.hasAttribute('open')) return;
      dialog.removeAttribute('open');
      dialog.dispatchEvent(new document.defaultView.Event('close'));
    };
  }
}

export function mountAdmin(t, { url = 'http://127.0.0.1:8080/admin#users', fetchImpl, clipboard }) {
  const dom = new JSDOM(adminHtml, { url, runScripts: 'outside-only' });
  const { window } = dom;
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.scrollTo = () => {};
  if (clipboard) {
    Object.defineProperty(window.navigator, 'clipboard', { value: clipboard, configurable: true });
  }
  window.fetch = fetchImpl;
  window.__echoNavigate = () => {};
  window.eval('"use strict";\n' + adminBundle);
  t.after(() => dom.window.close());
  return { window, document: window.document };
}

export function setSelect(window, select, value) {
  select.value = value;
  select.dispatchEvent(new window.Event('change', { bubbles: true }));
}
