import React from 'react';
import { Button } from 'antd';
import { formatCitationLocation, sliceCitationPassage } from './chat-citation.js';

const BACK_GLYPH = 'M10.5 3.5 6 8l4.5 4.5';
const ALERT_GLYPH = 'M8 5.25v3.5M8 11.25h.01M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2Z';
const EMPTY_GLYPH = 'M4 3.5h5.5L12 6v6.5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-9Z';

function SmallGlyph({ path }) {
  return (
    <span className="citation-glyph" aria-hidden="true">
      <svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true">
        <path d={path} stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  );
}

function CitationLoadingCard() {
  return (
    <section className="citation-card citation-loading" role="status" aria-live="polite" aria-busy="true">
      <div className="citation-skeleton" aria-hidden="true">
        <span className="citation-skeleton-line is-title" />
        <span className="citation-skeleton-line is-meta" />
        <div className="citation-skeleton-divider" />
        <span className="citation-skeleton-line is-full" />
        <span className="citation-skeleton-line is-full" />
        <span className="citation-skeleton-line is-mid" />
      </div>
      <p className="citation-loading-caption">正在读取引用原文…</p>
    </section>
  );
}

function CitationStatusCard({ status, error, onRetry, onBack }) {
  const isEmpty = status === 'empty';
  const isForbidden = status === 'forbidden';
  const isNotFound = status === 'not_found';
  const isInvalid = status === 'invalid';

  let title = '原文加载失败';
  let desc = error || '暂时无法读取该引用原文，请稍后重试。';
  if (isEmpty) {
    title = '暂无原文正文';
    desc = '该资料片段暂不包含可展示的文字内容。';
  } else if (isForbidden) {
    title = '无权查看该资料片段';
    desc = error || '当前账号没有查看此引用原文的权限。';
  } else if (isNotFound) {
    title = '无法查看该引用原文';
    desc = error || '该资料片段不存在、已被删除，或当前访问权限已撤销。';
  } else if (isInvalid) {
    title = '引用链接无效';
    desc = '链接中的文档或片段编号格式不正确，无法定位原文。';
  }

  const showRetry = !isForbidden && !isInvalid && Boolean(onRetry);
  const retryPrimary = status === 'error';

  return (
    <section
      className={`citation-card citation-state is-${status}`}
      role={isEmpty ? 'status' : 'alert'}
    >
      <span className="citation-state-mark" aria-hidden="true">
        <SmallGlyph path={isEmpty ? EMPTY_GLYPH : ALERT_GLYPH} />
      </span>
      <h1 className="citation-state-title">{title}</h1>
      <p className="citation-state-desc">{desc}</p>
      <div className="citation-state-actions">
        {showRetry ? (
          <Button
            type={retryPrimary ? 'primary' : 'default'}
            className={retryPrimary ? 'primary citation-retry-btn' : 'secondary citation-retry-btn'}
            onClick={onRetry}
          >
            {retryPrimary ? '重试' : '重新加载'}
          </Button>
        ) : null}
        <Button
          type={retryPrimary ? 'default' : 'primary'}
          className={retryPrimary ? 'secondary citation-return-btn' : 'primary citation-return-btn'}
          onClick={onBack}
        >
          返回对话
        </Button>
      </div>
    </section>
  );
}

function CitationPassageCard({ fragment, request }) {
  const markRef = React.useRef(null);
  const locationLabel = formatCitationLocation(fragment);
  const slice = sliceCitationPassage(fragment.text, request);
  const showOrdinalMeta = Boolean(fragment.ordinal && (fragment.page || fragment.lineStart));

  React.useEffect(() => {
    const node = markRef.current;
    if (!node || typeof node.scrollIntoView !== 'function') return;
    const reduced = typeof window !== 'undefined'
      && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
    try {
      node.scrollIntoView({ block: 'center', behavior: reduced ? 'auto' : 'smooth' });
    } catch {
      node.scrollIntoView();
    }
  }, [fragment.documentId, fragment.ordinal, request?.start, request?.end]);

  let hintText = '';
  if (slice.highlighted) hintText = '已定位并高亮对应条款';
  else if (slice.reason === 'missing_range') hintText = '当前链接未指定条款范围，已展示完整原文片段。';
  else if (slice.reason === 'out_of_range' || slice.reason === 'invalid_range') {
    hintText = '链接中的条款定位与当前原文不匹配，已展示完整原文片段。';
  }

  return (
    <article className="citation-card citation-article" aria-labelledby="citation-doc-title">
      <header className="citation-header">
        <h1 id="citation-doc-title" className="citation-doc-title">{fragment.filename}</h1>
        <div className="citation-meta" aria-label="来源位置">
          <span className="citation-loc-tag">{locationLabel}</span>
          {showOrdinalMeta ? <span className="citation-meta-item">片段 #{fragment.ordinal}</span> : null}
          {fragment.folderPath.length ? (
            <span className="citation-meta-item">目录：{fragment.folderPath.join(' / ')}</span>
          ) : null}
          {fragment.sectionPath.length ? (
            <span className="citation-meta-item">章节：{fragment.sectionPath.join(' › ')}</span>
          ) : null}
        </div>
        {hintText ? (
          <p className={`citation-context-note ${slice.highlighted ? 'is-highlighted' : 'is-fallback'}`}>
            {slice.highlighted ? <span className="citation-swatch" aria-hidden="true" /> : null}
            <span>{hintText}</span>
          </p>
        ) : null}
      </header>
      <div className="citation-passage" data-citation-text="true">
        {slice.highlighted ? (
          <>
            {slice.before}
            <mark ref={markRef} className="citation-highlight" data-citation-highlight="true">
              {slice.match}
            </mark>
            {slice.after}
          </>
        ) : slice.before}
      </div>
    </article>
  );
}

export function CitationPreviewView({ citation, onBack, onRetry }) {
  if (!citation?.active) return null;
  const { status, fragment, request, error } = citation;
  const readyEmpty = status === 'ready' && (!fragment || sliceCitationPassage(fragment.text, request).empty);
  const effectiveStatus = readyEmpty ? 'empty' : status;

  return (
    <main id="citation-preview" className="citation-page" aria-label="原文引用预览">
      <div className="citation-shell">
        <div className="citation-topbar">
          <Button
            type="default"
            className="secondary citation-back-btn"
            icon={<SmallGlyph path={BACK_GLYPH} />}
            onClick={onBack}
          >
            返回对话
          </Button>
          <span className="citation-eyebrow">原文引用预览</span>
        </div>
        {effectiveStatus === 'loading' ? <CitationLoadingCard /> : null}
        {effectiveStatus === 'ready' && fragment ? (
          <CitationPassageCard fragment={fragment} request={request} />
        ) : null}
        {['empty', 'error', 'forbidden', 'not_found', 'invalid'].includes(effectiveStatus) ? (
          <CitationStatusCard status={effectiveStatus} error={error} onRetry={onRetry} onBack={onBack} />
        ) : null}
      </div>
    </main>
  );
}
