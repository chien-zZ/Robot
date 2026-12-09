import { ECHO_LOGO_URL } from './brand.js';
import {
  PRESET_ANGLES,
  TILT_STEP,
  clamp,
  computeAutoTilt,
  computeCardOpticalState,
  normalizePointer,
} from './holo-math.js';

const IS_JSDOM = typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent || '');
const DRAG_FLIP_THRESHOLD = 10;
const ARROW_DELTAS = {
  ArrowLeft: [-TILT_STEP, 0],
  ArrowRight: [TILT_STEP, 0],
  ArrowUp: [0, -TILT_STEP],
  ArrowDown: [0, TILT_STEP],
};

const HOLO_CARD_MARKUP = `
  <div class="holo-stage" role="button" tabindex="0" aria-pressed="false"
    aria-label="回声全息卡片，点击或按回车键翻转背面" data-face="front" data-lenticular="A">
    <div class="holo-card-shadow" aria-hidden="true"></div>
    <div class="holo-card-body">
      <div class="holo-face holo-face-front" aria-hidden="false">
        <div class="holo-chassis" aria-hidden="true"></div>
        <div class="holo-frame-bezel" aria-hidden="true"></div>
        <div class="holo-surface-fx" aria-hidden="true">
          <div class="holo-lenticular-ribs"></div>
          <div class="holo-lenticular-flash"></div>
          <div class="holo-rainbow-foil"></div>
          <div class="holo-sparkle-grain"></div>
          <div class="holo-specular-sheen"></div>
        </div>
        <div class="holo-ornament holo-ornament-top" aria-hidden="true">
          <span class="holo-axis-line"></span>
          <span class="holo-axis-diamond"></span>
          <span class="holo-axis-line"></span>
        </div>
        <div class="holo-aperture-shell">
          <div class="holo-aperture-ring" aria-hidden="true"></div>
          <div class="holo-aperture">
            <div class="holo-layer holo-layer-bg" aria-hidden="true">
              <div class="holo-scene holo-scene-a">
                <span class="scene-ring scene-ring-1"></span>
                <span class="scene-ring scene-ring-2"></span>
                <span class="scene-ring scene-ring-3"></span>
                <span class="scene-horizon-a"></span>
              </div>
              <div class="holo-scene holo-scene-b">
                <span class="scene-prism-rays"></span>
                <span class="scene-ring scene-ring-b1"></span>
                <span class="scene-ring scene-ring-b2"></span>
                <span class="scene-horizon-b"></span>
              </div>
            </div>
            <div class="holo-layer holo-layer-projection" aria-hidden="true">
              <span class="proj-shadow-core"></span>
              <span class="proj-caustic-a"></span>
              <span class="proj-caustic-b"></span>
            </div>
            <div class="holo-dome-glaze" aria-hidden="true"></div>
          </div>
          <div class="holo-layer holo-layer-subject">
            <div class="subject-halo subject-halo-a" aria-hidden="true"></div>
            <div class="subject-halo subject-halo-b" aria-hidden="true">
              <span class="subject-node subject-node-1"></span>
              <span class="subject-node subject-node-2"></span>
              <span class="subject-node subject-node-3"></span>
            </div>
            <div class="subject-medallion">
              <img class="subject-logo" src="${ECHO_LOGO_URL}" alt="" aria-hidden="true" width="76" height="76" decoding="async">
            </div>
          </div>
          <div class="holo-layer holo-layer-foreground" aria-hidden="true">
            <span class="fg-bokeh fg-bokeh-1"></span>
            <span class="fg-bokeh fg-bokeh-2"></span>
            <span class="fg-bokeh fg-bokeh-3"></span>
            <span class="fg-glass-arc"></span>
          </div>
        </div>
        <div class="holo-ornament holo-ornament-bottom" aria-hidden="true">
          <span class="holo-lens-pip holo-lens-pip-a"></span>
          <span class="holo-lens-pip holo-lens-pip-b"></span>
        </div>
      </div>
      <div class="holo-face holo-face-back" aria-hidden="true">
        <div class="metal-base" aria-hidden="true"></div>
        <div class="metal-brush-grain" aria-hidden="true"></div>
        <div class="metal-conic-sheen" aria-hidden="true"></div>
        <div class="metal-inset-frame" aria-hidden="true">
          <span class="metal-corner is-tl"></span>
          <span class="metal-corner is-tr"></span>
          <span class="metal-corner is-bl"></span>
          <span class="metal-corner is-br"></span>
        </div>
        <div class="metal-content">
          <div class="metal-top-rule" aria-hidden="true">
            <span class="metal-rule-bar"></span>
            <span class="metal-rule-dot"></span>
            <span class="metal-rule-bar"></span>
          </div>
          <div class="metal-crest-wrap">
            <div class="metal-crest-rings" aria-hidden="true"></div>
            <div class="metal-crest-disc">
              <img class="metal-crest-logo" src="${ECHO_LOGO_URL}" alt="" aria-hidden="true" width="56" height="56" decoding="async">
            </div>
          </div>
          <div class="metal-security-band" aria-hidden="true">
            <div class="metal-holo-strip"></div>
            <div class="metal-bottom-rule"></div>
          </div>
        </div>
      </div>
    </div>
  </div>`;

