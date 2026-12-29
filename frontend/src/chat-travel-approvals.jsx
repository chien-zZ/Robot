import React from 'react';
import { createPortal } from 'react-dom';
import { Button, Drawer } from 'antd';
import { createRequestUuid } from './chat-api.js';
import {
  approveTravelDraft, DRAFT_NUMBER_RE, fetchTravelApprovalDetail, fetchTravelApprovals, TRAVEL_RECEIPT_LABELS,
} from './chat-travel-api.js';
import { GroundedDraftContent, READONLY_COPY } from './chat-travel.jsx';

const IDLE = { refreshing: false, loadingMore: false };
const INIT_LIST = { state: 'idle', items: [], nextCursor: null, error: '', ...IDLE };
const INIT_DETAIL = { state: 'idle', data: null, error: '', actionError: '', notice: '', submitting: false, pendingEvent: null };
const PENDING_COPY = '审批写入结果待核对，审批已冻结，不会自动重试。可保留草稿编号并点击“刷新详情”核对结果。';
const LOST_COPY = '连接中断或响应未确认，请先点击“刷新详情”核对状态；如需确认原操作结果，可点击“重放本次审批”。';
const DRAWER_CLS = {
  mask: 'chat-nav-drawer-mask', wrapper: 'travel-approvals-drawer-wrap',
  section: 'chat-nav-drawer-section travel-approvals-drawer-section', header: 'chat-nav-drawer-header',
  title: 'travel-approvals-drawer-title', close: 'chat-nav-drawer-close', body: 'chat-nav-drawer-body travel-approvals-drawer-body',
};
const CLOSE_ICON = (
  <svg className="sidebar-glyph" viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true">
    <path d="M4.25 4.25l7.5 7.5m0-7.5-7.5 7.5" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" />
  </svg>
);

const ActBtn = React.forwardRef(({ primary, cls = '', ...props }, ref) => (
  <Button ref={ref} type={primary ? 'primary' : 'default'} size="small"
    className={`travel-approval-btn${primary ? ' is-primary' : ''} ${cls}`.trim()} {...props} />
));

function readApprovalParam() {
  try {
    const num = new URLSearchParams(window.location.search).get('approval') || '';
    return DRAFT_NUMBER_RE.test(num) ? num : '';
  } catch {
    return '';
  }
}

function writeApprovalParam(draftNumber) {
  try {
    const params = new URLSearchParams(window.location.search);
    if (draftNumber) params.set('approval', draftNumber);
    else params.delete('approval');
    const qs = params.toString();
    const next = `${window.location.pathname}${qs ? `?${qs}` : ''}${window.location.hash || ''}`;
    if (next !== `${window.location.pathname}${window.location.search}${window.location.hash || ''}`) {
      window.history?.replaceState?.(null, '', next);
    }
  } catch {}
}

function matchesPending(pending, draft) {
  return Boolean(
    pending && draft && pending.draftNumber === draft.draft_number
    && pending.expectedCheckpointVersion === draft.checkpoint_version
    && pending.draftVersion === draft.draft_version && pending.digest === draft.digest,
  );
}

