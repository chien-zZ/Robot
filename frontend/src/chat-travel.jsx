import React from 'react';
import { createPortal } from 'react-dom';
import { Button, Radio } from 'antd';
import { TRAVEL_RECEIPT_LABELS, TRAVEL_RECEIPTS } from './chat-travel-api.js';
import { describeTravelStatus } from './chat-travel.js';

function ReceiptChoiceGroup({ name, label, value, disabled, disabledValue, onChange }) {
  return (
    <Radio.Group
      name={name}
      value={value || undefined}
      disabled={disabled}
      optionType="button"
      aria-label={label}
      className="travel-receipt-list"
      onChange={e => onChange(e.target.value)}
      options={TRAVEL_RECEIPTS.map(opt => {
        const isDisabled = disabled || opt.value === disabledValue;
        const isSelected = value === opt.value;
        return {
          value: opt.value,
          label: opt.value === disabledValue ? `${opt.label}（当前）` : opt.label,
          disabled: isDisabled,
          className: `travel-receipt-option${isSelected ? ' is-selected' : ''}${isDisabled ? ' is-disabled' : ''}`,
        };
      })}
    />
  );
}

export const DRAFT_LABELS = {
  draft: ['待确认', 'accent'],
  confirmed: ['已确认', 'accent'],
  pending: ['待核对（只读）', 'warn'],
  delivered: ['已交付', 'success'],
  cancelled: ['已取消', 'neutral'],
};

export const READONLY_COPY = {
  pending: '审批写入结果待核对，当前草稿仅支持查阅。',
  delivered: '草稿已审批交付，当前仅支持查阅。',
  cancelled: '草稿已取消，当前仅支持查阅。',
};

export function GroundedDraftContent({ draft, showDraftNumber = false }) {
  const [statusText, statusTone] = DRAFT_LABELS[draft.status] || ['草稿', 'neutral'];
  return (
    <>
      <div className="travel-draft-head">
        <span className="travel-draft-title">差旅草稿</span>
        <span className={`travel-status-pill is-${statusTone}`}>{statusText}</span>
        <span className="travel-draft-meta-inline">
          {TRAVEL_RECEIPT_LABELS[draft.receipt_type] || draft.receipt_type} · v{draft.draft_version}
        </span>
      </div>
      {showDraftNumber || draft.ticket_number ? (
        <dl className="travel-task-meta">
          {showDraftNumber ? <div><dt>草稿编号</dt><dd className="mono">{draft.draft_number}</dd></div> : null}
          {draft.ticket_number ? <div><dt>工单编号</dt><dd className="mono">{draft.ticket_number}</dd></div> : null}
        </dl>
      ) : null}
      {draft.checklist.length ? (
        <div className="travel-draft-section">
          <p className="travel-draft-label">核对清单</p>
          <ul className="travel-checklist">{draft.checklist.map((item, idx) => <li key={idx}>{item}</li>)}</ul>
        </div>
      ) : null}
      {draft.citations.length ? (
        <div className="travel-draft-section">
          <p className="travel-draft-label">制度依据</p>
          <ol className="travel-citation-list">
            {draft.citations.map((c, idx) => (
              <li key={`${c.document_id || idx}-${c.ordinal ?? idx}`} className="travel-citation-item">
                <div className="travel-citation-source">
                  {[c.folder_path, c.filename, c.section_path, c.ordinal ? `片段 ${c.ordinal}` : ''].filter(Boolean).join(' · ')}
                </div>
                <blockquote className="travel-citation-text">{c.text}</blockquote>
              </li>
            ))}
          </ol>
        </div>
      ) : null}
    </>
  );
}

