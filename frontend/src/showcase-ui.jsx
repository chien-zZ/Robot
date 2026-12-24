import React from 'react';
import { createPortal } from 'react-dom';
import { CASES, EVIDENCE_TONES, FEATURES, HISTORY_MILESTONES, MEDIA_KIND_TONES } from './showcase-data.js';
import { HistoryTimeline } from './showcase-history.jsx';
import { EvidencePopover } from './showcase-zoom-popover.jsx';
import { ECHO_LOGO_URL } from './brand.js';
import SCREENSHOT_BASE64 from './showcase-assets.json';

const ICONS = {
  features: 'M2.5 3.5h4.2v4.2H2.5zm6.8 0h4.2v4.2H9.3zM2.5 9.3h4.2v4.2H2.5zm6.8 0h4.2v4.2H9.3z',
  cases: 'M3 4.5h10M3 8h6.5M3 11.5h4.5m4.2-1 1.6 1.6 3-3.2',
  history: 'M8 4.25V8l2.5 1.5M13.5 8a5.5 5.5 0 1 1-1.35-3.6M13.5 2.75v2.25h-2.25',
  close: 'M4.5 4.5l7 7m0-7-7 7',
  arrowLeft: 'M9.75 3.75 5.5 8l4.25 4.25',
  arrowRight: 'M6.25 3.75 10.5 8l-4.25 4.25',
};

const SHOWCASE_VIEWS = [
  { id: 'features', label: '功能介绍', tabId: 'tab-features', count: () => FEATURES.length },
  { id: 'cases', label: '对话测试案例', tabId: 'tab-cases', count: () => CASES.length },
  { id: 'history', label: '修复历史', tabId: 'tab-history', count: () => HISTORY_MILESTONES.length },
];

function Icon({ name, className = 'showcase-icon' }) {
  return (
    <span className={className} aria-hidden="true">
      <svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true">
        <path d={ICONS[name]} stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  );
}