function ApprovalListBody({ list, onRefresh, onLoadMore, onOpenDetail }) {
  const busy = list.state === 'loading' || list.refreshing || list.loadingMore;
  const blocked = list.state === 'forbidden' || (list.state === 'error' && !list.items.length);
  return (
    <div className="travel-approvals-pane" aria-label="待审批列表">
      <div className="travel-approvals-bar">
        <span className="travel-approvals-subtitle">已确认待审批草稿</span>
        {list.state !== 'forbidden' ? (
          <ActBtn cls="travel-approvals-refresh-btn" disabled={busy} onClick={onRefresh}>
            {list.refreshing ? '刷新中…' : '刷新列表'}
          </ActBtn>
        ) : null}
      </div>
      {list.state === 'loading' && !list.items.length ? <p className="travel-task-summary" role="status">正在加载待审批列表…</p> : null}
      {list.state === 'empty' || blocked ? (
        <div className={`travel-approvals-state is-${list.state}`} role={blocked ? 'alert' : undefined}>
          {list.state === 'empty'
            ? <><p className="travel-approvals-state-title">暂无待审批草稿</p><p className="travel-task-summary">当前没有分配给你的已确认差旅草稿。</p></>
            : <p className="travel-task-error">{list.error}</p>}
          {list.state === 'error' ? <ActBtn primary cls="travel-approvals-retry-btn" onClick={onRefresh}>重新加载</ActBtn> : null}
        </div>
      ) : null}
      {list.items.length ? (
        <ul className="travel-approval-list">
          {list.items.map(item => (
            <li key={item.draft_number} className="travel-approval-row" data-draft-number={item.draft_number}>
              <div className="travel-approval-row-info">
                <span className="travel-approval-number mono">{item.draft_number}</span>
                <span className="travel-draft-meta-inline">{TRAVEL_RECEIPT_LABELS[item.receipt_type] || item.receipt_type} · v{item.draft_version}</span>
              </div>
              <ActBtn cls="travel-approval-open-btn" onClick={() => onOpenDetail(item.draft_number)}>查看详情</ActBtn>
            </li>
          ))}
        </ul>
      ) : null}
      {list.error && list.items.length ? (
        <div className="travel-draft-error-row">
          <p className="travel-task-error" role="alert">{list.error}</p>
          <ActBtn cls="travel-approvals-retry-btn" onClick={list.nextCursor ? onLoadMore : onRefresh}>{list.nextCursor ? '重试加载更多' : '重新加载'}</ActBtn>
        </div>
      ) : null}
      {list.nextCursor && !list.error ? (
        <ActBtn cls="travel-approvals-more-btn" loading={list.loadingMore} disabled={list.loadingMore || list.refreshing} onClick={onLoadMore}>
          {list.loadingMore ? '正在加载…' : '加载更多'}
        </ActBtn>
      ) : null}
    </div>
  );
}