function TravelDraftRevise({ task, draft, locked, travel }) {
  if (draft.read_only || draft.status !== 'draft') return null;
  if (draft.draft_version > 1) {
    return task.revisionNotice
      ? null
      : <p className="travel-revise-hint">已完成唯一一次凭证更正（v{draft.draft_version}），请重新核对后确认草稿。</p>;
  }
  if (task.revisionExhausted) {
    return <p className="travel-revise-hint">更正额度已用完，已保留当前草稿，可直接核对确认。</p>;
  }
  const revising = task.draftSubmitting && task.pendingDraftAction?.action === 'revise';
  const label = revising ? '正在更正…' : (task.pendingDraftAction?.action === 'revise' ? '重试更正' : '更正凭证类型');
  return (
    <div className="travel-draft-revise" aria-label="更正凭证类型">
      <p className="travel-draft-label">更正凭证类型 · 每个任务仅可更正 1 次</p>
      <ReceiptChoiceGroup
        name={`travel-revise-${task.requestId}`}
        label="选择更正后的凭证类型"
        value={task.reviseReceipt}
        disabled={locked}
        disabledValue={draft.receipt_type}
        onChange={val => travel.selectReviseReceipt(task.requestId, val)}
      />
      <Button
        type="default"
        size="small"
        className="turn-retry-btn travel-draft-revise-btn"
        loading={revising}
        disabled={locked || !task.reviseReceipt || task.reviseReceipt === draft.receipt_type}
        onClick={() => travel.reviseDraft(task.requestId)}
      >
        {label}
      </Button>
    </div>
  );
}

function TravelDraftActions({ task, draft, locked, travel }) {
  if (draft.read_only) return <p className="travel-draft-readonly">{READONLY_COPY[draft.status] || '当前草稿仅支持查阅。'}</p>;
  const confirming = draft.status === 'draft';
  if (!confirming && draft.status !== 'confirmed') return null;
  const action = confirming ? 'confirm' : 'withdraw';
  const busyHere = task.draftSubmitting && task.pendingDraftAction?.action === action;
  const label = busyHere
    ? (confirming ? '正在确认…' : '正在撤回…')
    : (task.pendingDraftAction?.action === action ? (confirming ? '重试确认' : '重试撤回') : (confirming ? '确认草稿' : '撤回确认'));
  return (
    <div className="travel-draft-actions">
      <Button type={confirming ? 'primary' : 'default'} size="small"
        className={confirming ? 'history-retry-btn travel-draft-confirm-btn' : 'turn-retry-btn travel-draft-withdraw-btn'}
        loading={busyHere} disabled={locked}
        onClick={() => (confirming ? travel.confirmDraft(task.requestId) : travel.withdrawDraft(task.requestId))}>
        {label}
      </Button>
    </div>
  );
}

function TravelDraftPanel({ task, busy, historyLoading, travel }) {
  const { draft, draftState } = task;
  if (!task.snapshot?.draft_number && !draft && draftState === 'idle') return null;
  const locked = task.draftSubmitting || task.submitting || busy || historyLoading;
  return (
    <div className={`travel-draft-panel is-${draftState}`} aria-label="差旅草稿详情">
      {draftState === 'loading' && !draft ? <p className="travel-task-summary" role="status">正在读取差旅草稿与制度依据…</p> : null}
      {draft ? (
        <>
          <GroundedDraftContent draft={draft} />
          {task.revisionNotice ? <p className="travel-revision-notice" role="status">{task.revisionNotice}</p> : null}
          <TravelDraftRevise task={task} draft={draft} locked={locked} travel={travel} />
          <TravelDraftActions task={task} draft={draft} locked={locked} travel={travel} />
        </>
      ) : null}
      {task.draftError ? (
        <div className="travel-draft-error-row">
          <p className="travel-task-error" role="alert">{task.draftError}</p>
          {draftState !== 'forbidden' ? (
            <Button type="default" size="small" className="turn-retry-btn travel-draft-retry-btn"
              disabled={draftState === 'loading' || draftState === 'refreshing' || task.draftSubmitting}
              onClick={() => travel.loadDraft(task.requestId)}>重新读取草稿</Button>
          ) : null}
        </div>
      ) : null}
      {task.draftActionError ? <p className="travel-task-error" role="alert">{task.draftActionError}</p> : null}
    </div>
  );
}

