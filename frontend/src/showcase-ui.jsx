import React from 'react';
import { createPortal } from 'react-dom';
import { CASES, EVIDENCE_TONES, FEATURES, MEDIA_KIND_TONES } from './showcase-data.js';
import { ECHO_LOGO_URL } from './brand.js';
import SCREENSHOT_BASE64 from './showcase-assets.json';

const ICONS = {
  features: 'M2.5 3.5h4.2v4.2H2.5zm6.8 0h4.2v4.2H9.3zM2.5 9.3h4.2v4.2H2.5zm6.8 0h4.2v4.2H9.3z',
  cases: 'M3 4.5h10M3 8h6.5M3 11.5h4.5m4.2-1 1.6 1.6 3-3.2',
  close: 'M4.5 4.5l7 7m0-7-7 7',
  arrowLeft: 'M9.75 3.75 5.5 8l4.25 4.25',
  arrowRight: 'M6.25 3.75 10.5 8l-4.25 4.25',
  zoom: 'M7 11.5a4.5 4.5 0 1 1 0-9 4.5 4.5 0 0 1 0 9Zm3.3-1.2 3.2 3.2',
};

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

function EvidenceBadge({ type, missingLabel, partialFix }) {
  const tone = type ? (EVIDENCE_TONES[type] || 'code') : 'muted';
  const label = type || missingLabel || '未留存';
  return (
    <span className="evidence-badge-group">
      <span className={`evidence-badge tone-${tone}`}>{label}</span>
      {partialFix ? <span className="evidence-badge tone-trace">部分修复</span> : null}
    </span>
  );
}

