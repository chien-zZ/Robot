import React from 'react';
import {
  DOUBLE_TAP_ZOOM,
  FIT_TRANSFORM,
  MAX_ZOOM,
  MIN_ZOOM,
  clampTransform,
  createZoomGestureSession,
  wheelZoomFactor,
  zoomAtPoint,
} from './showcase-zoom.js';

function readZoomMetrics(stageEl, imgEl) {
  const stageRect = stageEl?.getBoundingClientRect?.() || { left: 0, top: 0, width: 0, height: 0 };
  const viewSize = {
    width: stageRect.width || (typeof window !== 'undefined' ? window.innerWidth : 1),
    height: stageRect.height || (typeof window !== 'undefined' ? window.innerHeight : 1),
  };
  const baseSize = {
    width: imgEl?.offsetWidth || imgEl?.naturalWidth || 1,
    height: imgEl?.offsetHeight || imgEl?.naturalHeight || 1,
  };
  const center = imgEl && imgEl.offsetWidth > 0
    ? { x: stageRect.left + imgEl.offsetLeft + baseSize.width / 2, y: stageRect.top + imgEl.offsetTop + baseSize.height / 2 }
    : { x: stageRect.left + viewSize.width / 2, y: stageRect.top + viewSize.height / 2 };
  return { baseSize, viewSize, center };
}

function handleZoomKeyDown(event, cur, getMetrics, setTransform, stepZoom, resetZoom) {
  if (event.key === '+' || event.key === '=') { event.preventDefault(); stepZoom(1.35); return; }
  if (event.key === '-' || event.key === '_') { event.preventDefault(); stepZoom(1 / 1.35); return; }
  if (event.key === '0') { event.preventDefault(); resetZoom(); return; }
  if (cur.scale <= MIN_ZOOM) return;
  const pan = { ArrowLeft: [64, 0], ArrowRight: [-64, 0], ArrowUp: [0, 64], ArrowDown: [0, -64] }[event.key];
  if (!pan) return;
  event.preventDefault();
  const { baseSize, viewSize } = getMetrics();
  setTransform(clampTransform({ scale: cur.scale, x: cur.x + pan[0], y: cur.y + pan[1] }, baseSize, viewSize));
}