function TravelResumeForm({ task, busy, historyLoading, travel }) {
  const submitLabel = task.submitting
    ? '正在继续办理…'
    : (task.pendingEvent ? '重试本次提交' : '继续办理');
  return (
    <div className="travel-resume-box">
      <div className="travel-resume-group">
        <p className="travel-resume-legend">选择遗失的凭证类型</p>
        <ReceiptChoiceGroup
          name={`travel-receipt-${task.requestId}`}
          label="选择遗失的凭证类型"
          value={task.selectedReceipt}
          disabled={task.submitting || busy}
          onChange={val => travel.selectReceipt(task.requestId, val)}
        />
      </div>
      <Button
        type="primary"
        size="small"
        className="history-retry-btn travel-resume-btn"
        loading={task.submitting}
        disabled={!task.selectedReceipt || task.submitting || busy || historyLoading}
        onClick={() => travel.submitResume(task.requestId)}
      >
        {submitLabel}
      </Button>
      {task.resumeError ? <p className="travel-task-error" role="alert">{task.resumeError}</p> : null}
    </div>
  );
}

function pillForTask(task, meta) {
  if (task.state === 'loading') return ['读取中', 'neutral'];
  if (task.state === 'initializing') return ['初始化中', 'neutral'];
  if (task.snapshot) return [meta.label, meta.tone];
  if (task.state === 'forbidden') return ['无权查看', 'danger'];
  if (task.state === 'not_found') return ['未找到任务', 'neutral'];
  if (task.state === 'error') return ['读取失败', 'danger'];
  return [meta.label, meta.tone];
}

function TravelTaskCard({ task, busy, historyLoading, travel }) {
  const snap = task.snapshot;
  const meta = describeTravelStatus(snap);
  const loading = task.state === 'loading';
  const [pillLabel, pillTone] = pillForTask(task, meta);
  const note = loading
    ? '正在读取差旅任务状态…'
    : (task.state === 'initializing' ? '任务正在初始化检查点，完成后自动更新。' : meta.summary);
  const draftMeta = snap?.draft_number
    ? `${snap.draft_number}${snap.draft_version ? ` · v${snap.draft_version}` : ''}`
    : '';
  const b = snap?.budget;
  return (
    <section className={`travel-task-card is-${task.state}`} data-travel-request={task.requestId} aria-label="差旅任务状态">
      <header className="travel-task-head">
        <span className={`travel-status-pill is-${pillTone}`}>{pillLabel}</span>
        <span className="travel-task-heading">差旅任务</span>
        {!loading && task.state !== 'forbidden' ? (
          <Button
            type="default"
            size="small"
            className="turn-retry-btn travel-refresh-btn"
            disabled={task.state === 'refreshing' || task.submitting || task.draftSubmitting}
            onClick={() => travel.loadStatus(task.requestId)}
          >
            {task.state === 'refreshing' ? '刷新中…' : '刷新状态'}
          </Button>
        ) : null}
      </header>
      {note ? <p className="travel-task-summary" role={loading ? 'status' : undefined}>{note}</p> : null}
      {snap ? (
        <dl className="travel-task-meta">
          {draftMeta ? <div><dt>草稿编号</dt><dd className="mono">{draftMeta}</dd></div> : null}
          {snap.waiting_reason === 'reconciliation' ? <div><dt>请求编号</dt><dd className="mono">{task.requestId}</dd></div> : null}
          {b ? <div><dt>执行用量</dt><dd>模型 {b.model_calls}/{b.model_limit} · 步骤 {b.steps_used}/{b.step_limit}</dd></div> : null}
        </dl>
      ) : null}
      {task.error ? <p className="travel-task-error" role="alert">{task.error}</p> : null}
      {snap?.status === 'waiting' && snap?.waiting_reason === 'input' ? (
        <TravelResumeForm task={task} busy={busy} historyLoading={historyLoading} travel={travel} />
      ) : null}
      <TravelDraftPanel task={task} busy={busy} historyLoading={historyLoading} travel={travel} />
    </section>
  );
}

export function TravelTaskPortals({ tasks, busy, historyLoading, travel }) {
  if (!tasks?.length || !travel) return null;
  return tasks.map(task => (task.container?.isConnected
    ? createPortal(
      <TravelTaskCard key={task.key} task={task} busy={busy} historyLoading={historyLoading} travel={travel} />,
      task.container,
      task.key,
    )
    : null));
}
