export const MIN_ZOOM = 1;
export const MAX_ZOOM = 4;
export const DOUBLE_TAP_ZOOM = 2;
const FIT_EPSILON = 0.01;
const DRAG_THRESHOLD_PX = 4;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_DIST_PX = 24;

export const FIT_TRANSFORM = Object.freeze({ scale: MIN_ZOOM, x: 0, y: 0 });

export function clampScale(scale) {
  if (!Number.isFinite(scale) || scale <= MIN_ZOOM + FIT_EPSILON) return MIN_ZOOM;
  return Math.min(MAX_ZOOM, Math.round(scale * 1000) / 1000);
}

export function clampTransform(next, baseSize, viewSize) {
  const scale = clampScale(next.scale);
  if (scale <= MIN_ZOOM) return FIT_TRANSFORM;
  const maxX = Math.max(0, (baseSize.width * scale - viewSize.width) / 2);
  const maxY = Math.max(0, (baseSize.height * scale - viewSize.height) / 2);
  const x = Math.max(-maxX, Math.min(maxX, next.x));
  const y = Math.max(-maxY, Math.min(maxY, next.y));
  return { scale, x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 };
}

export function zoomAtPoint(current, nextScale, focal, baseSize, viewSize) {
  const scale = clampScale(nextScale);
  if (scale <= MIN_ZOOM) return FIT_TRANSFORM;
  const ratio = scale / current.scale;
  const x = focal.x - (focal.x - current.x) * ratio;
  const y = focal.y - (focal.y - current.y) * ratio;
  return clampTransform({ scale, x, y }, baseSize, viewSize);
}

export function wheelZoomFactor(deltaY, deltaMode = 0, ctrlKey = false) {
  if (ctrlKey) return Math.exp(-Math.max(-60, Math.min(60, deltaY)) * 0.012);
  const px = deltaMode === 1 ? deltaY * 16 : deltaY;
  return Math.exp(-Math.max(-180, Math.min(180, px)) * 0.0028);
}

export function pinchTransform(startState, p1a, p2a, p1b, p2b, center, baseSize, viewSize) {
  const d0 = Math.hypot(p2a.x - p1a.x, p2a.y - p1a.y);
  const d1 = Math.hypot(p2b.x - p1b.x, p2b.y - p1b.y);
  if (d0 < 1) return startState;
  const m0 = { x: (p1a.x + p2a.x) / 2 - center.x, y: (p1a.y + p2a.y) / 2 - center.y };
  const m1 = { x: (p1b.x + p2b.x) / 2 - center.x, y: (p1b.y + p2b.y) / 2 - center.y };
  const zoomed = zoomAtPoint(startState, startState.scale * (d1 / d0), m0, baseSize, viewSize);
  return clampTransform(
    { scale: zoomed.scale, x: zoomed.x + (m1.x - m0.x), y: zoomed.y + (m1.y - m0.y) },
    baseSize,
    viewSize,
  );
}

function isDoubleTap(lastTap, point, now) {
  return Boolean(
    lastTap
    && now - lastTap.t <= DOUBLE_TAP_MS
    && Math.hypot(point.x - lastTap.x, point.y - lastTap.y) <= DOUBLE_TAP_DIST_PX
  );
}

export function createZoomGestureSession(getMetrics, getTransform, setTransform, onToggleDoubleTap) {
  const pointers = new Map();
  let dragStart = null;
  let pinchStart = null;
  let hadGesture = false;
  let suppressClickUntil = 0;
  let lastTap = null;

  const beginDrag = point => {
    dragStart = { px: point.x, py: point.y, base: getTransform() };
    pinchStart = null;
  };
  const beginPinch = () => {
    const [a, b] = [...pointers.values()];
    pinchStart = { p1: { ...a }, p2: { ...b }, base: getTransform() };
    dragStart = null;
    hadGesture = true;
  };

  return {
    reset() {
      pointers.clear();
      dragStart = null;
      pinchStart = null;
      hadGesture = false;
      suppressClickUntil = 0;
      lastTap = null;
    },
    activeCount() { return pointers.size; },
    isClickSuppressed() { return hadGesture || Date.now() < suppressClickUntil; },
    onPointerDown(event) {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      const point = { x: event.clientX, y: event.clientY };
      pointers.set(event.pointerId, point);
      if (pointers.size === 1) { hadGesture = false; beginDrag(point); }
      else if (pointers.size === 2) beginPinch();
    },
    onPointerMove(event) {
      if (!pointers.has(event.pointerId)) return;
      const point = { x: event.clientX, y: event.clientY };
      pointers.set(event.pointerId, point);
      const { baseSize, viewSize, center } = getMetrics();
      if (pointers.size >= 2 && pinchStart) {
        const [a, b] = [...pointers.values()];
        setTransform(pinchTransform(pinchStart.base, pinchStart.p1, pinchStart.p2, a, b, center, baseSize, viewSize));
      } else if (pointers.size === 1 && dragStart && dragStart.base.scale > MIN_ZOOM) {
        const dx = point.x - dragStart.px;
        const dy = point.y - dragStart.py;
        if (Math.hypot(dx, dy) >= DRAG_THRESHOLD_PX) hadGesture = true;
        setTransform(clampTransform(
          { scale: dragStart.base.scale, x: dragStart.base.x + dx, y: dragStart.base.y + dy },
          baseSize,
          viewSize,
        ));
      }
    },
    onPointerEnd(event, isOnImage) {
      if (!pointers.has(event.pointerId)) return;
      const point = { x: event.clientX, y: event.clientY };
      pointers.delete(event.pointerId);
      if (pointers.size >= 2) { beginPinch(); return; }
      if (pointers.size === 1) { beginDrag([...pointers.values()][0]); return; }
      dragStart = null;
      pinchStart = null;
      if (hadGesture) { suppressClickUntil = Date.now() + 350; hadGesture = false; lastTap = null; return; }
      if (event.pointerType === 'touch' && isOnImage) {
        const now = Date.now();
        if (isDoubleTap(lastTap, point, now)) { lastTap = null; onToggleDoubleTap(point); }
        else lastTap = { x: point.x, y: point.y, t: now };
      }
    },
  };
}
