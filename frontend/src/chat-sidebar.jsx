import React from 'react';
import { createPortal } from 'react-dom';
import { Button, Drawer, Dropdown, Modal } from 'antd';
import { Conversations } from '@ant-design/x';
import { ECHO_LOGO_URL } from './brand.js';
import { threadLabel } from './chat-api.js';

const ICONS = {
  close: 'M4.25 4.25l7.5 7.5m0-7.5-7.5 7.5',
  plus: 'M8 3.25v9.5M3.25 8h9.5',
  more: 'M3.5 8a1 1 0 1 0 0-.01M8 8a1 1 0 1 0 0-.01M12.5 8a1 1 0 1 0 0-.01',
  pin: 'M9.75 2.5 13.5 6.25l-1.5 1.5-1.25-.4-2.3 2.3.5 2.1-1.15 1.15-2.15-2.15-2.9 2.9-.75-.75 2.9-2.9-2.15-2.15 1.15-1.15 2.1.5 2.3-2.3-.4-1.25 1.5-1.5Z',
  trash: 'M3.5 4.75h9m-7.5 0 .65 8a1.25 1.25 0 0 0 1.25 1.15h2.2a1.25 1.25 0 0 0 1.25-1.15l.65-8M6.25 4.75V3.5a1 1 0 0 1 1-1h1.5a1 1 0 0 1 1 1v1.25',
};

const DELETE_MODAL_CLASS_NAMES = {
  root: 'account-modal-root',
  mask: 'account-modal-mask',
  wrapper: 'account-modal-wrap',
  container: 'account-modal-container',
  header: 'account-modal-header',
  title: 'account-modal-title',
  body: 'account-modal-body',
};

function drawerClassNames(open) {
  return {
    root: open ? 'chat-nav-drawer-root is-open' : 'chat-nav-drawer-root',
    mask: 'chat-nav-drawer-mask',
    wrapper: 'chat-nav-drawer-wrap',
    section: 'chat-nav-drawer-section',
    header: 'chat-nav-drawer-header',
    title: 'chat-nav-drawer-title',
    close: 'chat-nav-drawer-close',
    body: 'chat-nav-drawer-body',
  };
}

function SidebarIcon({ name, className = 'sidebar-glyph' }) {
  return (
    <span className={className} aria-hidden="true">
      <svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true">
        <path d={ICONS[name]} stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  );
}

function SidebarListStatus({ state, onRetryThreads }) {
  if (state.threads.length > 0) return null;
  if (state.threadsState === 'loading') {
    return (
      <div className="sidebar-state is-loading" role="status" aria-live="polite">
        <div className="sidebar-skeleton-list" aria-hidden="true">
          <span className="sidebar-skeleton-row is-wide" />
          <span className="sidebar-skeleton-row is-mid" />
          <span className="sidebar-skeleton-row is-short" />
        </div>
        <p className="sidebar-state-caption">正在加载对话列表…</p>
      </div>
    );
  }
  if (state.threadsState === 'empty') {
    return (
      <div className="sidebar-state is-empty">
        <p className="sidebar-state-title">暂无历史对话</p>
        <p className="sidebar-state-desc">发条消息开始提问，发送后将自动保存在这里。</p>
      </div>
    );
  }
  if (state.threadsState !== 'error' && state.threadsState !== 'forbidden') return null;
  const forbidden = state.threadsState === 'forbidden';
  return (
    <div className={`sidebar-state ${forbidden ? 'is-forbidden' : 'is-error'}`} role="alert">
      <p className="sidebar-state-title">{forbidden ? '无法查看对话列表' : '对话列表加载失败'}</p>
      <p className="sidebar-state-desc">{state.threadsError}</p>
      {!forbidden && onRetryThreads ? (
        <Button type="primary" className="sidebar-retry-btn" onClick={onRetryThreads}>重新加载</Button>
      ) : null}
    </div>
  );
}

function SidebarRefreshNotice({ error, onRetryThreads }) {
  if (!error) return null;
  return (
    <div className="sidebar-refresh-error" role="alert">
      <p className="sidebar-refresh-error-text">{error}</p>
      {onRetryThreads ? (
        <Button type="default" size="small" className="sidebar-refresh-retry-btn" onClick={onRetryThreads}>
          重试刷新
        </Button>
      ) : null}
    </div>
  );
}

