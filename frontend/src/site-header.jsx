import React from 'react';
import { createPortal } from 'react-dom';
import { Avatar, Button, Dropdown } from 'antd';
import { ECHO_LOGO_URL } from './brand.js';
import { accountDisplayName, accountInitial } from './chat-api.js';
import { isTemporaryAccount, temporaryBadgeLabel, temporaryExpiryState } from './temporary-access.js';
import { ShowcaseWorkspace } from './showcase-ui.jsx';
import { AccountModalHost, CONNECTIONS_TITLE } from './chat-account-modals.jsx';

const ICONS = {
  menu: 'M2.5 4.25h11M2.5 8h11M2.5 11.75h11',
  features: 'M2.5 3.5h4.2v4.2H2.5zm6.8 0h4.2v4.2H9.3zM2.5 9.3h4.2v4.2H2.5zm6.8 0h4.2v4.2H9.3z',
  cases: 'M3 4.5h10M3 8h6.5M3 11.5h4.5m4.2-1 1.6 1.6 3-3.2',
  history: 'M8 4.25V8l2.5 1.5M13.5 8a5.5 5.5 0 1 1-1.35-3.6M13.5 2.75v2.25h-2.25',
  profile: 'M8 7.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Zm-4.5 5.75a4.5 4.5 0 0 1 9 0',
  avatar: 'M2.75 4.75h2l1-1.5h4.5l1 1.5h2A1.25 1.25 0 0 1 14.5 6v6a1.25 1.25 0 0 1-1.25 1.25h-10.5'
    + 'A1.25 1.25 0 0 1 1.5 12V6a1.25 1.25 0 0 1 1.25-1.25ZM8 10.75a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z',
  password: 'M4.75 7.25V5.5a3.25 3.25 0 0 1 6.5 0v1.75m-7.5 0h8.5a1 1 0 0 1 1 1v4.5a1 1 0 0 1-1 1h-8.5a1 1 0 0 1-1-1v-4.5a1 1 0 0 1 1-1Z',
  console: 'M2.75 3.25h10.5a1 1 0 0 1 1 1v7.5a1 1 0 0 1-1 1H2.75a1 1 0 0 1-1-1v-7.5a1 1 0 0 1 1-1ZM6 3.5v9M8.5 6.5h3M8.5 9.5h2',
  external: 'M6.5 3.5h6v6M12.25 3.75 6 10M10.5 12.5H4.25A1.25 1.25 0 0 1 3 11.25V5A1.25 1.25 0 0 1 4.25 3.75H5.5',
  logout: 'M6 2.75H3.75A1.25 1.25 0 0 0 2.5 4v8a1.25 1.25 0 0 0 1.25 1.25H6m4-8.5L13.25 8 10 11.25M13 8H6',
  chevron: 'M5.25 6.5 8 9.25 10.75 6.5',
};

function HeaderIcon({ name, className = 'site-header-glyph' }) {
  return (
    <span className={className} aria-hidden="true">
      <svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true">
        <path d={ICONS[name]} stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  );
}

function isEditableControl(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.closest?.('.showcase-dialog')) return false;
  const tag = node.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(node.isContentEditable);
}

function canRestoreFocus(node) {
  if (!node?.isConnected || typeof node.focus !== 'function') return false;
  if (node.disabled || node.closest?.('[hidden]') || node.closest?.('[inert]')) return false;
  return true;
}

function accountMenuItems({ account, displayName, loggingOut, tempNowMs, crossEntry, connections }) {
  const isTemp = isTemporaryAccount(account);
  const email = typeof account?.email === 'string' ? account.email.trim() : '';
  const showSubEmail = Boolean(!isTemp && email && email !== displayName);
  const tempBadge = temporaryBadgeLabel(account);
  const expiry = isTemp ? temporaryExpiryState(account, tempNowMs) : null;
  const crossItem = crossEntry?.href
    ? {
      key: 'cross-entry',
      label: crossEntry.label,
      icon: <HeaderIcon name={crossEntry.icon || 'external'} className="account-menu-icon" />,
    }
    : null;

  const groupChildren = isTemp
    ? (crossItem ? [crossItem] : [])
    : [
      { key: 'profile', label: '个人资料', icon: <HeaderIcon name="profile" className="account-menu-icon" /> },
      { key: 'avatar', label: '更换头像', icon: <HeaderIcon name="avatar" className="account-menu-icon" /> },
      { key: 'password', label: '修改密码', icon: <HeaderIcon name="password" className="account-menu-icon" /> },
      ...(connections ? [{ key: 'connections', label: CONNECTIONS_TITLE, icon: <HeaderIcon name="external" className="account-menu-icon" /> }] : []),
    ];

  return [
    {
      type: 'group',
      key: 'identity-group',
      label: (
        <div className="account-dropdown-identity">
          <div className="account-dropdown-head">
            <span className="account-dropdown-name" title={displayName}>{displayName}</span>
            {isTemp ? <span className="account-dropdown-badge">{tempBadge}</span> : null}
          </div>
          {showSubEmail ? <span className="account-dropdown-email" title={email}>{email}</span> : null}
          {isTemp && expiry?.shortExpiry ? (
            <span className="account-dropdown-email">有效期至 {expiry.shortExpiry}</span>
          ) : null}
        </div>
      ),
      children: groupChildren,
    },
    ...(!isTemp && crossItem ? [{ type: 'divider', key: 'cross-entry-divider' }, crossItem] : []),
    { type: 'divider', key: 'logout-divider' },
    {
      key: 'logout',
      label: loggingOut ? '正在退出…' : '退出登录',
      icon: <HeaderIcon name="logout" className="account-menu-icon" />,
      danger: true,
      disabled: loggingOut,
    },
  ];
}

