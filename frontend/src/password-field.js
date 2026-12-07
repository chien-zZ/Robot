const SVG_NS = 'http://www.w3.org/2000/svg';

const EYE_OPEN_PATHS = [
  'M2 9s2.7-4.5 7-4.5S16 9 16 9s-2.7 4.5-7 4.5S2 9 2 9Z',
  'M9 11.25a2.25 2.25 0 1 0 0-4.5 2.25 2.25 0 0 0 0 4.5Z',
];

const EYE_HIDDEN_PATHS = [
  'M2.5 2.5l13 13',
  'M7.4 7.45a2.25 2.25 0 0 0 3.15 3.15',
  'M5.6 5.65C3.4 6.75 2 9 2 9s2.7 4.5 7 4.5c1.25 0 2.4-.3 3.4-.8',
  'M8.3 4.54c.23-.03.46-.04.7-.04 4.3 0 7 4.5 7 4.5a11.7 11.7 0 0 1-1.95 2.35',
];

function createEyeIcon(doc, visible) {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 18 18');
  svg.setAttribute('width', '18');
  svg.setAttribute('height', '18');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  const paths = visible ? EYE_OPEN_PATHS : EYE_HIDDEN_PATHS;
  for (const d of paths) {
    const path = doc.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '1.6');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
    svg.append(path);
  }
  return svg;
}

export function passwordFieldHtml({ id, name = '', autocomplete, placeholder, describedBy, toggleId }) {
  const nameAttr = name ? ` name="${name}"` : '';
  return `
    <div class="password-field">
      <input id="${id}"${nameAttr} type="password" autocomplete="${autocomplete}" placeholder="${placeholder}"
        aria-describedby="${describedBy}">
      <button type="button" class="password-toggle" id="${toggleId}"
        aria-controls="${id}" aria-pressed="false"></button>
    </div>`;
}

export function bindPasswordToggle(input, toggle, { showLabel = '显示密码', hideLabel = '隐藏密码' } = {}) {
  const doc = input.ownerDocument;
  let visible = false;

  const sync = () => {
    const label = visible ? hideLabel : showLabel;
    input.type = visible ? 'text' : 'password';
    toggle.setAttribute('aria-pressed', String(visible));
    toggle.setAttribute('aria-label', label);
    toggle.title = label;
    toggle.replaceChildren(createEyeIcon(doc, visible));
  };

  toggle.addEventListener('click', () => {
    visible = !visible;
    sync();
  });

  sync();
  return {
    reset() {
      visible = false;
      sync();
    },
    isVisible: () => visible,
  };
}
