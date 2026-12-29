import React from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { EchoThemeProvider } from './theme-provider.jsx';
import { SiteChrome } from './site-header.jsx';

export function mountAdminChrome({
  bridgeEl,
  headerEl,
  overlayEl,
  modalEl,
  navToggleRef,
  onToggleNav,
  onAccountAction,
  onRetryProfile,
  onSaveProfile,
  onUploadAvatar,
  onChangePassword,
  onCloseModal,
}) {
  if (!bridgeEl) return { render() {} };
  const root = createRoot(bridgeEl);
  return {
    render(state) {
      const closeLabel = state.showNavToggle ? '返回管理台' : '返回登录';
      const brandTag = state.brandTag ?? (state.showNavToggle ? '管理台' : '');
      flushSync(() => root.render(
        <EchoThemeProvider>
          <SiteChrome
            headerEl={headerEl}
            overlayEl={overlayEl}
            modalEl={modalEl}
            brandTag={brandTag}
            closeLabel={closeLabel}
            showNavToggle={state.showNavToggle}
            navToggleId="nav-toggle"
            navToggleClassName="quiet nav-toggle"
            navToggleLabel="打开导航菜单"
            navControls="masthead-drawer"
            navOpen={state.navOpen}
            navToggleRef={navToggleRef}
            onToggleNav={onToggleNav}
            sessionKey={state.sessionKey}
            account={state.account}
            profile={state.profile}
            profileState={state.profileState}
            profileError={state.profileError}
            activeModal={state.activeModal}
            loggingOut={state.loggingOut}
            tempNowMs={state.tempNowMs}
            crossEntry={state.crossEntry}
            onAccountAction={onAccountAction}
            onRetryProfile={onRetryProfile}
            onSaveProfile={onSaveProfile}
            onUploadAvatar={onUploadAvatar}
            onChangePassword={onChangePassword}
            onCloseModal={onCloseModal}
          />
        </EchoThemeProvider>,
      ));
    },
  };
}