function applyOpticalToNode(node, opt) {
  if (!node) return;
  const vars = {
    '--card-rx': `${opt.rx}deg`,
    '--card-ry': `${opt.ry}deg`,
    '--lenticular-mix': opt.lenticularMix,
    '--lenticular-inv': Number((1 - opt.lenticularMix).toFixed(3)),
    '--lenticular-flash': opt.lenticularFlash,
    '--holo-opacity': opt.holoOpacity,
    '--holo-angle': `${opt.holoAngle}deg`,
    '--metal-angle': `${opt.metalAngle}deg`,
    '--pointer-x': `${opt.pointerX}%`,
    '--pointer-y': `${opt.pointerY}%`,
    '--bg-x': `${opt.bgX}px`,
    '--bg-y': `${opt.bgY}px`,
    '--proj-x': `${opt.projX}px`,
    '--proj-y': `${opt.projY}px`,
    '--subj-x': `${opt.subjX}px`,
    '--subj-y': `${opt.subjY}px`,
    '--fg-x': `${opt.fgX}px`,
    '--fg-y': `${opt.fgY}px`,
    '--shadow-x': `${opt.shadowX}px`,
    '--shadow-y': `${opt.shadowY}px`,
  };
  for (const [key, value] of Object.entries(vars)) {
    node.style.setProperty(key, String(value));
  }
  node.dataset.lenticular = opt.lenticularState;
}

function createAutoAnimator(stage) {
  let rafId = 0;
  let timer = 0;
  const stop = () => {
    clearTimeout(timer);
    timer = 0;
    if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
    rafId = 0;
    stage.classList.remove('is-auto');
  };
  const start = () => {
    stop();
    if (IS_JSDOM || typeof requestAnimationFrame !== 'function') return;
    let origin = null;
    const step = now => {
      if (origin === null) origin = now;
      const { nx, ny } = computeAutoTilt(now - origin);
      applyOpticalToNode(stage, computeCardOpticalState({ nx, ny, flipped: false, reducedMotion: false }));
      rafId = requestAnimationFrame(step);
    };
    timer = setTimeout(() => {
      stage.classList.add('is-auto');
      rafId = requestAnimationFrame(step);
    }, 520);
  };
  return { start, stop };
}