function base64ToBlobUrl(b64) {
  if (!b64 || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return '';
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
}

function useShowcaseImages(active) {
  const [urls, setUrls] = React.useState({});
  React.useEffect(() => {
    if (!active) return undefined;
    const created = {};
    for (const [key, b64] of Object.entries(SCREENSHOT_BASE64)) {
      const url = base64ToBlobUrl(b64);
      if (url) created[key] = url;
    }
    setUrls(created);
    return () => {
      for (const url of Object.values(created)) URL.revokeObjectURL?.(url);
    };
  }, [active]);
  return urls;
}

function EvidenceBadge({ type, missingLabel, partialFix, scopeLabel }) {
  const tone = type ? (EVIDENCE_TONES[type] || 'code') : 'muted';
  const label = type || missingLabel || '未留存';
  return (
    <span className="evidence-badge-group">
      {scopeLabel ? <span className="evidence-badge tone-trace">{scopeLabel}</span> : null}
      <span className={`evidence-badge tone-${tone}`}>{label}</span>
      {partialFix ? <span className="evidence-badge tone-trace">部分修复</span> : null}
    </span>
  );
}

function FeatureGrid({ onJumpCase }) {
  return (
    <section className="showcase-section" aria-labelledby="showcase-features-heading">
      <h2 id="showcase-features-heading" className="sr-only">功能介绍（{FEATURES.length} 项）</h2>
      <div className="feature-grid">
        {FEATURES.map(item => (
          <article key={item.id} className="feature-card">
            <div className="feature-head">
              <div className="feature-title-wrap">
                <span className="feature-num mono">{item.num}</span>
                <h3>{item.title}</h3>
              </div>
              <EvidenceBadge type={item.evidenceType} scopeLabel={item.scopeLabel} />
            </div>
            <dl className="feature-body">
              <div className="feature-row">
                <dt className="feature-label is-problem">问题</dt>
                <dd>{item.problem}</dd>
              </div>
              <div className="feature-row">
                <dt className="feature-label is-approach">做法</dt>
                <dd>{item.approach}</dd>
              </div>
            </dl>
            <footer className="feature-evidence">
              <div className="feature-evidence-head">
                <span className="feature-evidence-title">证据</span>
                {item.jumpCaseId ? (
                  <button type="button" className="showcase-inline-link" onClick={() => onJumpCase(item.jumpCaseId)}>
                    查看案例 {item.jumpCaseId}
                  </button>
                ) : null}
              </div>
              <p className="feature-evidence-text">{item.evidenceText}</p>
              <div className="pointer-list">
                {item.pointers.map(ptr => <code key={ptr} className="pointer-chip mono">{ptr}</code>)}
              </div>
            </footer>
          </article>
        ))}
      </div>
    </section>
  );
}

function EvidenceFigure({ media, src, variant = 'card' }) {
  const popoverId = `showcase-shot-${React.useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  if (!media || !src) return null;
  const tone = MEDIA_KIND_TONES[media.kind] || 'code';
  const alt = media.alt || media.caption;
  return (
    <figure className={`compare-shot is-${variant}`}>
      <button
        type="button"
        className="showcase-shot-trigger"
        popoverTarget={popoverId}
        aria-label={`放大预览图片（${media.kind}）：${media.caption}`}
      >
        <img src={src} alt={alt} />
      </button>
      <EvidencePopover
        popoverId={popoverId}
        src={src}
        alt={alt}
        kind={media.kind}
        caption={media.caption}
        closeIcon={<Icon name="close" />}
      />
      <figcaption className="media-figcaption">
        <span className="media-caption-row">
          <span className={`media-kind-badge tone-${tone}`}>{media.kind}</span>
          <span className="media-caption-text">{media.caption}</span>
        </span>
        {media.source ? <code className="media-source mono">{media.source}</code> : null}
      </figcaption>
    </figure>
  );
}

function ComparisonCard({ role, title, data, images }) {
  const src = data.media ? images[data.media.key] : '';
  return (
    <section className={`compare-card is-${role}`}>
      <header className="compare-head">
        <span className="compare-role">{data.roleLabel || title}</span>
        <EvidenceBadge type={data.evidenceType} missingLabel={data.missingLabel} partialFix={data.partialFix} />
      </header>
      {data.context ? <p className="compare-context">{data.context}</p> : null}
      <blockquote className="compare-quote">{data.quote}</blockquote>
      {data.note ? <p className="compare-note">{data.note}</p> : null}
      <EvidenceFigure media={data.media} src={src} />
    </section>
  );
}

function CaseDetailExtras({ item, images }) {
  const sheetMedia = item.evidenceSheet?.media;
  const sheetSrc = sheetMedia ? images[sheetMedia.key] : '';
  const limitMedia = item.limitation?.media;
  const limitSrc = limitMedia ? images[limitMedia.key] : '';
  return (
    <>
      {item.evidenceSheet ? (
        <section className="case-evidence-sheet" aria-label={item.evidenceSheet.title}>
          <div className="case-evidence-sheet-head">
            <h4>{item.evidenceSheet.title}</h4>
            <span className={`media-kind-badge tone-${MEDIA_KIND_TONES[sheetMedia?.kind] || 'code'}`}>
              {sheetMedia?.kind}
            </span>
          </div>
          {item.evidenceSheet.summary ? <p className="case-evidence-summary">{item.evidenceSheet.summary}</p> : null}
          <EvidenceFigure media={sheetMedia} src={sheetSrc} variant="sheet" />
        </section>
      ) : null}
      {item.limitation ? (
        <aside className="case-limitation" aria-label={item.limitation.title || '已知局限'}>
          <div className="case-limitation-head">
            <strong>{item.limitation.title || '已知局限（尚未修复）'}</strong>
            <EvidenceBadge type={item.limitation.evidenceType} />
          </div>
          <p>{item.limitation.text}</p>
          <EvidenceFigure media={limitMedia} src={limitSrc} variant="limitation" />
        </aside>
      ) : null}
    </>
  );
}

function CaseDetail({ item, index, total, images, onSelectIndex }) {
  return (
    <article className="case-stage" aria-labelledby={`case-title-${item.id}`}>
      <header className="case-stage-head">
        <div className="case-meta-row">
          <span className="case-code mono">{item.id}</span>
          <span className="case-channel">{item.channelDate}</span>
        </div>
        <h3 id={`case-title-${item.id}`}>{item.title}</h3>
        {item.question ? (
          <div className="case-question">
            <span className="case-question-label">{item.questionLabel || '用户提问'}</span>
            <p>{item.question}</p>
          </div>
        ) : null}
        {item.expected || item.actual ? (
          <dl className="case-expectation">
            {item.expected ? (
              <div className="case-expectation-row">
                <dt className="case-expectation-label">预期表现</dt>
                <dd>{item.expected}</dd>
              </div>
            ) : null}
            {item.actual ? (
              <div className="case-expectation-row">
                <dt className="case-expectation-label is-actual">实际表现</dt>
                <dd>{item.actual}</dd>
              </div>
            ) : null}
          </dl>
        ) : null}
      </header>

      <div className="compare-grid">
        <ComparisonCard role="before" title="修复前" data={item.before} images={images} />
        <ComparisonCard role="after" title="修复后" data={item.after} images={images} />
      </div>

      <CaseDetailExtras item={item} images={images} />

      <dl className="case-engineering">
        <div className="case-eng-row">
          <dt>根因</dt>
          <dd>{item.rootCause}</dd>
        </div>
        <div className="case-eng-row">
          <dt>修复</dt>
          <dd>{item.fix}</dd>
        </div>
        <div className="case-eng-row">
          <dt>回归测试</dt>
          <dd className="case-regression-list">
            {item.regression.map(entry => <code key={entry} className="pointer-chip mono">{entry}</code>)}
          </dd>
        </div>
      </dl>

      <footer className="case-pager">
        <button type="button" className="secondary case-pager-btn" disabled={index <= 0} onClick={() => onSelectIndex(index - 1)}>
          <Icon name="arrowLeft" />
          <span>上一案例</span>
        </button>
        <span className="case-pager-pos mono">{index + 1} / {total}</span>
        <button type="button" className="secondary case-pager-btn" disabled={index >= total - 1} onClick={() => onSelectIndex(index + 1)}>
          <span>下一案例</span>
          <Icon name="arrowRight" />
        </button>
      </footer>
    </article>
  );
}

function revealActiveRailItem(rail, activeEl) {
  if (!rail || !activeEl) return;
  const railRect = rail.getBoundingClientRect?.();
  const itemRect = activeEl.getBoundingClientRect?.();
  if (!railRect || !itemRect || (!railRect.width && !railRect.height)) {
    activeEl.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    return;
  }
  if (rail.scrollWidth > rail.clientWidth) {
    const centered = rail.scrollLeft + (itemRect.left - railRect.left) - (railRect.width - itemRect.width) / 2;
    rail.scrollLeft = Math.max(0, Math.min(rail.scrollWidth - rail.clientWidth, centered));
  } else if (rail.scrollHeight > rail.clientHeight) {
    if (itemRect.top < railRect.top) rail.scrollTop += itemRect.top - railRect.top;
    else if (itemRect.bottom > railRect.bottom) rail.scrollTop += itemRect.bottom - railRect.bottom;
  }
}

function CaseShowcase({ activeCaseId, onSelectCase, images, bodyRef }) {
  const index = Math.max(0, CASES.findIndex(c => c.id === activeCaseId));
  const current = CASES[index] || CASES[0];
  const railRef = React.useRef(null);
  const detailPaneRef = React.useRef(null);

  React.useEffect(() => {
    const rail = railRef.current;
    const alignRail = () => revealActiveRailItem(rail, rail?.querySelector('.case-rail-item.is-active'));
    alignRail();
    if (detailPaneRef.current) detailPaneRef.current.scrollTop = 0;
    if (bodyRef?.current) bodyRef.current.scrollTop = 0;
    if (!rail || typeof ResizeObserver !== 'function') return undefined;
    const observer = new ResizeObserver(alignRail);
    observer.observe(rail);
    return () => observer.disconnect();
  }, [activeCaseId, bodyRef]);

  return (
    <section className="showcase-section is-cases" aria-labelledby="showcase-cases-heading">
      <h2 id="showcase-cases-heading" className="sr-only">对话测试案例（{CASES.length} 组）</h2>
      <div className="case-workspace">
        <nav ref={railRef} className="case-rail" aria-label="案例索引">
          {CASES.map(entry => {
            const active = entry.id === current.id;
            return (
              <button
                key={entry.id}
                type="button"
                className={`case-rail-item${active ? ' is-active' : ''}`}
                aria-current={active ? 'true' : undefined}
                onClick={() => onSelectCase(entry.id)}
              >
                <span className="case-rail-top">
                  <span className="case-rail-code mono">{entry.id}</span>
                  <span className="case-rail-date">{entry.channelDate}</span>
                </span>
                <span className="case-rail-title">{entry.title}</span>
                {entry.hasLiveCapture ? <span className="case-rail-flag">含真实截图</span> : null}
                {entry.after.partialFix ? <span className="case-rail-flag is-warn">部分修复</span> : null}
                {entry.railFlag ? <span className="case-rail-flag is-muted">{entry.railFlag}</span> : null}
              </button>
            );
          })}
        </nav>
        <div ref={detailPaneRef} className="case-detail-pane">
          <CaseDetail
            item={current}
            index={index}
            total={CASES.length}
            images={images}
            onSelectIndex={nextIdx => onSelectCase(CASES[nextIdx].id)}
          />
        </div>
      </div>
    </section>
  );
}

function ShowcaseTopbar({ view, onSwitch, onClose, onTabKeyDown, closeLabel = '返回' }) {
  return (
    <header className="showcase-topbar">
      <div className="showcase-topbar-inner">
        <div className="showcase-topbar-brand">
          <img className="mark showcase-mark" src={ECHO_LOGO_URL} alt="" aria-hidden="true" width={30} height={30} decoding="async" />
          <div className="showcase-switcher" role="tablist" aria-label="展示视图切换" onKeyDown={onTabKeyDown}>
            {SHOWCASE_VIEWS.map(tab => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                id={tab.tabId}
                aria-selected={view === tab.id}
                className={`showcase-tab${view === tab.id ? ' is-active' : ''}`}
                onClick={() => onSwitch(tab.id)}
              >
                <span>{tab.label}</span>
                <span className="showcase-tab-count mono">{tab.count()}</span>
              </button>
            ))}
          </div>
        </div>
        <button type="button" className="showcase-close" onClick={onClose}>
          <Icon name="close" />
          <span>{closeLabel}</span>
        </button>
      </div>
    </header>
  );
}

const nextFrame = fn => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(fn) : queueMicrotask(fn));

function ShowcaseHeaderTriggers({ headerEl, onOpen }) {
  if (!headerEl) return null;
  return createPortal(
    <div className="chat-showcase-actions" role="group" aria-label="项目展示">
      <button type="button" className="showcase-trigger" onClick={e => onOpen('features', e)}>
        <Icon name="features" className="showcase-trigger-icon" />
        <span>功能介绍</span>
      </button>
      <button type="button" className="showcase-trigger" onClick={e => onOpen('cases', e)}>
        <Icon name="cases" className="showcase-trigger-icon" />
        <span>对话测试案例</span>
      </button>
      <button type="button" data-showcase-view="history" className="showcase-trigger" onClick={e => onOpen('history', e)}>
        <Icon name="history" className="showcase-trigger-icon" />
        <span>修复历史</span>
      </button>
    </div>,
    headerEl,
  );
}

function useShowcaseDialogSync(dialogRef, bodyRef, view) {
  React.useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (view) {
      if (!dlg.open) {
        if (typeof dlg.showModal === 'function') dlg.showModal();
        else dlg.setAttribute('open', '');
      }
      if (bodyRef.current) bodyRef.current.scrollTop = 0;
    } else if (dlg.open) {
      if (typeof dlg.close === 'function') dlg.close();
      else dlg.removeAttribute('open');
    }
  }, [dialogRef, bodyRef, view]);
}

function handleShowcaseTabKeyDown(event, view, switchView) {
  const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
  if (!keys.includes(event.key)) return;
  event.preventDefault();
  const currentIdx = Math.max(0, SHOWCASE_VIEWS.findIndex(v => v.id === view));
  let nextIdx = currentIdx;
  if (event.key === 'ArrowRight') nextIdx = (currentIdx + 1) % SHOWCASE_VIEWS.length;
  else if (event.key === 'ArrowLeft') nextIdx = (currentIdx - 1 + SHOWCASE_VIEWS.length) % SHOWCASE_VIEWS.length;
  else if (event.key === 'Home') nextIdx = 0;
  else if (event.key === 'End') nextIdx = SHOWCASE_VIEWS.length - 1;
  const nextTab = SHOWCASE_VIEWS[nextIdx];
  switchView(nextTab.id);
  nextFrame(() => document.querySelector(`#${nextTab.tabId}`)?.focus?.());
}

function ShowcaseDialogSurface({
  view, activeCaseId, images, bodyRef, closeLabel, onSwitch, onClose, onTabKeyDown, onJumpCase, onSelectCase,
}) {
  return (
    <div className="showcase-surface">
      <ShowcaseTopbar
        view={view}
        onSwitch={onSwitch}
        onClose={onClose}
        onTabKeyDown={onTabKeyDown}
        closeLabel={closeLabel}
      />
      <div ref={bodyRef} className={`showcase-body is-${view}`}>
        {view === 'features' ? (
          <FeatureGrid onJumpCase={onJumpCase} />
        ) : view === 'history' ? (
          <HistoryTimeline />
        ) : (
          <CaseShowcase
            activeCaseId={activeCaseId}
            onSelectCase={onSelectCase}
            images={images}
            bodyRef={bodyRef}
          />
        )}
      </div>
    </div>
  );
}

function findOpenPopover(dlg) {
  try { return dlg?.querySelector(':popover-open') || null; }
  catch { return null; }
}

export function ShowcaseWorkspace({
  headerEl,
  overlayEl,
  view: controlledView,
  onSwitchView,
  onCloseView,
  closeLabel = '返回对话',
}) {
  const isControlled = controlledView !== undefined;
  const [internalView, setInternalView] = React.useState(null);
  const view = isControlled ? controlledView : internalView;
  const [activeCaseId, setActiveCaseId] = React.useState('C1');
  const dialogRef = React.useRef(null);
  const bodyRef = React.useRef(null);
  const triggerRef = React.useRef(null);
  const outsidePopoverDismissRef = React.useRef(false);
  const images = useShowcaseImages(Boolean(view));
  useShowcaseDialogSync(dialogRef, bodyRef, view);

  const openView = React.useCallback((nextView, event) => {
    triggerRef.current = event?.currentTarget ?? null;
    if (isControlled) onSwitchView?.(nextView);
    else setInternalView(nextView);
  }, [isControlled, onSwitchView]);

  const switchView = React.useCallback(nextView => {
    if (isControlled) onSwitchView?.(nextView);
    else setInternalView(nextView);
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [isControlled, onSwitchView]);

  const closeView = React.useCallback(() => {
    const dlg = dialogRef.current;
    if (dlg?.open && typeof dlg.close === 'function') dlg.close();
    if (isControlled) onCloseView?.();
    else { setInternalView(null); triggerRef.current?.focus?.(); }
  }, [isControlled, onCloseView]);

  const onDialogPointerDownCapture = event => {
    const openPop = findOpenPopover(dialogRef.current);
    outsidePopoverDismissRef.current = Boolean(openPop && !openPop.contains(event.target));
  };

  const onDialogClickCapture = event => {
    if (!outsidePopoverDismissRef.current) return;
    outsidePopoverDismissRef.current = false;
    event.stopPropagation();
    event.preventDefault();
  };

  const dialog = overlayEl ? createPortal(
    <dialog
      ref={dialogRef}
      className="showcase-dialog"
      aria-label={SHOWCASE_VIEWS.find(v => v.id === view)?.label || '功能介绍'}
      onPointerDownCapture={onDialogPointerDownCapture}
      onClickCapture={onDialogClickCapture}
      onKeyDownCapture={() => { outsidePopoverDismissRef.current = false; }}
      onCancel={e => { e.preventDefault(); if (!findOpenPopover(dialogRef.current)) closeView(); }}
      onClick={e => { if (e.target === dialogRef.current) closeView(); }}
    >
      {view ? (
        <ShowcaseDialogSurface
          view={view}
          activeCaseId={activeCaseId}
          images={images}
          bodyRef={bodyRef}
          closeLabel={closeLabel}
          onSwitch={switchView}
          onClose={closeView}
          onTabKeyDown={event => handleShowcaseTabKeyDown(event, view, switchView)}
          onJumpCase={id => { setActiveCaseId(id); switchView('cases'); }}
          onSelectCase={setActiveCaseId}
        />
      ) : null}
    </dialog>,
    overlayEl,
  ) : null;

  return <>{!isControlled ? <ShowcaseHeaderTriggers headerEl={headerEl} onOpen={openView} /> : null}{dialog}</>;
}
