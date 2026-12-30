import React from 'react';
import { createPortal } from 'react-dom';
import { Button } from 'antd';
import {
  describeActionStatus, formatActionArguments, formatActionExpiry,
} from './chat-action.js';

function ActionArgumentsView({ args }) {
  const formatted = formatActionArguments(args);
  if (formatted.kind === 'empty') {
    return <p className="web-action-params-empty">无参数</p>;
  }
  if (formatted.kind === 'raw') {
    return <pre className="web-action-json">{formatted.raw}</pre>;
  }
  return (
    <dl className="web-action-args">
      {formatted.entries.map(item => (
        <div key={item.key} className={`web-action-arg-row${item.multiline ? ' is-multiline' : ''}`}>
          <dt className="mono">{item.key}</dt>
          <dd>
            {item.multiline
              ? <pre className="web-action-json">{JSON.stringify(args[item.key], null, 2)}</pre>
              : <span className="mono web-action-arg-val">{JSON.stringify(args[item.key])}</span>}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function PendingActionDetails({ entry, action, busy, historyLoading, actions }) {
  const locked = entry.state !== 'ready' || Boolean(entry.submitting) || entry.unconfirmed || busy || historyLoading;
  const approving = entry.submitting === 'approve';
  const declining = entry.submitting === 'decline';
  const expiry = formatActionExpiry(action.expiresAt);
  return (
    <>
      <dl className="web-action-meta">
        <div>
          <dt>操作工具</dt>
          <dd className="mono">{action.tool}</dd>
        </div>
        <div>
          <dt>服务或工作区</dt>
          <dd>{action.workspace}</dd>
        </div>
        <div>
          <dt>操作目标</dt>
          <dd className="mono web-action-target">{action.target}</dd>
        </div>
        <div>
          <dt>预期影响</dt>
          <dd>{action.impact}</dd>
        </div>
        {expiry ? (
          <div>
            <dt>有效截止</dt>
            <dd className="mono">{expiry}</dd>
          </div>
        ) : null}
      </dl>
      <div className="web-action-params" aria-label="已解析参数">
        <p className="web-action-section-label">已解析参数</p>
        <ActionArgumentsView args={action.arguments} />
      </div>
      <div className="web-action-controls">
        <Button
          type="primary"
          size="small"
          className="web-action-btn web-action-approve-btn"
          data-decision="approve"
          loading={approving}
          disabled={locked}
          onClick={() => actions.approve(entry.requestId)}
        >
          {approving ? '正在批准…' : '批准本次执行'}
        </Button>
        <Button
          type="default"
          size="small"
          className="web-action-btn web-action-decline-btn"
          data-decision="decline"
          loading={declining}
          disabled={locked}
          onClick={() => actions.decline(entry.requestId)}
        >
          {declining ? '正在拒绝…' : '拒绝此操作'}
        </Button>
      </div>
    </>
  );
}

function ActionReferenceMeta({ action }) {
  if (!action || action.status === 'pending') return null;
  const showIds = ['reconciliation', 'running', 'completed'].includes(action.status);
  if (!showIds) return null;
  return (
    <dl className="web-action-meta is-compact">
      <div>
        <dt>操作编号</dt>
        <dd className="mono">{action.id}</dd>
      </div>
      <div>
        <dt>原请求编号</dt>
        <dd className="mono">{action.requestId}</dd>
      </div>
      {action.decisionRequestId ? (
        <div>
          <dt>批准请求编号</dt>
          <dd className="mono">{action.decisionRequestId}</dd>
        </div>
      ) : null}
    </dl>
  );
}

function StaleActionGuidance({ onOpenConnections }) {
  return (
    <div className="web-action-guidance">
      <p className="web-action-guidance-text">
        若涉及个人授权过期或变更，可在授权列表核对并重新授权；继续处理前请先核对当前状态，避免重复提交。
      </p>
      <Button
        type="default"
        size="small"
        className="turn-retry-btn web-action-connections-btn"
        data-action="open-connections"
        onClick={onOpenConnections}
      >
        打开授权列表
      </Button>
    </div>
  );
}

function ActionErrorBlock({ entry, state, loading, refreshing, actions }) {
  return (
    <>
      {entry.error ? (
        <div className="web-action-error-row">
          <p className="web-action-error" role="alert">{entry.error}</p>
          {state === 'error' ? (
            <Button
              type="default"
              size="small"
              className="turn-retry-btn web-action-retry-btn"
              disabled={loading || refreshing}
              onClick={() => actions.refresh(entry.requestId)}
            >
              重新加载
            </Button>
          ) : null}
        </div>
      ) : null}
      {entry.actionError ? (
        <p className="web-action-error" role="alert">{entry.actionError}</p>
      ) : null}
    </>
  );
}

function WebActionCard({ entry, busy, historyLoading, actions, onOpenConnections }) {
  const { action, state } = entry;
  const meta = describeActionStatus(action, state);
  const loading = state === 'loading';
  const refreshing = state === 'refreshing';
  const isPending = action?.status === 'pending';
  const isStale = action?.status === 'stale';
  const canRefresh = !loading && state !== 'forbidden' && state !== 'error';
  return (
    <section
      className={`web-action-card is-${state}${action ? ` status-${action.status}` : ''}`}
      data-action-request={entry.requestId}
      data-action-status={action?.status || state}
      aria-label="操作授权"
    >
      <header className="web-action-head">
        <span role="status" className={`web-action-pill is-${meta.tone}`}>{meta.label}</span>
        <span className="web-action-title">{isPending ? '操作授权确认' : '操作授权状态'}</span>
        {canRefresh ? (
          <Button
            type="default"
            size="small"
            className="turn-retry-btn web-action-refresh-btn"
            disabled={refreshing || Boolean(entry.submitting)}
            onClick={() => actions.refresh(entry.requestId)}
          >
            {refreshing ? '刷新中…' : '刷新状态'}
          </Button>
        ) : null}
      </header>
      {meta.summary ? (
        <p className="web-action-summary" role={loading ? 'status' : undefined}>
          {meta.summary}
        </p>
      ) : null}
      {isStale && onOpenConnections ? <StaleActionGuidance onOpenConnections={onOpenConnections} /> : null}
      {isPending ? (
        <PendingActionDetails
          entry={entry}
          action={action}
          busy={busy}
          historyLoading={historyLoading}
          actions={actions}
        />
      ) : (
        <ActionReferenceMeta action={action} />
      )}
      <ActionErrorBlock entry={entry} state={state} loading={loading} refreshing={refreshing} actions={actions} />
    </section>
  );
}

export function ActionApprovalPortals({ items, busy, historyLoading, actions, onOpenConnections }) {
  if (!items?.length || !actions) return null;
  return items.map(entry => (entry.container?.isConnected
    ? createPortal(
      <WebActionCard
        key={entry.key}
        entry={entry}
        busy={busy}
        historyLoading={historyLoading}
        actions={actions}
        onOpenConnections={onOpenConnections}
      />,
      entry.container,
      entry.key,
    )
    : null));
}