function bindHoloEvents(stage, state, sync) {
  const toggleFlip = () => {
    state.flipped = !state.flipped;
    state.interacting = false;
    state.manualTilt = false;
    state.tilt = state.flipped ? PRESET_ANGLES.center : PRESET_ANGLES.A;
    sync();
  };
  const handlers = {
    pointerdown: event => { state.downPos = { x: event.clientX, y: event.clientY }; },
    pointermove: event => {
      if (state.reducedMotion) return;
      const rect = stage.getBoundingClientRect();
      if (!rect) return;
      state.interacting = true;
      state.manualTilt = false;
      state.tilt = normalizePointer(event.clientX, event.clientY, rect);
      sync();
    },
    pointerleave: () => {
      state.downPos = null;
      state.interacting = false;
      if (!state.manualTilt) state.tilt = state.flipped ? PRESET_ANGLES.center : PRESET_ANGLES.A;
      sync();
    },
    click: event => {
      const start = state.downPos;
      state.downPos = null;
      if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > DRAG_FLIP_THRESHOLD) return;
      toggleFlip();
    },
    keydown: event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        return toggleFlip();
      }
      if (event.key === 'Escape' || event.key === '0') {
        event.preventDefault();
        state.interacting = false;
        state.manualTilt = true;
        state.tilt = PRESET_ANGLES.center;
        return sync();
      }
      const delta = !state.reducedMotion && ARROW_DELTAS[event.key];
      if (!delta) return;
      event.preventDefault();
      state.manualTilt = true;
      state.tilt = { nx: clamp(state.tilt.nx + delta[0], -1, 1), ny: clamp(state.tilt.ny + delta[1], -1, 1) };
      sync();
    },
  };
  for (const [type, fn] of Object.entries(handlers)) stage.addEventListener(type, fn);
  return () => {
    for (const [type, fn] of Object.entries(handlers)) stage.removeEventListener(type, fn);
  };
}

export function mountHoloCard(container, { onReducedMotionChange } = {}) {
  if (!container) return { unmount() {} };
  const win = container.ownerDocument?.defaultView ?? globalThis.window;
  const mq = win?.matchMedia?.('(prefers-reduced-motion: reduce)') ?? null;
  container.innerHTML = HOLO_CARD_MARKUP;
  const stage = container.querySelector('.holo-stage');
  const front = stage.querySelector('.holo-face-front');
  const back = stage.querySelector('.holo-face-back');
  const auto = createAutoAnimator(stage);
  const state = {
    destroyed: false,
    reducedMotion: Boolean(mq?.matches),
    tilt: PRESET_ANGLES.A,
    flipped: false,
    interacting: false,
    manualTilt: false,
    downPos: null,
  };

  const sync = () => {
    if (state.destroyed) return;
    const opt = computeCardOpticalState({
      nx: state.tilt.nx,
      ny: state.tilt.ny,
      flipped: state.flipped,
      reducedMotion: state.reducedMotion,
    });
    applyOpticalToNode(stage, opt);
    stage.classList.toggle('is-interacting', state.interacting);
    stage.classList.toggle('is-flipped', state.flipped);
    stage.dataset.face = state.flipped ? 'back' : 'front';
    stage.dataset.reducedMotion = String(state.reducedMotion);
    stage.setAttribute('aria-pressed', String(state.flipped));
    stage.setAttribute(
      'aria-label',
      state.flipped ? '回声金属背面，点击或按回车键翻转正面' : '回声全息卡片，点击或按回车键翻转背面',
    );
    front.setAttribute('aria-hidden', String(state.flipped));
    back.setAttribute('aria-hidden', String(!state.flipped));
    if (!state.reducedMotion && !state.interacting && !state.manualTilt && !state.flipped) auto.start();
    else auto.stop();
  };

  const unbindEvents = bindHoloEvents(stage, state, sync);
  const onMotionChange = event => {
    state.reducedMotion = Boolean(event.matches);
    onReducedMotionChange?.(state.reducedMotion);
    sync();
  };
  mq?.addEventListener?.('change', onMotionChange);
  onReducedMotionChange?.(state.reducedMotion);
  sync();

  return {
    stage,
    unmount() {
      if (state.destroyed) return;
      state.destroyed = true;
      auto.stop();
      mq?.removeEventListener?.('change', onMotionChange);
      unbindEvents();
      container.replaceChildren();
    },
  };
}