function HeaderAccountMenu({ account, profile, loggingOut, tempNowMs, crossEntry, onAccountAction, connections }) {
  const [menuOpen, setMenuOpen] = React.useState(false);
  const [avatarFailed, setAvatarFailed] = React.useState(false);
  const isTemp = isTemporaryAccount(account);
  const avatarUrl = isTemp ? '' : (profile?.avatarUrl || '');
  const accountKey = account?.id || account?.email || 'account';

  React.useEffect(() => { setAvatarFailed(false); }, [accountKey, avatarUrl]);

  const displayName = accountDisplayName(account, profile);
  const initial = accountInitial(account, profile);
  const menuItems = accountMenuItems({ account, displayName, loggingOut, tempNowMs, crossEntry, connections });

  return (
    <div className="site-account-wrap">
      <Dropdown
        trigger={['click']}
        placement="bottomRight"
        transitionName=""
        destroyOnHidden
        open={menuOpen}
        onOpenChange={setMenuOpen}
        getPopupContainer={node => node.parentElement || document.body}
        classNames={{ root: 'account-dropdown-root', item: 'account-dropdown-item' }}
        menu={{
          items: menuItems,
          onClick: ({ key }) => {
            setMenuOpen(false);
            onAccountAction(key);
          },
        }}
      >
        <Button
          type="text"
          className="chat-account-trigger site-account-trigger"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label={`账号菜单：${displayName}`}
        >
          <Avatar
            key={`${accountKey}:${avatarUrl || 'initial'}`}
            className="chat-account-avatar"
            size={30}
            src={!avatarFailed && avatarUrl ? avatarUrl : undefined}
            alt={displayName}
            onError={() => {
              setAvatarFailed(true);
              return false;
            }}
          >
            {initial}
          </Avatar>
          <span className="chat-account-meta">
            <span className="chat-account-name" title={displayName}>{displayName}</span>
          </span>
          <HeaderIcon name="chevron" className="chat-account-chevron" />
        </Button>
      </Dropdown>
    </div>
  );
}

function ShowcaseNav({ showcaseView, onCaptureFocus, onOpenShowcase }) {
  return (
    <nav className="site-public-nav" aria-label="产品与案例展示">
      <button
        type="button"
        className={`showcase-trigger${showcaseView === 'features' ? ' is-active' : ''}`}
        aria-pressed={showcaseView === 'features'}
        onPointerDown={onCaptureFocus}
        onClick={event => onOpenShowcase('features', event)}
      >
        <HeaderIcon name="features" className="showcase-trigger-icon" />
        <span>功能介绍</span>
      </button>
      <button
        type="button"
        className={`showcase-trigger${showcaseView === 'cases' ? ' is-active' : ''}`}
        aria-pressed={showcaseView === 'cases'}
        onPointerDown={onCaptureFocus}
        onClick={event => onOpenShowcase('cases', event)}
      >
        <HeaderIcon name="cases" className="showcase-trigger-icon" />
        <span>对话测试案例</span>
      </button>
      <button
        type="button"
        data-showcase-view="history"
        className={`showcase-trigger${showcaseView === 'history' ? ' is-active' : ''}`}
        aria-pressed={showcaseView === 'history'}
        onPointerDown={onCaptureFocus}
        onClick={event => onOpenShowcase('history', event)}
      >
        <HeaderIcon name="history" className="showcase-trigger-icon" />
        <span>修复历史</span>
      </button>
    </nav>
  );
}