function FeatureGrid({ onJumpCase }) {
  return (
    <section className="showcase-section" aria-labelledby="showcase-features-heading">
      <header className="showcase-intro">
        <p className="showcase-eyebrow">工程实现 · 8 项核心机制</p>
        <h2 id="showcase-features-heading">功能介绍</h2>
        <p className="showcase-lead">
          面向模型稳定性、证据约束与长对话记忆的非显性工程问题与做法，每项均标注验证方式与代码位置。
        </p>
      </header>
      <div className="feature-grid">
        {FEATURES.map(item => (
          <article key={item.id} className="feature-card">
            <div className="feature-head">
              <div className="feature-title-wrap">
                <span className="feature-num mono">{item.num}</span>
                <h3>{item.title}</h3>
              </div>
              <EvidenceBadge type={item.evidenceType} />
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
                {item.id === 'search-review' ? (
                  <button type="button" className="showcase-inline-link" onClick={() => onJumpCase('C1')}>
                    查看案例 C1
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

function EvidenceFigure({ media, src, onZoom, variant = 'card' }) {
  if (!media || !src) return null;
  const tone = MEDIA_KIND_TONES[media.kind] || 'code';
  return (
    <figure className={`compare-shot is-${variant}`}>
      <button
        type="button"
        className="showcase-shot-btn"
        onClick={event => onZoom({ ...media, src }, event.currentTarget)}
        aria-label={`放大查看 ${media.kind}：${media.caption}`}
      >
        <img src={src} alt={media.alt || media.caption} loading="lazy" />
        <span className="showcase-shot-hint">
          <Icon name="zoom" />
          <span>点击查看大图</span>
        </span>
      </button>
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

function ComparisonCard({ role, title, data, images, onZoom }) {
  const src = data.media ? images[data.media.key] : '';
  return (
    <section className={`compare-card is-${role}`}>
      <header className="compare-head">
        <span className="compare-role">{title}</span>
        <EvidenceBadge type={data.evidenceType} missingLabel={data.missingLabel} partialFix={data.partialFix} />
      </header>
      {data.context ? <p className="compare-context">{data.context}</p> : null}
      <blockquote className="compare-quote">{data.quote}</blockquote>
      {data.note ? <p className="compare-note">{data.note}</p> : null}
      <EvidenceFigure media={data.media} src={src} onZoom={onZoom} />
    </section>
  );
}

function CaseDetail({ item, index, total, images, onSelectIndex, onZoom }) {
  const sheetMedia = item.evidenceSheet?.media;
  const sheetSrc = sheetMedia ? images[sheetMedia.key] : '';
  const limitMedia = item.limitation?.media;
  const limitSrc = limitMedia ? images[limitMedia.key] : '';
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
            <span className="case-question-label">用户提问</span>
            <p>{item.question}</p>
          </div>
        ) : null}
      </header>

      <div className="compare-grid">
        <ComparisonCard role="before" title="修复前" data={item.before} images={images} onZoom={onZoom} />
        <ComparisonCard role="after" title="修复后" data={item.after} images={images} onZoom={onZoom} />
      </div>

      {item.evidenceSheet ? (
        <section className="case-evidence-sheet" aria-label={item.evidenceSheet.title}>
          <div className="case-evidence-sheet-head">
            <h4>{item.evidenceSheet.title}</h4>
            <span className={`media-kind-badge tone-${MEDIA_KIND_TONES[sheetMedia?.kind] || 'code'}`}>
              {sheetMedia?.kind}
            </span>
          </div>
          {item.evidenceSheet.summary ? <p className="case-evidence-summary">{item.evidenceSheet.summary}</p> : null}
          <EvidenceFigure media={sheetMedia} src={sheetSrc} onZoom={onZoom} variant="sheet" />
        </section>
      ) : null}

      {item.limitation ? (
        <aside className="case-limitation" aria-label="已知局限">
          <div className="case-limitation-head">
            <strong>已知局限（尚未修复）</strong>
            <EvidenceBadge type={item.limitation.evidenceType} />
          </div>
          <p>{item.limitation.text}</p>
          <EvidenceFigure media={limitMedia} src={limitSrc} onZoom={onZoom} variant="limitation" />
        </aside>
      ) : null}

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

function CaseShowcase({ activeCaseId, onSelectCase, images, onZoom }) {
  const index = Math.max(0, CASES.findIndex(c => c.id === activeCaseId));
  const current = CASES[index] || CASES[0];
  const railRef = React.useRef(null);

  React.useEffect(() => {
    const activeEl = railRef.current?.querySelector('.case-rail-item.is-active');
    activeEl?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [activeCaseId]);

  return (
    <section className="showcase-section" aria-labelledby="showcase-cases-heading">
      <header className="showcase-intro">
        <p className="showcase-eyebrow">真实缺陷复盘 · 7 组前后对比</p>
        <h2 id="showcase-cases-heading">对话测试案例</h2>
        <p className="showcase-lead">
          记录开发过程中实际暴露的对话问题、修复前后回答对比与可追溯图示证据；每项均单独标注截图、重放、评测或日志来源。
        </p>
      </header>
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
              </button>
            );
          })}
        </nav>
        <CaseDetail
          item={current}
          index={index}
          total={CASES.length}
          images={images}
          onSelectIndex={nextIdx => onSelectCase(CASES[nextIdx].id)}
          onZoom={onZoom}
        />
      </div>
    </section>
  );
}

function ShowcaseTopbar({ view, onSwitch, onClose, onTabKeyDown }) {
  return (
    <header className="showcase-topbar">
      <div className="showcase-topbar-inner">
        <div className="showcase-topbar-brand">
          <img className="mark showcase-mark" src={ECHO_LOGO_URL} alt="" aria-hidden="true" width={30} height={30} decoding="async" />
          <div className="showcase-switcher" role="tablist" aria-label="展示视图切换" onKeyDown={onTabKeyDown}>
            <button
              type="button"
              role="tab"
              id="tab-features"
              aria-selected={view === 'features'}
              className={`showcase-tab${view === 'features' ? ' is-active' : ''}`}
              onClick={() => onSwitch('features')}
            >
              <span>功能介绍</span>
              <span className="showcase-tab-count mono">8</span>
            </button>
            <button
              type="button"
              role="tab"
              id="tab-cases"
              aria-selected={view === 'cases'}
              className={`showcase-tab${view === 'cases' ? ' is-active' : ''}`}
              onClick={() => onSwitch('cases')}
            >
              <span>对话测试案例</span>
              <span className="showcase-tab-count mono">7</span>
            </button>
          </div>
        </div>
        <button type="button" className="secondary showcase-close" onClick={onClose}>
          <Icon name="close" />
          <span>返回对话</span>
        </button>
      </div>
    </header>
  );
}

function ShowcaseLightbox({ zoomed, onClose }) {
  const closeBtnRef = React.useRef(null);
  React.useEffect(() => {
    if (zoomed) closeBtnRef.current?.focus?.();
  }, [zoomed]);
  if (!zoomed) return null;
  const tone = MEDIA_KIND_TONES[zoomed.kind] || 'code';
  return (
    <div
      className="showcase-lightbox"
      role="dialog"
      aria-modal="true"
      aria-labelledby="showcase-lightbox-title"
      onClick={onClose}
    >
      <div className="showcase-lightbox-card" onClick={e => e.stopPropagation()}>
        <div className="showcase-lightbox-bar">
          <div className="showcase-lightbox-meta">
            {zoomed.kind ? <span className={`media-kind-badge tone-${tone}`}>{zoomed.kind}</span> : null}
            <span id="showcase-lightbox-title" className="showcase-lightbox-title">{zoomed.caption}</span>
          </div>
          <button ref={closeBtnRef} type="button" className="secondary showcase-lightbox-close" onClick={onClose}>
            <Icon name="close" />
            <span>关闭大图</span>
          </button>
        </div>
        {zoomed.source ? <code className="media-source mono">{zoomed.source}</code> : null}
        <img src={zoomed.src} alt={zoomed.alt || zoomed.caption} />
      </div>
    </div>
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
    </div>,
    headerEl,
  );
}

function useShowcaseDialogSync(dialogRef, surfaceRef, contentRef, view, zoomed) {
  React.useEffect(() => {
    if (contentRef.current) contentRef.current.inert = Boolean(zoomed);
  }, [contentRef, zoomed]);

  React.useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (view) {
      if (!dlg.open) {
        if (typeof dlg.showModal === 'function') dlg.showModal();
        else dlg.setAttribute('open', '');
      }
      if (surfaceRef.current) surfaceRef.current.scrollTop = 0;
    } else if (dlg.open) {
      if (typeof dlg.close === 'function') dlg.close();
      else dlg.removeAttribute('open');
    }
  }, [dialogRef, surfaceRef, view]);
}

export function ShowcaseWorkspace({ headerEl, overlayEl }) {
  const [view, setView] = React.useState(null);
  const [activeCaseId, setActiveCaseId] = React.useState('C1');
  const [zoomed, setZoomed] = React.useState(null);
  const dialogRef = React.useRef(null);
  const surfaceRef = React.useRef(null);
  const contentRef = React.useRef(null);
  const triggerRef = React.useRef(null);
  const zoomTriggerRef = React.useRef(null);
  const images = useShowcaseImages(Boolean(view));
  useShowcaseDialogSync(dialogRef, surfaceRef, contentRef, view, zoomed);

  const openZoom = React.useCallback((media, triggerEl) => {
    zoomTriggerRef.current = triggerEl ?? null;
    setZoomed(media);
  }, []);

  const closeZoom = React.useCallback(() => {
    setZoomed(null);
    nextFrame(() => zoomTriggerRef.current?.focus?.());
  }, []);

  const openView = React.useCallback((nextView, event) => {
    triggerRef.current = event?.currentTarget ?? null;
    setZoomed(null);
    setView(nextView);
  }, []);

  const switchView = React.useCallback(nextView => {
    setView(nextView);
    if (surfaceRef.current) surfaceRef.current.scrollTop = 0;
  }, []);

  const closeView = React.useCallback(() => {
    setZoomed(null);
    setView(null);
    const dlg = dialogRef.current;
    if (dlg?.open && typeof dlg.close === 'function') dlg.close();
    triggerRef.current?.focus?.();
  }, []);

  const onTabKeyDown = event => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const nextView = view === 'features' ? 'cases' : 'features';
    switchView(nextView);
    nextFrame(() => document.querySelector(nextView === 'features' ? '#tab-features' : '#tab-cases')?.focus?.());
  };

  const onDialogCancel = event => {
    event.preventDefault();
    if (zoomed) closeZoom();
    else closeView();
  };

  const dialog = overlayEl ? createPortal(
    <dialog
      ref={dialogRef}
      className="showcase-dialog"
      aria-label={view === 'cases' ? '对话测试案例' : '功能介绍'}
      onCancel={onDialogCancel}
      onClick={e => { if (e.target === dialogRef.current) closeView(); }}
    >
      {view ? (
        <div ref={surfaceRef} className="showcase-surface">
          <div ref={contentRef} className="showcase-surface-content">
            <ShowcaseTopbar view={view} onSwitch={switchView} onClose={closeView} onTabKeyDown={onTabKeyDown} />
            <div className="showcase-body">
              {view === 'features' ? (
                <FeatureGrid onJumpCase={id => { setActiveCaseId(id); switchView('cases'); }} />
              ) : (
                <CaseShowcase activeCaseId={activeCaseId} onSelectCase={setActiveCaseId} images={images} onZoom={openZoom} />
              )}
            </div>
          </div>
          <ShowcaseLightbox zoomed={zoomed} onClose={closeZoom} />
        </div>
      ) : null}
    </dialog>,
    overlayEl,
  ) : null;

  return <><ShowcaseHeaderTriggers headerEl={headerEl} onOpen={openView} />{dialog}</>;
}
