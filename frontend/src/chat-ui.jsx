import React from 'react';
import { createPortal } from 'react-dom';
import { Button, Input } from 'antd';
import { Prompts, Sender, Welcome } from '@ant-design/x';
import { ECHO_LOGO_URL } from './brand.js';
import { EchoThemeProvider } from './theme-provider.jsx';
import { SiteChrome } from './site-header.jsx';
import { CONNECTIONS_TITLE } from './chat-account-modals.jsx';
import { ChatSidebar } from './chat-sidebar.jsx';
import { CitationPreviewView } from './chat-citation.jsx';
import { ActionApprovalPortals } from './chat-action.jsx';
import { PersonalConnections } from './mcp-connections.jsx';
import { isTemporaryAccount } from './temporary-access.js';

const GENERAL_PROMPTS = [
  { key: 'doc', label: '已上传资料里有哪些关键条款？', prompt: '帮我查询已上传资料里的关键条款并给出出处' },
  { key: 'remind', label: '明天上午九点提醒我提交周报', prompt: '帮我设一个明天上午九点的提醒，提交周报' },
  { key: 'summary', label: '帮我整理一份周会纪要模板', prompt: '帮我整理一份清晰的周会纪要模板' },
];
const GENERAL_DESCRIPTION = '发条消息开始对话。你可以直接提问、查阅已上传资料，或让我为你设置定时提醒。';

const Glyph = ({ path }) => (
  <span className="action-glyph" aria-hidden="true">
    <svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true">
      <path d={path} stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  </span>
);

const ChatTextArea = React.forwardRef((props, ref) => (
  <Input.TextArea {...props} ref={ref} id="question" rows={1} maxLength={500} aria-label="你的问题" aria-describedby="chat-status chat-error" />
));

const ALERT_GLYPH = 'M8 5.25v3.5M8 11.25h.01M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2Z';

