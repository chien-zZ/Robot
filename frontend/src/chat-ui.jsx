import React from 'react';
import { createPortal } from 'react-dom';
import { Button, Input } from 'antd';
import { Prompts, Sender, Welcome } from '@ant-design/x';
import { ECHO_LOGO_URL } from './brand.js';
import { EchoThemeProvider } from './theme-provider.jsx';
import { SiteChrome } from './site-header.jsx';
import { ChatSidebar } from './chat-sidebar.jsx';

const PROMPTS = [
  { key: 'hotel', label: '出差住宿报销标准是什么？', prompt: '出差住宿报销标准是什么？' },
  { key: 'remind', label: '明天上午九点提醒我提交周报', prompt: '帮我设一个明天上午九点的提醒，提交周报' },
  { key: 'ticket', label: '电子客票报销需要哪些材料？', prompt: '电子客票报销需要哪些材料？' },
];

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

export function EchoChatWidgets({
  siteHeaderEl, messagesEl, composerEl, overlayEl,
  sidebarBodyEl, drawerEl, mainEl, accountModalEl,
  glyphs, state, sessionKey,
  onSubmit, onCancel, onCancelEdit, onRetryHistory, onChangeInput,
  onSelectThread, onNewThread, onRetryThreads, onToggleDrawer,
  onAccountAction, onRetryProfile, onSaveProfile, onUploadAvatar, onChangePassword, onCloseModal,
}) {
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

  const canSend = Boolean(state.input.trim());
  const signedIn = Boolean(state.account);

  return (
    <EchoThemeProvider>
      <SiteChrome
        headerEl={siteHeaderEl}
        overlayEl={overlayEl}
        modalEl={accountModalEl}
        closeLabel={signedIn ? '返回对话' : '返回登录'}
        showNavToggle={signedIn}
        navToggleClassName="chat-drawer-toggle"
        navToggleLabel="打开对话列表"
        navOpen={state.drawerOpen}
        navToggleRef={navToggleRef}
        onToggleNav={() => onToggleDrawer(!state.drawerOpen)}
        sessionKey={sessionKey}
        account={state.account}
        profile={state.profile}
        profileState={state.profileState}
        profileError={state.profileError}
        activeModal={state.activeModal}
        loggingOut={state.loggingOut}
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
        navToggleRef={navToggleRef}
        state={state}
        onSelectThread={onSelectThread}
        onNewThread={onNewThread}
        onRetryThreads={onRetryThreads}
        onToggleDrawer={onToggleDrawer}
      />
      {messagesEl && !state.hasTurns && !state.showEmpty ? createPortal(
        <HistoryStateView state={state} onRetry={onRetryHistory} onRetryThreads={onRetryThreads} />,
        messagesEl,
      ) : null}
      {state.showEmpty && messagesEl ? createPortal(
        <div id="empty" className="chat-empty">
          <Welcome variant="borderless"
            icon={<img className="welcome-mark" src={ECHO_LOGO_URL} alt="" aria-hidden="true" width={56} height={56} decoding="async" />}
            title="你好，我是回声"
            description="发条消息开始对话。你可以直接询问制度细则、报销标准，或让我为你设置定时提醒。"
            classNames={{ root: 'chat-welcome', title: 'welcome-title', description: 'welcome-desc' }} />
          <Prompts wrap aria-label="示例提问" items={PROMPTS.map(p => ({ key: p.key, label: p.label, disabled: state.busy }))}
            onItemClick={({ data }) => !state.busy && onChangeInput(PROMPTS.find(p => p.key === data.key)?.prompt || '', true)}
            classNames={{ root: 'chat-suggestions', list: 'chat-suggestions-list', item: 'suggestion-chip' }} />
        </div>,
        messagesEl,
      ) : null}
      {composerEl ? createPortal(
        <form ref={formRef} id="composer">
          <Sender value={state.input} onChange={val => onChangeInput(val, false)} onSubmit={() => !state.busy && canSend && onSubmit()}
            onCancel={onCancel} loading={state.busy} readOnly={state.busy} submitType="enter" placeholder="输入你的问题…"
            autoSize={false} components={{ input: ChatTextArea }}
            onKeyDown={e => (e.nativeEvent?.isComposing || e.isComposing || e.keyCode === 229 ? false : undefined)}
            header={state.editing ? <Sender.Header open closable={false} title="编辑后重新发送，不会撤销此前已执行的操作。"
              classNames={{ header: 'composer-edit-banner' }} /> : null}
            footer={() => <span className="composer-hint">Enter 发送 · Shift + Enter 换行</span>}
            suffix={(_, { components: { SendButton, LoadingButton } }) => (state.busy
              ? <LoadingButton className="composer-send composer-stop" aria-label="停止生成" title="停止生成" icon={<Glyph path={glyphs.stop} />} />
              : (
                <div className="composer-actions-group">
                  {state.editing ? <Button type="text" shape="circle" className="composer-send composer-secondary" aria-label="取消编辑"
                    title="取消编辑" onClick={onCancelEdit} icon={<Glyph path={glyphs.cancel} />} /> : null}
                  <SendButton className="composer-send composer-primary-btn" aria-label={state.editing ? '重新生成' : '发送'}
                    title={state.editing ? '重新生成' : '发送'} disabled={!canSend}
                    icon={<Glyph path={state.editing ? glyphs.regenerate : glyphs.send} />} />
                </div>
              ))}
            classNames={{
              root: 'composer-shell', content: 'composer-content', input: 'composer-input',
              suffix: 'composer-actions', footer: 'composer-footer',
            }} />
          <p role="status" id="chat-status">{state.status}</p>
          <p role="alert" id="chat-error">{state.error}</p>
        </form>,
        composerEl,
      ) : null}
    </EchoThemeProvider>
  );
}
