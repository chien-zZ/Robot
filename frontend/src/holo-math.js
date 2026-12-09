export const MAX_TILT_Y = 18;
export const MAX_TILT_X = 14;
export const TILT_STEP = 0.22;
export const AUTO_CYCLE_MS = 8400;

export const PRESET_ANGLES = {
  A: { nx: -0.46, ny: -0.14 },
  B: { nx: 0.62, ny: -0.18 },
  center: { nx: 0, ny: 0 },
};

export function computeAutoTilt(elapsedMs = 0) {
  const phase = (elapsedMs / AUTO_CYCLE_MS) * Math.PI * 2;
  const nx = clamp(0.08 - 0.54 * Math.cos(phase), -1, 1);
  const ny = clamp(-0.1 - 0.08 * Math.sin(phase), -1, 1);
  return {
    nx: Number(nx.toFixed(4)),
    ny: Number(ny.toFixed(4)),
  };
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

export function normalizePointer(clientX, clientY, rect) {
  if (!rect || rect.width <= 0 || rect.height <= 0) return { nx: 0, ny: 0 };
  const nx = clamp(((clientX - rect.left) / rect.width) * 2 - 1, -1, 1);
  const ny = clamp(((clientY - rect.top) / rect.height) * 2 - 1, -1, 1);
  return { nx, ny };
}

export function computeCardOpticalState({
  nx = 0,
  ny = 0,
  flipped = false,
  lockedState = 'auto',
  reducedMotion = false,
} = {}) {
  const cx = clamp(nx, -1, 1);
  const cy = clamp(ny, -1, 1);
  const lenticularMix = lockedState === 'A'
    ? 0
    : lockedState === 'B'
      ? 1
      : reducedMotion
        ? 0
        : smoothstep(-0.08, 0.28, cx);
  const lenticularState = lenticularMix >= 0.5 ? 'B' : 'A';
  const lenticularFlash = reducedMotion ? 0 : Number((4 * lenticularMix * (1 - lenticularMix)).toFixed(3));

  if (reducedMotion) {
    return {
      rx: 0,
      ry: flipped ? 180 : 0,
      lenticularMix,
      lenticularState,
      lenticularFlash: 0,
      holoOpacity: 0.48,
      holoAngle: 124,
      metalAngle: 35,
      pointerX: lenticularState === 'B' ? 68 : 34,
      pointerY: 36,
      bgX: 0,
      bgY: 0,
      projX: 0,
      projY: 8,
      subjX: 0,
      subjY: 0,
      fgX: 0,
      fgY: 0,
      shadowX: 0,
      shadowY: 22,
    };
  }

  const tiltMag = Math.min(1, Math.hypot(cx, cy));
  const rx = Number((-cy * MAX_TILT_X).toFixed(2));
  const ry = Number(((flipped ? 180 : 0) + cx * MAX_TILT_Y).toFixed(2));
  return {
    rx,
    ry,
    lenticularMix: Number(lenticularMix.toFixed(3)),
    lenticularState,
    lenticularFlash,
    holoOpacity: Number((0.34 + tiltMag * 0.62).toFixed(3)),
    holoAngle: Number((118 + cx * 38 - cy * 22).toFixed(2)),
    metalAngle: Number((32 + cx * 54 + cy * 28).toFixed(2)),
    pointerX: Number((50 + cx * 48).toFixed(2)),
    pointerY: Number((50 + cy * 48).toFixed(2)),
    bgX: Number((-cx * 16).toFixed(2)),
    bgY: Number((-cy * 14).toFixed(2)),
    projX: Number((-cx * 24).toFixed(2)),
    projY: Number((-cy * 18 + 10).toFixed(2)),
    subjX: Number((cx * 11).toFixed(2)),
    subjY: Number((cy * 9).toFixed(2)),
    fgX: Number((cx * 26).toFixed(2)),
    fgY: Number((cy * 22).toFixed(2)),
    shadowX: Number((-cx * 20).toFixed(2)),
    shadowY: Number((22 - cy * 14).toFixed(2)),
  };
}
