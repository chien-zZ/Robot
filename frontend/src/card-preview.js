import { mountLoginCardPreview } from './auth.js';
import { ECHO_LOGO_URL } from './brand.js';
import { mountHoloCard } from './holo-card.js';

const rootEl = document.getElementById('card-preview-root');
if (rootEl) {
  rootEl.innerHTML = `
    <div class="preview-shell" data-reduced-motion="false">
      <header class="login-header">
        <div class="brand">
          <img class="mark" src="${ECHO_LOGO_URL}" alt="" aria-hidden="true" width="32" height="32" decoding="async">
          <span>回声</span>
        </div>
      </header>
      <main class="preview-main">
        <div class="preview-stage-col"></div>
        <div class="preview-login-col"></div>
      </main>
    </div>`;
  const shell = rootEl.querySelector('.preview-shell');
  mountHoloCard(rootEl.querySelector('.preview-stage-col'), {
    onReducedMotionChange(reduced) {
      shell.dataset.reducedMotion = String(reduced);
    },
  });
  mountLoginCardPreview(rootEl.querySelector('.preview-login-col'));
}
