import { button, element as el } from './ui.js';

function openDialog(dialog) {
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
}

function closeDialog(dialog) {
  if (typeof dialog.close === 'function') {
    if (dialog.open || dialog.hasAttribute('open')) dialog.close();
  } else {
    dialog.removeAttribute('open');
  }
}

function createDiscardRefreshDialog(ui, title, onConfirm) {
  const dialog = el('dialog', null, 'confirmation model-discard-dialog');
  const heading = el('h2', `放弃未保存的${title}修改？`);
  heading.id = 'model-discard-heading';
  const details = el('div');
  details.id = 'model-discard-details';
  details.append(
    el('p', '当前表单存在尚未保存的修改。刷新配置会重新读取服务器上的已保存设置，并丢弃本次未保存编辑。'),
  );
  dialog.setAttribute('aria-labelledby', heading.id);
  dialog.setAttribute('aria-describedby', details.id);

  let opener = null;
  const dismiss = () => {
    closeDialog(dialog);
    opener?.focus?.();
    opener = null;
  };
  const cancel = button('继续编辑', dismiss, 'secondary');
  const confirm = button('放弃并刷新', () => {
    closeDialog(dialog);
    opener = null;
    if (ui.fresh()) onConfirm();
  }, 'danger');
  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    dismiss();
  });

  const actions = el('div', null, 'actions');
  actions.append(cancel, confirm);
  dialog.append(heading, details, actions);

  return {
    dialog,
    isOpen: () => Boolean(dialog.open || dialog.hasAttribute('open')),
    open(trigger) {
      opener = trigger || document.activeElement;
      openDialog(dialog);
      cancel.focus();
    },
    close: () => closeDialog(dialog),
  };
}

export function setFeedbackError(feedback, message, onReload = null) {
  feedback.dataset.tone = 'error';
  feedback.replaceChildren(el('span', message));
  if (onReload) feedback.append(button('重新加载', onReload, 'secondary'));
}

export function observeStickyFormHeader(container, formHead, feedback, { onDisconnect = null } = {}) {
  const rootStyle = document.documentElement?.style;
  let observer = null;

  function destroy() {
    observer?.disconnect();
    observer = null;
    onDisconnect?.();
    rootStyle?.removeProperty('--model-sticky-clearance');
  }

  function syncMetrics() {
    if (!container.isConnected) {
      destroy();
      return;
    }
    const headHeight = Math.ceil(formHead.getBoundingClientRect?.().height || 0);
    const hasFeedback = Boolean(feedback?.textContent?.trim());
    const feedbackHeight = hasFeedback ? Math.ceil(feedback.getBoundingClientRect?.().height || 0) : 0;
    if (headHeight > 0) {
      container.style.setProperty('--model-head-h', `${headHeight}px`);
    }
    container.style.setProperty('--model-feedback-h', `${feedbackHeight}px`);
    const clearance = headHeight + (feedbackHeight > 0 ? feedbackHeight + 8 : 0);
    if (clearance > 0) {
      rootStyle?.setProperty('--model-sticky-clearance', `${clearance}px`);
    }
  }

  function observeLayout() {
    syncMetrics();
    if (typeof ResizeObserver !== 'function') return;
    observer = new ResizeObserver(() => syncMetrics());
    observer.observe(formHead);
    if (feedback) observer.observe(feedback);
  }

  return { syncMetrics, observeLayout, destroy };
}

export function createModelFormHeader(form, title, feedback, {
  ui,
  submitLabel = '保存设置',
  statusNode = null,
  discardTitle = title,
  headClass = '',
  actionsClass = '',
  onBeforeDiscard = null,
} = {}) {
  const dirtyBadge = el('span', '有未保存修改', 'model-dirty-badge');
  dirtyBadge.hidden = true;

  const heading = el('h2', title);
  heading.id = 'form-head-title';
  const headCopy = el('div', null, 'model-form-head-copy');
  headCopy.append(heading);
  if (statusNode) headCopy.append(statusNode);
  headCopy.append(dirtyBadge);

  const actions = el('div', null, `actions model-form-actions${actionsClass ? ` ${actionsClass}` : ''}`);
  let save = null;
  if (submitLabel) {
    save = el('button', submitLabel, 'primary');
    save.type = 'submit';
    actions.append(save);
  }

  const formHead = el('header', null, `model-form-head${headClass ? ` ${headClass}` : ''}`);
  formHead.append(headCopy, actions);

  let dirty = false;
  let saving = false;
  const discardDialog = ui && submitLabel ? createDiscardRefreshDialog(ui, discardTitle, () => {
    if (saving) return;
    onBeforeDiscard?.();
    ui.reload?.();
  }) : null;

  const { syncMetrics, observeLayout, destroy } = observeStickyFormHeader(form, formHead, feedback, {
    onDisconnect: () => discardDialog?.close(),
  });

  function setDirty(nextDirty) {
    dirty = Boolean(nextDirty);
    dirtyBadge.hidden = !dirty;
    syncMetrics();
  }

  function setSaving(nextSaving) {
    saving = Boolean(nextSaving);
    ui?.setRefreshBusy?.(saving);
    if (saving) discardDialog?.close();
  }

  function bindRefresh() {
    if (!ui) return;
    ui.dockRefresh?.(actions, { prepend: true, describedBy: heading.id });
    ui.setRefreshHandler?.(() => {
      if (saving || !ui.fresh()) return;
      if (dirty && discardDialog) {
        discardDialog.open(document.querySelector('#refresh'));
        return;
      }
      ui.reload?.();
    });
  }

  function mount(container, extraNodes = []) {
    bindRefresh();
    const nodes = [form, ...extraNodes, ...(discardDialog ? [discardDialog.dialog] : [])];
    container.replaceChildren(...nodes);
    observeLayout();
  }

  return {
    formHead,
    save,
    isDialogOpen: () => Boolean(discardDialog?.isOpen()),
    setDirty,
    setSaving,
    mount,
    destroy,
    syncMetrics,
  };
}

export function renderModelLoadingState(title) {
  const panel = el('section', null, 'panel model model-loading');
  panel.setAttribute('aria-busy', 'true');
  panel.append(el('h2', title));
  const status = el('p', '正在加载模型配置…', 'model-loading-status');
  status.setAttribute('role', 'status');
  const skeleton = el('div', null, 'model-loading-skeleton');
  skeleton.setAttribute('aria-hidden', 'true');
  skeleton.append(
    el('div', null, 'model-skeleton-bar model-skeleton-short'),
    el('div', null, 'model-skeleton-bar model-skeleton-input'),
    el('div', null, 'model-skeleton-card'),
  );
  panel.append(status, skeleton);
  return panel;
}
