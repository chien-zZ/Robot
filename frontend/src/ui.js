import { requestJson } from './http.js';
import { icon } from './select.js';

const REFRESH_ICON_PATH = 'M13.25 8a5.25 5.25 0 1 1-1.3-3.45M13.25 2.75v2.5h-2.5';

export function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function button(text, click, className = 'secondary') {
  const node = element('button', text, className);
  node.type = 'button';
  node.addEventListener('click', click);
  return node;
}

export function renderRefreshLabel(node) {
  node.replaceChildren(icon(REFRESH_ICON_PATH, 'page-refresh-icon', 15), element('span', '刷新', 'page-refresh-label'));
}

export function refreshButton(click, { className = 'quiet', busy = false, describedBy = '' } = {}) {
  const cls = [className, 'page-refresh-btn'].filter(Boolean).join(' ');
  const node = button('', click, cls);
  renderRefreshLabel(node);
  if (busy) node.setAttribute('aria-busy', 'true');
  if (describedBy) node.setAttribute('aria-describedby', describedBy);
  return node;
}

export function scrollRegion(label, className = '') {
  const node = element('div', null, ['bounded-scroll', className].filter(Boolean).join(' '));
  node.tabIndex = 0;
  node.setAttribute('role', 'region');
  node.setAttribute('aria-label', label);
  return node;
}

export function api(path, body) {
  const options = body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  };
  return requestJson('/api/' + path, options);
}