function ApprovalDetailBody({ draftNumber, detail, onBack, onRefresh, onApprove }) {
  const data = detail.data;
  const busy = detail.state === 'loading' || detail.state === 'refreshing';
  const canApprove = Boolean(data && data.status === 'confirmed' && !data.read_only && detail.state === 'ready');
  const approveLabel = detail.submitting ? '正在审批…' : (matchesPending(detail.pendingEvent, data) ? '重放本次审批' : '批准并提交工单');
  const isPending = data?.status === 'pending';
  const noticeText = isPending ? PENDING_COPY : detail.notice;
  return (
    <div className="travel-approvals-pane" aria-label="审批草稿详情">
      <div className="travel-approvals-bar">
        <ActBtn cls="travel-approval-back-btn" disabled={detail.submitting} onClick={onBack}>返回列表</ActBtn>
        {detail.state !== 'forbidden' ? (
          <ActBtn cls="travel-approval-detail-refresh-btn" disabled={busy || detail.submitting} onClick={() => onRefresh(draftNumber)}>
            {detail.state === 'refreshing' ? '刷新中…' : '刷新详情'}
          </ActBtn>
        ) : null}
      </div>
      <dl className="travel-task-meta"><div><dt>草稿编号</dt><dd className="mono">{draftNumber}</dd></div></dl>
      {detail.state === 'loading' && !data ? <p className="travel-task-summary" role="status">正在读取审批草稿与制度依据…</p> : null}
      {data ? (
        <div className="travel-draft-panel is-ready">
          <GroundedDraftContent draft={data} />
          {noticeText ? (
            <p className={`travel-approval-notice${isPending ? ' is-pending' : ''}`} role="status">{noticeText}</p>
          ) : null}
          {!isPending && data.read_only ? (
            <p className="travel-draft-readonly">{READONLY_COPY[data.status] || '当前草稿仅支持查阅。'}</p>
          ) : null}
          {canApprove ? (
            <>
              <p className="travel-draft-readonly">请核对以上清单与制度依据后，再显式决定是否批准并提交工单。</p>
              <div className="travel-draft-actions">
                <ActBtn primary cls="travel-approval-approve-btn" loading={detail.submitting} disabled={busy || detail.submitting} onClick={onApprove}>
                  {approveLabel}
                </ActBtn>
              </div>
            </>
          ) : null}
        </div>
      ) : null}
      {detail.actionError ? <p className="travel-task-error travel-approval-action-error" role="alert">{detail.actionError}</p> : null}
      {detail.error ? (
        <div className="travel-draft-error-row">
          <p className="travel-task-error" role="alert">{detail.error}</p>
          {detail.state !== 'forbidden' && detail.state !== 'not_found' ? (
            <ActBtn cls="travel-approval-detail-retry-btn" disabled={detail.submitting} onClick={() => onRefresh(draftNumber)}>重新加载</ActBtn>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

async function runTracked(refs, onUnauthorized, task, onError) {
  const seq = ++refs.seq;
  refs.ctrl?.abort();
  refs.ctrl = new AbortController();
  try {
    const data = await task(refs.ctrl.signal);
    if (seq !== refs.seq) return null;
    refs.ctrl = null;
    return data;
  } catch (err) {
    if (err?.name === 'AbortError' || seq !== refs.seq) return null;
    refs.ctrl = null;
    return err.status === 401 ? onUnauthorized() : (onError(err), null);
  }
}

async function loadApprovalList(ctx, { cursor = null, append = false } = {}) {
  ctx.refs.submitting = false;
  ctx.setList(p => ({
    ...p, state: append || p.items.length ? p.state : 'loading',
    refreshing: !append && p.items.length > 0, loadingMore: append, error: '',
  }));
  const data = await runTracked(ctx.refs, ctx.onUnauthorized, s => fetchTravelApprovals({ limit: 20, cursor }, s), err => {
    ctx.setList(p => (err.status === 403
      ? { state: 'forbidden', items: [], nextCursor: null, error: err.message || '当前账号无权查看差旅审批列表。', ...IDLE }
      : { ...p, state: p.items.length ? 'ready' : 'error', error: err.message || '加载待审批列表失败，请重试。', ...IDLE }));
  });
  if (!data) return;
  ctx.setList(prev => {
    const items = append ? [...prev.items, ...data.items.filter(n => !prev.items.some(e => e.draft_number === n.draft_number))] : data.items;
    return { state: items.length ? 'ready' : 'empty', items, nextCursor: data.next_cursor, error: '', ...IDLE };
  });
}

async function loadApprovalDetail(ctx, draftNumber, { keepActionError = '' } = {}) {
  ctx.refs.submitting = false;
  writeApprovalParam(draftNumber);
  ctx.setSelected(draftNumber);
  ctx.setDetail(p => ({
    ...p, state: p.data?.draft_number === draftNumber ? 'refreshing' : 'loading',
    error: '', actionError: keepActionError, notice: '', submitting: false,
  }));
  const data = await runTracked(ctx.refs, ctx.onUnauthorized, s => fetchTravelApprovalDetail(draftNumber, s), err => {
    if (err.status === 403 || err.status === 404) {
      const state = err.status === 403 ? 'forbidden' : 'not_found';
      const fb = state === 'forbidden' ? '当前账号无权查看该差旅草稿。' : '未找到该差旅草稿，可能已撤回、授权失效或依据不可读。';
      return ctx.setDetail({ ...INIT_DETAIL, state, error: err.message || fb });
    }
    ctx.setDetail(p => ({ ...p, state: p.data?.draft_number === draftNumber ? 'ready' : 'error', error: err.message || '读取审批草稿详情失败，请重试。' }));
  });
  if (!data) return;
  ctx.setDetail(p => ({
    state: 'ready', data, error: '', actionError: keepActionError, notice: '', submitting: false,
    pendingEvent: data.status === 'confirmed' && !data.read_only && matchesPending(p.pendingEvent, data) ? p.pendingEvent : null,
  }));
}

async function submitApproval(ctx, draftNumber, detail) {
  const d = detail.data;
  if (ctx.refs.submitting || !d || d.draft_number !== draftNumber || d.status !== 'confirmed' || d.read_only) return;
  const pending = matchesPending(detail.pendingEvent, d) ? detail.pendingEvent : {
    draftNumber, eventId: createRequestUuid(),
    expectedCheckpointVersion: d.checkpoint_version, draftVersion: d.draft_version, digest: d.digest,
  };
  const body = {
    eventId: pending.eventId, expectedCheckpointVersion: pending.expectedCheckpointVersion,
    draftVersion: pending.draftVersion, digest: pending.digest,
  };
  ctx.refs.submitting = true;
  ctx.setDetail(p => ({ ...p, submitting: true, pendingEvent: pending, error: '', actionError: '', notice: '' }));
  const data = await runTracked(ctx.refs, ctx.onUnauthorized, s => approveTravelDraft(draftNumber, body, s), err => {
    ctx.refs.submitting = false;
    if (err.status === 403 || err.status === 404) {
      const state = err.status === 403 ? 'forbidden' : 'not_found';
      const fb = state === 'forbidden' ? '当前账号无权审批该差旅草稿。' : '未找到该差旅草稿，可能已撤回、授权失效或依据不可读。';
      return ctx.setDetail({ ...INIT_DETAIL, state, error: err.message || fb });
    }
    if (err.status === 409) {
      ctx.setDetail(p => ({ ...p, submitting: false, pendingEvent: null }));
      return loadApprovalDetail(ctx, draftNumber, { keepActionError: err.message || '差旅草稿状态已变化，已刷新最新详情。' });
    }
    const lost = err.kind === 'network' || err.kind === 'invalid_response';
    if (lost || err.status === 503 || err.status === 429) {
      const msg = lost ? LOST_COPY : (err.message || '审批服务暂不可用，可先刷新详情或重放本次审批。');
      return ctx.setDetail(p => ({ ...p, submitting: false, pendingEvent: pending, actionError: msg }));
    }
    ctx.setDetail(p => ({ ...p, submitting: false, pendingEvent: null, actionError: err.message || '审批提交失败，请核对草稿后重试。' }));
  });
  ctx.refs.submitting = false;
  if (!data) return;
  const notice = data.status === 'pending' ? PENDING_COPY : '审批已通过，沙箱工单已生成。';
  ctx.setDetail({ state: 'ready', data, error: '', actionError: '', notice, submitting: false, pendingEvent: null });
}

export function TravelApprovalsWidget({ headerToolsEl, drawerEl, signedIn, sessionKey, onSessionExpired }) {
  const [open, setOpen] = React.useState(false);
  const [selected, setSelected] = React.useState('');
  const [list, setList] = React.useState(INIT_LIST);
  const [detail, setDetail] = React.useState(INIT_DETAIL);
  const triggerRef = React.useRef(null);
  const refs = React.useRef({ ctrl: null, seq: 0, submitting: false, wasSignedIn: false }).current;
  const abortAll = () => {
    refs.seq += 1;
    refs.ctrl?.abort();
    refs.ctrl = null;
    refs.submitting = false;
  };
  const onUnauthorized = () => {
    abortAll();
    writeApprovalParam('');
    setOpen(false);
    onSessionExpired?.({ error: '登录会话已过期，请重新登录。' });
  };
  const ctx = { refs, setList, setDetail, setSelected, onUnauthorized };
  const closeInbox = (restoreFocus = true) => {
    abortAll();
    writeApprovalParam('');
    setOpen(false);
    setSelected('');
    if (restoreFocus) setTimeout(() => triggerRef.current?.focus?.(), 0);
  };
  const showInbox = (shouldOpen = true) => {
    if (shouldOpen) setOpen(true);
    writeApprovalParam('');
    setSelected('');
    setDetail(INIT_DETAIL);
    loadApprovalList(ctx);
  };

  React.useEffect(() => {
    abortAll();
    setList(INIT_LIST);
    setDetail(INIT_DETAIL);
    if (!signedIn) {
      if (refs.wasSignedIn) writeApprovalParam('');
      refs.wasSignedIn = false;
      setOpen(false);
      setSelected('');
      return;
    }
    const switched = refs.wasSignedIn;
    refs.wasSignedIn = true;
    const restored = switched ? '' : readApprovalParam();
    if (restored) {
      setOpen(true);
      loadApprovalDetail(ctx, restored);
    } else {
      if (switched) writeApprovalParam('');
      setOpen(false);
      setSelected('');
    }
    return () => abortAll();
  }, [sessionKey, signedIn]);

  if (!signedIn) return null;
  const classNames = { ...DRAWER_CLS, root: open ? 'chat-nav-drawer-root is-open' : 'chat-nav-drawer-root' };
  return (
    <>
      {headerToolsEl ? createPortal(
        <ActBtn ref={triggerRef} cls="travel-approvals-trigger" onClick={() => showInbox(true)}>差旅审批</ActBtn>, headerToolsEl,
      ) : null}
      <Drawer open={open} placement="right" size={460} keyboard mask destroyOnHidden title="差旅审批"
        closable={{ 'aria-label': '关闭差旅审批', placement: 'end' }} closeIcon={CLOSE_ICON}
        onClose={() => closeInbox(true)} getContainer={drawerEl ? () => drawerEl : undefined} classNames={classNames}>
        {selected
          ? <ApprovalDetailBody draftNumber={selected} detail={detail} onRefresh={num => loadApprovalDetail(ctx, num)}
              onBack={() => showInbox(false)} onApprove={() => submitApproval(ctx, selected, detail)} />
          : <ApprovalListBody list={list} onRefresh={() => loadApprovalList(ctx)} onOpenDetail={num => loadApprovalDetail(ctx, num)}
              onLoadMore={() => loadApprovalList(ctx, { cursor: list.nextCursor, append: true })} />}
      </Drawer>
    </>
  );
}