export function SiteHeader({
  headerEl,
  brandTag = '',
  showNavToggle = false,
  navToggleId,
  navToggleClassName = 'chat-drawer-toggle',
  navToggleLabel = '打开导航菜单',
  navControls,
  navOpen = false,
  navToggleRef,
  onToggleNav,
  showcaseView,
  onCaptureFocus,
  onOpenShowcase,
  account,
  tempNowMs,
  ...menuProps
}) {
  if (!headerEl) return null;
  const hasAccount = Boolean(account);
  const expiry = hasAccount && isTemporaryAccount(account) ? temporaryExpiryState(account, tempNowMs) : null;
  const headerClass = [
    'site-header',
    hasAccount ? 'is-signed-in' : '',
    showNavToggle ? 'has-nav-toggle' : '',
  ].filter(Boolean).join(' ');

  return createPortal(
    <header className={headerClass}>
      <div className="site-header-inner">
        <div className="site-header-start">
          {showNavToggle ? (
            <Button
              ref={navToggleRef}
              type="text"
              id={navToggleId}
              className={navToggleClassName}
              aria-label={navToggleLabel}
              aria-controls={navControls}
              aria-expanded={navOpen}
              icon={<HeaderIcon name="menu" />}
              onClick={onToggleNav}
            />
          ) : null}
          <div className="brand site-brand">
            <img className="mark" src={ECHO_LOGO_URL} alt="" aria-hidden="true" width={28} height={28} decoding="async" />
            <span className="site-brand-name">回声</span>
            {brandTag ? <span className="site-brand-tag">{brandTag}</span> : null}
          </div>
        </div>
        <ShowcaseNav showcaseView={showcaseView} onCaptureFocus={onCaptureFocus} onOpenShowcase={onOpenShowcase} />
        <div className="site-header-end">
          {expiry?.warning ? (
            <span className="temp-expiry-pill" role="status" aria-live="polite" title={expiry.warningText}>
              <span className="temp-expiry-prefix">临时访问将于 </span>
              {expiry.minutesLeft} 分钟后到期
            </span>
          ) : null}
          {hasAccount ? (
            <HeaderAccountMenu
              key={account.id || account.email || 'account'}
              account={account}
              tempNowMs={tempNowMs}
              {...menuProps}
            />
          ) : null}
        </div>
      </div>
    </header>,
    headerEl,
  );
}

function useShowcase() {
  const [showcaseView, setShowcaseView] = React.useState(null);
  const capturedFocusRef = React.useRef(null);
  const triggerRef = React.useRef(null);
  const restoreFocusRef = React.useRef(null);

  const captureFocus = React.useCallback(() => {
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    capturedFocusRef.current = isEditableControl(active) ? active : null;
  }, []);

  const openShowcase = React.useCallback((nextView, event) => {
    const trigger = event?.currentTarget ?? null;
    triggerRef.current = trigger;
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    const preserved = canRestoreFocus(capturedFocusRef.current)
      ? capturedFocusRef.current
      : (active !== trigger && isEditableControl(active) ? active : trigger);
    restoreFocusRef.current = preserved;
    capturedFocusRef.current = null;
    setShowcaseView(nextView);
  }, []);

  const closeShowcase = React.useCallback(() => {
    setShowcaseView(null);
    const target = canRestoreFocus(restoreFocusRef.current) ? restoreFocusRef.current : triggerRef.current;
    restoreFocusRef.current = null;
    if (canRestoreFocus(target)) {
      try { target.focus({ preventScroll: true }); }
      catch { target.focus(); }
    }
  }, []);

  return { showcaseView, setShowcaseView, captureFocus, openShowcase, closeShowcase };
}

export function SiteChrome({
  headerEl,
  overlayEl,
  modalEl,
  closeLabel = '返回',
  sessionKey,
  account,
  profile,
  profileState,
  profileError,
  activeModal,
  loggingOut,
  tempNowMs,
  crossEntry,
  onAccountAction,
  onRetryProfile,
  onSaveProfile,
  onUploadAvatar,
  onChangePassword,
  onCloseModal,
  connections,
  ...navigation
}) {
  const { showcaseView, setShowcaseView, captureFocus, openShowcase, closeShowcase } = useShowcase();

  return (
    <>
      <SiteHeader
        headerEl={headerEl}
        {...navigation}
        showcaseView={showcaseView}
        onCaptureFocus={captureFocus}
        onOpenShowcase={openShowcase}
        connections={Boolean(connections)}
        account={account}
        profile={profile}
        loggingOut={loggingOut}
        tempNowMs={tempNowMs}
        crossEntry={crossEntry}
        onAccountAction={onAccountAction}
      />
      <ShowcaseWorkspace
        overlayEl={overlayEl}
        view={showcaseView}
        onSwitchView={setShowcaseView}
        onCloseView={closeShowcase}
        closeLabel={closeLabel}
      />
      <AccountModalHost
        modalEl={modalEl}
        sessionKey={sessionKey}
        activeModal={activeModal}
        connections={connections}
        account={account}
        profile={profile}
        profileState={profileState}
        profileError={profileError}
        onRetryProfile={onRetryProfile}
        onSaveProfile={onSaveProfile}
        onUploadAvatar={onUploadAvatar}
        onChangePassword={onChangePassword}
        onClose={onCloseModal}
      />
    </>
  );
}