function ThreadRowMenu({ thread, label, isRunning, isPinning, open, onOpenChange, onPinThread, onRequestDeleteThread }) {
  const menuItems = [
    {
      key: 'pin',
      label: thread.pinned ? '取消置顶' : '置顶对话',
      icon: <SidebarIcon name="pin" className="thread-menu-icon" />,
      className: isPinning ? 'is-disabled' : undefined,
      disabled: isPinning,
    },
    { type: 'divider', className: 'thread-dropdown-divider' },
    {
      key: 'delete',
      label: '删除对话',
      title: isRunning ? '请先停止生成后再删除' : '删除对话',
      icon: <SidebarIcon name="trash" className="thread-menu-icon" />,
      className: isRunning ? 'is-danger is-disabled' : 'is-danger',
      danger: true,
      disabled: isRunning,
    },
  ];
  return (
    <span
      className="chat-thread-menu-wrap"
      onClick={event => event.stopPropagation()}
      onKeyDown={event => event.stopPropagation()}
    >
      <Dropdown
        trigger={['click']}
        placement="bottomRight"
        transitionName=""
        destroyOnHidden
        open={open}
        onOpenChange={onOpenChange}
        getPopupContainer={node => node.parentElement || document.body}
        classNames={{
          root: open ? 'thread-dropdown-root is-open' : 'thread-dropdown-root',
          item: 'thread-dropdown-item',
          itemIcon: 'thread-menu-icon',
        }}
        menu={{
          rootClassName: 'thread-dropdown-menu',
          items: menuItems,
          onClick: ({ key, domEvent }) => {
            domEvent?.stopPropagation?.();
            onOpenChange(false);
            if (key === 'pin') onPinThread?.(thread.id, !thread.pinned);
            if (key === 'delete' && !isRunning) onRequestDeleteThread?.(thread);
          },
        }}
      >
        <Button
          type="text"
          className="chat-thread-menu-trigger"
          aria-label={`对话操作：${label}`}
          aria-haspopup="menu"
          aria-expanded={open}
          title="更多操作"
          icon={<SidebarIcon name="more" className="sidebar-menu-glyph" />}
          onClick={event => event.stopPropagation()}
          onKeyDown={event => event.stopPropagation()}
        />
      </Dropdown>
    </span>
  );
}

function buildThreadItem(thread, {
  activeThreadId, runningSet, openMenuId, pinningThreadId,
  setOpenMenuId, onSelectThread, onPinThread, onRequestDeleteThread,
}) {
  const label = threadLabel(thread);
  const active = thread.id === activeThreadId;
  const isRunning = thread.status === 'running' || runningSet.has(thread.id);
  const menuOpen = openMenuId === thread.id;
  return {
    key: thread.id,
    label: (
      <span className="chat-thread-row">
        {thread.pinned ? <SidebarIcon name="pin" className="sidebar-pin-glyph" /> : null}
        <span className="chat-thread-label-text">{label}</span>
        <span className="chat-thread-tail">
          {isRunning ? (
            <span className="chat-thread-spinner" role="status" aria-label="正在生成" title="正在生成" />
          ) : null}
          <ThreadRowMenu
            thread={thread}
            label={label}
            isRunning={isRunning}
            isPinning={pinningThreadId === thread.id}
            open={menuOpen}
            onOpenChange={open => setOpenMenuId(open ? thread.id : null)}
            onPinThread={onPinThread}
            onRequestDeleteThread={onRequestDeleteThread}
          />
        </span>
      </span>
    ),
    title: label,
    tabIndex: 0,
    role: 'button',
    className: menuOpen ? 'is-menu-open' : undefined,
    'aria-current': active ? 'true' : undefined,
    'data-thread-id': thread.id,
    'data-pinned': thread.pinned ? 'true' : 'false',
    'data-running': isRunning ? 'true' : 'false',
    onKeyDown: event => {
      if (event.target !== event.currentTarget) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        onSelectThread(thread.id);
      }
    },
  };
}

function SidebarThreadsPanel({
  ConversationsComp, state, onSelectThread, onNewThread, onRetryThreads, onPinThread, onRequestDeleteThread,
}) {
  const [openMenuId, setOpenMenuId] = React.useState(null);
  const runningSet = React.useMemo(() => new Set(state.runningThreadIds || []), [state.runningThreadIds]);

  React.useEffect(() => {
    if (openMenuId && !state.threads.some(item => item.id === openMenuId)) setOpenMenuId(null);
  }, [openMenuId, state.threads]);

  const items = state.threads.map(thread => buildThreadItem(thread, {
    activeThreadId: state.activeThreadId,
    runningSet,
    openMenuId,
    pinningThreadId: state.pinningThreadId,
    setOpenMenuId,
    onSelectThread,
    onPinThread,
    onRequestDeleteThread,
  }));

  return (
    <>
      <ConversationsComp
        aria-label="历史对话列表"
        items={items}
        activeKey={state.activeThreadId || ''}
        onActiveChange={key => onSelectThread(key)}
        creation={{
          label: '新建对话',
          icon: <SidebarIcon name="plus" />,
          onClick: onNewThread,
        }}
        classNames={{
          root: 'chat-conversations',
          creation: 'chat-new-thread-btn',
          item: 'chat-thread-item',
        }}
      />
      {state.threadActionError ? (
        <p className="sidebar-action-error" role="alert">{state.threadActionError}</p>
      ) : null}
      {state.threads.length > 0 ? (
        <SidebarRefreshNotice error={state.threadsRefreshError} onRetryThreads={onRetryThreads} />
      ) : null}
      <SidebarListStatus state={state} onRetryThreads={onRetryThreads} />
    </>
  );
}

