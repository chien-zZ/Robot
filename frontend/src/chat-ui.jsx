import React from 'react';
import { createPortal } from 'react-dom';
import { Button, Input, theme } from 'antd';
import { StyleProvider } from '@ant-design/cssinjs';
import antdZhRaw from 'antd/locale/zh_CN.js';
import { Prompts, Sender, Welcome, XProvider } from '@ant-design/x';
import xZhRaw from '@ant-design/x/es/locale/zh_CN.js';
import { ECHO_LOGO_URL } from './brand.js';
import { ShowcaseWorkspace } from './showcase-ui.jsx';

const LOCALE = { ...(antdZhRaw?.default ?? antdZhRaw), ...(xZhRaw?.default ?? xZhRaw) };
const TOKENS = [
  ['colorPrimary', '--accent'], ['colorPrimaryHover', '--accent-hover'],
  ['colorBgBase', '--bg-base'], ['colorBgLayout', '--bg-base'],
  ['colorBgContainer', '--bg-elevated'], ['colorBgElevated', '--bg-elevated'],
  ['colorFillSecondary', '--bg-subtle'], ['colorFillTertiary', '--hover-bg'],
  ['colorText', '--text-primary'], ['colorTextSecondary', '--text-secondary'], ['colorTextTertiary', '--text-tertiary'],
  ['colorBorder', '--control-border'], ['colorBorderSecondary', '--separator'],
  ['colorError', '--danger'], ['colorSuccess', '--accent'], ['colorLink', '--accent'],
  ['colorLinkHover', '--accent-hover'], ['boxShadowSecondary', '--shadow-card'],
];
const PROMPTS = [
  { key: 'hotel', label: '出差住宿报销标准是什么？', prompt: '出差住宿报销标准是什么？' },
  { key: 'remind', label: '明天上午九点提醒我提交周报', prompt: '帮我设一个明天上午九点的提醒，提交周报' },
  { key: 'ticket', label: '电子客票报销需要哪些材料？', prompt: '电子客票报销需要哪些材料？' },
];

function readCssTokens() {
  if (typeof document === 'undefined' || !document.documentElement) return {};
  const css = getComputedStyle(document.documentElement);
  const out = {};
  for (const [token, varName] of TOKENS) {
    const val = css.getPropertyValue(varName).trim();
    if (val) out[token] = val;
  }
  return out;
}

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

function HistoryStateView({ state, onRetry }) {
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
  if (state.historyState !== 'error' && state.historyState !== 'forbidden') return null;
  const forbidden = state.historyState === 'forbidden';
  return (
    <div id="history-state" className={`chat-history-state ${forbidden ? 'is-forbidden' : 'is-error'}`} role="alert">
      <div className="history-state-card">
        <span className="history-state-mark" aria-hidden="true"><Glyph path={ALERT_GLYPH} /></span>
        <h2 className="history-state-title">{forbidden ? '无法查看历史对话' : '历史对话加载失败'}</h2>
        <p className="history-state-desc">{state.historyError}</p>
        {!forbidden ? <p className="history-state-hint">你仍可在下方直接发送新消息。</p> : null}
        {!forbidden && onRetry ? (
          <div className="history-state-actions">
            <Button type="primary" className="history-retry-btn" onClick={onRetry}>重新加载</Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function EchoChatWidgets({
  messagesEl, composerEl, headerEl, overlayEl, glyphs, state, onSubmit, onCancel, onCancelEdit, onRetryHistory, onChangeInput,
}) {
  const mq = typeof window !== 'undefined' ? window.matchMedia?.('(prefers-color-scheme: dark)') : null;
  const [dark, setDark] = React.useState(Boolean(mq?.matches));
  const formRef = React.useRef(null);
  const submitRef = React.useRef(onSubmit);
  submitRef.current = onSubmit;

  React.useEffect(() => {
    if (!mq) return undefined;
    const onChange = e => setDark(e.matches);
    mq.addEventListener?.('change', onChange);
    return () => mq.removeEventListener?.('change', onChange);
  }, []);

  React.useEffect(() => {
    const form = formRef.current;
    if (!form) return undefined;
    const handler = e => { e.preventDefault(); submitRef.current(); };
    form.addEventListener('submit', handler);
    return () => form.removeEventListener('submit', handler);
  }, []);

  const cfg = React.useMemo(() => ({
    algorithm: dark ? theme.darkAlgorithm : theme.defaultAlgorithm,
    token: { fontSize: 15, lineHeight: 1.6, borderRadius: 10, borderRadiusLG: 16, ...readCssTokens() },
  }), [dark]);
  const canSend = Boolean(state.input.trim());

  return (
    <StyleProvider mock="server">
      <XProvider theme={cfg} locale={LOCALE}>
      {messagesEl && !state.hasTurns && !state.showEmpty ? createPortal(
        <HistoryStateView state={state} onRetry={onRetryHistory} />,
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
      <ShowcaseWorkspace headerEl={headerEl} overlayEl={overlayEl} />
      </XProvider>
    </StyleProvider>
  );
}