function usePopoverZoom(popoverRef, stageRef, imgRef) {
  const [transform, setTransformState] = React.useState(FIT_TRANSFORM);
  const [isDragging, setIsDragging] = React.useState(false);
  const transformRef = React.useRef(FIT_TRANSFORM);
  const isOpenRef = React.useRef(false);
  const sessionRef = React.useRef(null);

  const setTransform = React.useCallback(next => {
    transformRef.current = next;
    setTransformState(next);
  }, []);

  const getMetrics = React.useCallback(
    () => readZoomMetrics(stageRef.current, imgRef.current),
    [stageRef, imgRef],
  );

  const toggleDoubleTap = React.useCallback(point => {
    if (transformRef.current.scale > MIN_ZOOM) { setTransform(FIT_TRANSFORM); return; }
    const { baseSize, viewSize, center } = getMetrics();
    const focal = { x: point.x - center.x, y: point.y - center.y };
    setTransform(zoomAtPoint(FIT_TRANSFORM, DOUBLE_TAP_ZOOM, focal, baseSize, viewSize));
  }, [getMetrics, setTransform]);

  if (!sessionRef.current) {
    sessionRef.current = createZoomGestureSession(getMetrics, () => transformRef.current, setTransform, toggleDoubleTap);
  }

  const resetZoom = React.useCallback(() => {
    sessionRef.current?.reset();
    setIsDragging(false);
    setTransform(FIT_TRANSFORM);
  }, [setTransform]);

  const stepZoom = React.useCallback(factor => {
    const { baseSize, viewSize } = getMetrics();
    setTransform(zoomAtPoint(transformRef.current, transformRef.current.scale * factor, { x: 0, y: 0 }, baseSize, viewSize));
  }, [getMetrics, setTransform]);

  React.useEffect(() => {
    const pop = popoverRef.current;
    if (!pop) return undefined;
    const onToggle = event => {
      const opening = event.newState === 'open';
      isOpenRef.current = opening;
      resetZoom();
      if (opening) pop.focus({ preventScroll: true });
      else pop.closest('.compare-shot')?.querySelector('.showcase-shot-trigger')?.focus({ preventScroll: true });
    };
    const onWheel = event => {
      if (!isOpenRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      const { baseSize, viewSize, center } = getMetrics();
      const factor = wheelZoomFactor(event.deltaY, event.deltaMode, event.ctrlKey);
      const focal = { x: event.clientX - center.x, y: event.clientY - center.y };
      setTransform(zoomAtPoint(transformRef.current, transformRef.current.scale * factor, focal, baseSize, viewSize));
    };
    const onKeyDown = event => {
      if (!isOpenRef.current) return;
      handleZoomKeyDown(event, transformRef.current, getMetrics, setTransform, stepZoom, resetZoom);
    };
    pop.addEventListener('toggle', onToggle);
    pop.addEventListener('wheel', onWheel, { passive: false });
    window.addEventListener('keydown', onKeyDown);
    return () => {
      pop.removeEventListener('toggle', onToggle);
      pop.removeEventListener('wheel', onWheel);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [popoverRef, getMetrics, resetZoom, setTransform, stepZoom]);

  return { transform, transformRef, isDragging, setIsDragging, sessionRef, resetZoom, stepZoom, toggleDoubleTap };
}

function ZoomControls({ popoverId, scale, atFit, atMax, onZoomOut, onReset, onZoomIn, closeIcon }) {
  return (
    <div className="showcase-zoom-controls" role="group" aria-label="图片缩放与关闭">
      <button type="button" className="showcase-zoom-btn" aria-label="缩小" disabled={atFit} onClick={onZoomOut}>
        −
      </button>
      <button
        type="button"
        className="showcase-zoom-btn is-reset mono"
        aria-label="重置为适应屏幕"
        disabled={atFit}
        onClick={onReset}
      >
        {Math.round(scale * 100)}%
      </button>
      <button type="button" className="showcase-zoom-btn" aria-label="放大" disabled={atMax} onClick={onZoomIn}>
        +
      </button>
      <span className="showcase-zoom-sep" aria-hidden="true" />
      <button
        type="button"
        className="showcase-zoom-btn is-close"
        popoverTarget={popoverId}
        popoverTargetAction="hide"
        aria-label="关闭图片预览"
      >
        {closeIcon}
      </button>
    </div>
  );
}

export function EvidencePopover({ popoverId, src, alt, kind, caption, closeIcon }) {
  const popoverRef = React.useRef(null);
  const stageRef = React.useRef(null);
  const imgRef = React.useRef(null);
  const downOnImageRef = React.useRef(false);
  const {
    transform, transformRef, isDragging, setIsDragging, sessionRef, resetZoom, stepZoom, toggleDoubleTap,
  } = usePopoverZoom(popoverRef, stageRef, imgRef);
  const atFit = transform.scale <= MIN_ZOOM;
  const atMax = transform.scale >= MAX_ZOOM;

  const onPointerDown = event => {
    const prevCount = sessionRef.current?.activeCount() || 0;
    if (prevCount === 0) downOnImageRef.current = event.target === imgRef.current;
    sessionRef.current?.onPointerDown(event);
    const shouldCapture = transformRef.current.scale > MIN_ZOOM || (sessionRef.current?.activeCount() || 0) >= 2 || event.pointerType === 'touch';
    if (shouldCapture) stageRef.current?.setPointerCapture?.(event.pointerId);
    if (transformRef.current.scale > MIN_ZOOM) setIsDragging(true);
  };
  const onPointerMove = event => sessionRef.current?.onPointerMove(event);
  const onPointerEnd = event => {
    if (stageRef.current?.hasPointerCapture?.(event.pointerId)) stageRef.current.releasePointerCapture(event.pointerId);
    sessionRef.current?.onPointerEnd(event, downOnImageRef.current);
    if ((sessionRef.current?.activeCount() || 0) === 0) setIsDragging(false);
  };
  const onStageClick = event => {
    if (sessionRef.current?.isClickSuppressed()) return;
    if (!downOnImageRef.current && event.target === stageRef.current) popoverRef.current?.hidePopover?.();
  };

  return (
    <div
      ref={popoverRef}
      id={popoverId}
      popover="auto"
      tabIndex={-1}
      className="showcase-shot-popover"
      aria-label={`图片预览（${kind}）：${caption}`}
    >
      <div
        ref={stageRef}
        className={`showcase-zoom-stage${atFit ? '' : ' is-zoomed'}${isDragging ? ' is-dragging' : ''}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
        onLostPointerCapture={onPointerEnd}
        onClick={onStageClick}
      >
        <img
          ref={imgRef}
          className="showcase-zoom-img"
          src={src}
          alt={alt}
          draggable={false}
          data-zoom-scale={transform.scale}
          style={{ transform: `translate3d(${transform.x}px, ${transform.y}px, 0) scale(${transform.scale})` }}
          onDoubleClick={event => toggleDoubleTap({ x: event.clientX, y: event.clientY })}
        />
      </div>
      <ZoomControls
        popoverId={popoverId}
        scale={transform.scale}
        atFit={atFit}
        atMax={atMax}
        onZoomOut={() => stepZoom(1 / 1.35)}
        onReset={resetZoom}
        onZoomIn={() => stepZoom(1.35)}
        closeIcon={closeIcon}
      />
    </div>
  );
}