function DeleteThreadModal({ modalEl, target, deleting, error, onConfirm, onCancel }) {
  const title = target ? threadLabel(target) : '';
  return (
    <Modal
      open={Boolean(target)}
      title="删除对话？"
      centered
      destroyOnHidden
      transitionName=""
      maskTransitionName=""
      footer={null}
      onCancel={() => { if (!deleting) onCancel?.(); }}
      getContainer={modalEl ? () => modalEl : undefined}
      classNames={DELETE_MODAL_CLASS_NAMES}
    >
      <div className="thread-delete-modal-body">
        <p className="thread-delete-desc">
          将永久删除「{title}」中的提问与回复，且无法恢复。账号级提醒不受影响。
        </p>
        {error ? <p className="field-error" role="alert">{error}</p> : null}
        <div className="account-modal-actions">
          <Button type="default" className="secondary" disabled={deleting} onClick={onCancel}>
            取消
          </Button>
          <Button
            type="primary"
            danger
            className="thread-delete-confirm-btn"
            loading={deleting}
            disabled={deleting}
            onClick={() => target && onConfirm?.(target.id)}
          >
            {deleting ? '正在删除…' : '确认删除'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

export function ChatSidebar({
  sidebarBodyEl, drawerEl, mainEl, modalEl, navToggleRef, state,
  onSelectThread, onNewThread, onRetryThreads, onToggleDrawer,
  onPinThread, onRequestDeleteThread, onConfirmDeleteThread, onCancelDeleteThread,
  ConversationsComp = Conversations,
}) {
  const wasOpenRef = React.useRef(false);

  React.useEffect(() => {
    if (mainEl) mainEl.inert = Boolean(state.drawerOpen);
    if (!state.drawerOpen && wasOpenRef.current) navToggleRef?.current?.focus?.();
    wasOpenRef.current = state.drawerOpen;
    return () => { if (mainEl) mainEl.inert = false; };
  }, [mainEl, navToggleRef, state.drawerOpen]);

  React.useEffect(() => {
    if (!state.drawerOpen || typeof window === 'undefined' || !window.matchMedia) return undefined;
    const mq = window.matchMedia('(min-width: 48.0625rem)');
    const onResize = event => { if (event.matches) onToggleDrawer(false); };
    mq.addEventListener?.('change', onResize);
    return () => mq.removeEventListener?.('change', onResize);
  }, [state.drawerOpen, onToggleDrawer]);

  const threadsPanel = (
    <SidebarThreadsPanel
      ConversationsComp={ConversationsComp}
      state={state}
      onSelectThread={onSelectThread}
      onNewThread={onNewThread}
      onRetryThreads={onRetryThreads}
      onPinThread={onPinThread}
      onRequestDeleteThread={onRequestDeleteThread}
    />
  );
  const drawerBrand = (
    <div className="brand">
      <img className="mark" src={ECHO_LOGO_URL} alt="" aria-hidden="true" width={28} height={28} decoding="async" />
      <div className="brand-copy">
        <span>回声</span>
        <small>知识问答 · 政策检索</small>
      </div>
    </div>
  );

  return (
    <>
      {sidebarBodyEl && !state.drawerOpen ? createPortal(threadsPanel, sidebarBodyEl) : null}
      <Drawer
        open={state.drawerOpen}
        placement="left"
        size={288}
        keyboard
        mask
        destroyOnHidden
        title={drawerBrand}
        closable={{ 'aria-label': '关闭对话列表', placement: 'end' }}
        closeIcon={<SidebarIcon name="close" />}
        onClose={() => onToggleDrawer(false)}
        getContainer={drawerEl ? () => drawerEl : undefined}
        classNames={drawerClassNames(state.drawerOpen)}
      >
        {threadsPanel}
      </Drawer>
      <DeleteThreadModal
        modalEl={modalEl}
        target={state.deleteTarget}
        deleting={state.deletingThread}
        error={state.deleteError}
        onConfirm={onConfirmDeleteThread}
        onCancel={onCancelDeleteThread}
      />
    </>
  );
}