function HistoryStateView({ state, onRetry, onRetryThreads }) {
  if (state.hasTurns) return null;
  if (state.historyState === 'loading') {
    return (
      <div id="history-state" className="chat-history-state is-loading" role="status" aria-live="polite">
        <div className="history-skeleton" aria-hidden="true">
          <div className="history-skeleton-user" />
          <div className="history-skeleton-assistant">
            <span className="history-skeleton-line is-short" />
            <span className="history-skeleton-line is-full" />
            <span className="history-skeleton-line is-mid" />
          </div>
        </div>
        <p className="history-state-caption">正在加载历史对话…</p>
      </div>
    );
  }
  if (!['error', 'forbidden', 'not_found'].includes(state.historyState)) return null;
  const forbidden = state.historyState === 'forbidden';
  const notFound = state.historyState === 'not_found';
  const title = forbidden ? '无法查看历史对话' : (notFound ? '未找到该对话' : '历史对话加载失败');
  const retryHandler = notFound ? onRetryThreads : onRetry;
  const retryText = notFound ? '刷新对话列表' : '重新加载';
  return (
    <div id="history-state" className={`chat-history-state is-${state.historyState}`} role="alert">
      <div className="history-state-card">
        <span className="history-state-mark" aria-hidden="true"><Glyph path={ALERT_GLYPH} /></span>
        <h2 className="history-state-title">{title}</h2>
        <p className="history-state-desc">{state.historyError}</p>
        {!forbidden && !notFound ? <p className="history-state-hint">你仍可在下方直接发送新消息。</p> : null}
        {!forbidden && retryHandler ? (
          <div className="history-state-actions">
            <Button type="primary" className="history-retry-btn" onClick={retryHandler}>{retryText}</Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function ChatWelcomeView({ busy, travelWelcome, onChangeInput }) {
  const prompts = Array.isArray(travelWelcome?.prompts) && travelWelcome.prompts.length
    ? travelWelcome.prompts
    : GENERAL_PROMPTS;
  const description = typeof travelWelcome?.description === 'string' && travelWelcome.description.trim()
    ? travelWelcome.description
    : GENERAL_DESCRIPTION;
  return (
    <div id="empty" className="chat-empty">
      <Welcome variant="borderless"
        icon={<img className="welcome-mark" src={ECHO_LOGO_URL} alt="" aria-hidden="true" width={56} height={56} decoding="async" />}
        title="你好，我是回声"
        description={description}
        classNames={{ root: 'chat-welcome', title: 'welcome-title', description: 'welcome-desc' }} />
      <Prompts wrap aria-label="示例提问" items={prompts.map(p => ({ key: p.key, label: p.label, disabled: busy }))}
        onItemClick={({ data }) => !busy && onChangeInput(prompts.find(p => p.key === data.key)?.prompt || '', true)}
        classNames={{ root: 'chat-suggestions', list: 'chat-suggestions-list', item: 'suggestion-chip' }} />
    </div>
  );
}

function TurnActionPortals({ actions, busy, historyLoading, glyphs }) {
  if (!actions?.length) return null;
  return actions.map(item => (item.container?.isConnected
    ? createPortal(
      <Button
        key={item.key}
        type="default"
        size="small"
        className="turn-retry-btn"
        data-action={item.kind}
        disabled={busy || historyLoading}
        icon={<Glyph path={glyphs.regenerate} />}
        onClick={item.onClick}
      >
        {item.label}
      </Button>,
      item.container,
      item.key,
    )
    : null));
}

function ChatComposer({ formRef, state, glyphs, onSubmit, onCancel, onChangeInput }) {
  const historyLoading = state.historyState === 'loading';
  const canSend = Boolean(state.input.trim()) && !state.busy && !historyLoading;
  return (
    <form ref={formRef} id="composer">
      <Sender
        value={state.input}
        onChange={val => onChangeInput(val, false)}
        onSubmit={() => canSend && onSubmit()}
        onCancel={() => state.canStop && !state.stopping && onCancel()}
        loading={Boolean(state.canStop)}
        readOnly={state.busy}
        submitType="enter"
        placeholder="输入你的问题…"
        autoSize={false}
        components={{ input: ChatTextArea }}
        onKeyDown={e => (e.nativeEvent?.isComposing || e.isComposing || e.keyCode === 229 ? false : undefined)}
        footer={() => <span className="composer-hint">Enter 发送 · Shift + Enter 换行</span>}
        suffix={(_, { components: { SendButton, LoadingButton } }) => (state.canStop
          ? (
            <LoadingButton
              className="composer-send composer-stop"
              disabled={state.stopping}
              aria-label={state.stopping ? '正在停止生成' : '停止生成'}
              title={state.stopping ? '正在停止生成' : '停止生成'}
              icon={<Glyph path={glyphs.stop} />}
            />
          )
          : (
            <div className="composer-actions-group">
              <SendButton
                className="composer-send composer-primary-btn"
                aria-label={state.busy ? '正在提交' : '发送'}
                title={state.busy ? '正在提交' : '发送'}
                disabled={!canSend}
                icon={<Glyph path={glyphs.send} />}
              />
            </div>
          ))}
        classNames={{
          root: 'composer-shell', content: 'composer-content', input: 'composer-input',
          suffix: 'composer-actions', footer: 'composer-footer',
        }}
      />
      <p role="status" id="chat-status">{state.status}</p>
      <p role="alert" id="chat-error">{state.error}</p>
    </form>
  );
}

function ChatWorkspacePortals({
  messagesEl, composerEl, citationEl, drawerEl, headerToolsEl, formRef,
  glyphs, state, signedIn, citationActive, travelDemo, sessionKey,
  onSubmit, onCancel, onRetryHistory, onRetryThreads, onChangeInput,
  onCitationBack, onCitationRetry, onAccountAction, travel, actions,
}) {
  const travelExt = travelDemo ? state.travelExt : null;
  const TaskPortals = travelExt?.TaskPortals || null;
  const HeaderWidget = travelExt?.HeaderWidget || null;
  const canOpenConnections = Boolean(signedIn && !citationActive && state.account?.id && !isTemporaryAccount(state.account));
  const openConnections = canOpenConnections ? () => onAccountAction('connections') : null;
  return (
    <>
      {headerToolsEl && openConnections ? createPortal(
        <Button
          type="default"
          size="small"
          className="chat-header-tool-btn connections-entry-btn"
          data-entry="connections"
          onClick={openConnections}
        >
          {CONNECTIONS_TITLE}
        </Button>,
        headerToolsEl,
      ) : null}
      {messagesEl && !state.hasTurns && !state.showEmpty ? createPortal(
        <HistoryStateView state={state} onRetry={onRetryHistory} onRetryThreads={onRetryThreads} />,
        messagesEl,
      ) : null}
      {state.showEmpty && messagesEl ? createPortal(
        <ChatWelcomeView busy={state.busy} travelWelcome={travelExt?.welcome || null} onChangeInput={onChangeInput} />,
        messagesEl,
      ) : null}
      <TurnActionPortals
        actions={state.turnActions}
        busy={state.busy}
        historyLoading={state.historyState === 'loading'}
        glyphs={glyphs}
      />
      <ActionApprovalPortals
        items={state.webActions}
        busy={state.busy}
        historyLoading={state.historyState === 'loading'}
        actions={actions}
        onOpenConnections={openConnections}
      />
      {TaskPortals && HeaderWidget ? (
        <>
          <TaskPortals tasks={state.travelTasks} busy={state.busy} historyLoading={state.historyState === 'loading'} travel={travel} />
          <HeaderWidget
            headerToolsEl={headerToolsEl}
            drawerEl={drawerEl}
            signedIn={signedIn && !citationActive}
            sessionKey={sessionKey}
            onSessionExpired={travel?.onLeave}
          />
        </>
      ) : null}
      {composerEl ? createPortal(
        <ChatComposer
          formRef={formRef}
          state={state}
          glyphs={glyphs}
          onSubmit={onSubmit}
          onCancel={onCancel}
          onChangeInput={onChangeInput}
        />,
        composerEl,
      ) : null}
      {citationEl && citationActive ? createPortal(
        <CitationPreviewView citation={state.citation} onBack={onCitationBack} onRetry={onCitationRetry} />,
        citationEl,
      ) : null}
    </>
  );
}

function ChatChromeShell({
  siteHeaderEl, overlayEl, accountModalEl, sidebarBodyEl, drawerEl, mainEl,
  navToggleRef, state, signedIn, citationActive, sessionKey, onExpired,
  onToggleDrawer, onAccountAction, onRetryProfile, onSaveProfile, onUploadAvatar,
  onChangePassword, onCloseModal, onSelectThread, onNewThread, onRetryThreads,
  onPinThread, onRequestDeleteThread, onConfirmDeleteThread, onCancelDeleteThread,
}) {
  return (
    <>
      <SiteChrome
        headerEl={siteHeaderEl}
        overlayEl={overlayEl}
        modalEl={accountModalEl}
        closeLabel={citationActive ? '返回原文预览' : (signedIn ? '返回对话' : '返回登录')}
        showNavToggle={signedIn && !citationActive}
        navToggleClassName="chat-drawer-toggle"
        navToggleLabel="打开对话列表"
        navOpen={state.drawerOpen}
        navToggleRef={navToggleRef}
        onToggleNav={() => onToggleDrawer(!state.drawerOpen)}
        sessionKey={sessionKey}
        account={state.account}
        connections={state.account?.id && !isTemporaryAccount(state.account)
          ? <PersonalConnections key={`${sessionKey}:${state.account.id}`} accountId={state.account.id}
              threadId={state.activeThreadId} result={state.mcpResult} onExpired={onExpired} /> : null}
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
      <ChatSidebar
        sidebarBodyEl={sidebarBodyEl}
        drawerEl={drawerEl}
        mainEl={mainEl}
        modalEl={accountModalEl}
        navToggleRef={navToggleRef}
        state={state}
        onSelectThread={onSelectThread}
        onNewThread={onNewThread}
        onRetryThreads={onRetryThreads}
        onToggleDrawer={onToggleDrawer}
        onPinThread={onPinThread}
        onRequestDeleteThread={onRequestDeleteThread}
        onConfirmDeleteThread={onConfirmDeleteThread}
        onCancelDeleteThread={onCancelDeleteThread}
      />
    </>
  );
}

export function EchoChatWidgets(props) {
  const { mainEl, state, onSubmit } = props;
  const formRef = React.useRef(null);
  const navToggleRef = React.useRef(null);
  const submitRef = React.useRef(onSubmit);
  submitRef.current = onSubmit;

  React.useEffect(() => {
    const form = formRef.current;
    if (!form) return undefined;
    const handler = e => { e.preventDefault(); submitRef.current(); };
    form.addEventListener('submit', handler);
    return () => form.removeEventListener('submit', handler);
  }, []);

  const signedIn = Boolean(state.account);
  const citationActive = Boolean(state.citation?.active);
  const travelDemo = state.travelDemo === true;
  const headerToolsEl = mainEl?.querySelector('#chat-header-tools') || null;

  return (
    <EchoThemeProvider>
      <ChatChromeShell
        {...props}
        navToggleRef={navToggleRef}
        signedIn={signedIn}
        citationActive={citationActive}
      />
      <ChatWorkspacePortals
        {...props}
        headerToolsEl={headerToolsEl}
        formRef={formRef}
        signedIn={signedIn}
        citationActive={citationActive}
        travelDemo={travelDemo}
      />
    </EchoThemeProvider>
  );
}
