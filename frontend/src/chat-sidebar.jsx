import React from 'react';
import { createPortal } from 'react-dom';
import { Button, Drawer } from 'antd';
import { Conversations } from '@ant-design/x';
import { ECHO_LOGO_URL } from './brand.js';
import { threadLabel } from './chat-api.js';

const ICONS = {
  close: 'M4.25 4.25l7.5 7.5m0-7.5-7.5 7.5',
  plus: 'M8 3.25v9.5M3.25 8h9.5',
};

const DRAWER_CLASS_NAMES = {
  root: 'chat-nav-drawer-root',
  mask: 'chat-nav-drawer-mask',
  wrapper: 'chat-nav-drawer-wrap',
  section: 'chat-nav-drawer-section',
  header: 'chat-nav-drawer-header',
  title: 'chat-nav-drawer-title',
  close: 'chat-nav-drawer-close',
  body: 'chat-nav-drawer-body',
};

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
        <p className="sidebar-state-desc">发条消息或点击上方新建对话即可开始。</p>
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

function SidebarThreadsPanel({ state, onSelectThread, onNewThread, onRetryThreads }) {
  const items = state.threads.map(thread => {
    const label = threadLabel(thread);
    const active = thread.id === state.activeThreadId;
    return {
      key: thread.id,
      label,
      title: label,
      tabIndex: 0,
      role: 'button',
      'aria-current': active ? 'true' : undefined,
      'data-thread-id': thread.id,
      onKeyDown: event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onSelectThread(thread.id);
        }
      },
    };
  });
  return (
    <>
      <Conversations
        aria-label="历史对话列表"
        items={items}
        activeKey={state.activeThreadId || undefined}
        onActiveChange={key => onSelectThread(key)}
        creation={{
          label: state.creatingThread ? '正在新建…' : '新建对话',
          icon: <SidebarIcon name="plus" />,
          disabled: state.creatingThread,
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
      <SidebarListStatus state={state} onRetryThreads={onRetryThreads} />
    </>
  );
}

export function ChatSidebar({
  sidebarBodyEl, drawerEl, mainEl, navToggleRef, state,
  onSelectThread, onNewThread, onRetryThreads, onToggleDrawer,
}) {
  const wasOpenRef = React.useRef(false);

  React.useEffect(() => {
    if (mainEl) mainEl.inert = Boolean(state.drawerOpen);
    if (!state.drawerOpen && wasOpenRef.current) {
      navToggleRef?.current?.focus?.();
    }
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
      state={state}
      onSelectThread={onSelectThread}
      onNewThread={onNewThread}
      onRetryThreads={onRetryThreads}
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
        classNames={DRAWER_CLASS_NAMES}
      >
        {threadsPanel}
      </Drawer>
    </>
  );
}
