import { button, element as el } from './ui.js';
import {
  deleteAdminPass, extendAdminPass, fetchAdminPassDetail, fetchAdminPasses,
  issueAdminPass, reactivateAdminPass, reissueAdminPass, revealAdminPass, revokeAdminPass,
} from './admin-passes-api.js';
import { createDurationPassDialog, createIssuePassDialog, createPassActionDialog } from './admin-passes-dialogs.js';
import { buildPassShareText, formatPassTime, renderPassDetailPanel, renderPassEventsBody } from './admin-passes-detail.js';
import { buildPassFilterBar, buildPassListSummary, renderPassListBody } from './admin-passes-list.js';

let lastSelectedPassId = null;

const emptyDetailState = () => ({
  status: 'idle', error: '', pass: null, sessions: null, usage: null,
  events: { items: [], nextOffset: null, loadingMore: false, moreError: '' },
});

const createInitialPassState = () => ({
  filters: { q: '', role: '', status: '' },
  listStatus: 'loading', listError: '', list: [], nextOffset: null, loadingMore: false, moreError: '',
  selectedId: lastSelectedPassId, revealed: null, busyPurpose: '', feedback: { tone: '', text: '' },
  detail: emptyDetailState(),
});

async function writeClipboard(text) {
  if (!navigator.clipboard?.writeText) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function createDurationHandlers({ state, dialogs, loadList }, onStale) {
  return {
    onExtend(pass, opener) {
      dialogs.duration.open({
        opener, focusSelector: '[data-action="extend-pass"]',
        title: '延长通行证有效期', targetText: `${pass.name}（${pass.maskedCode}）`,
        desc: `当前有效截止：${formatPassTime(pass.expiresAt)}。增加的小时数将叠加在原截止时间之后。`,
        confirmText: '确认延长', busyText: '正在延长…', defaultHours: 24,
        submit: hours => extendAdminPass(pass.id, { revision: pass.revision, hours }),
        done: async updated => {
          state.feedback = { tone: 'success', text: `已将「${updated.name}」有效截止延长至 ${formatPassTime(updated.expiresAt)}。` };
          await loadList({ keepSelection: true, refreshSelected: true, keepFeedback: true });
        },
        onStale,
      });
    },
    onReactivate(pass, opener) {
      dialogs.duration.open({
        opener, focusSelector: '[data-action="reactivate-pass"]',
        title: '重新启用通行证', targetText: `${pass.name}（${pass.maskedCode}）`,
        desc: '重新启用后将从操作时刻重新计时，访客可继续使用原通行证与历史对话。',
        confirmText: '确认重新启用', busyText: '正在启用…', defaultHours: pass.hours || 24,
        submit: hours => reactivateAdminPass(pass.id, { revision: pass.revision, hours }),
        done: async updated => {
          state.feedback = { tone: 'success', text: `已重新启用「${updated.name}」，有效截止至 ${formatPassTime(updated.expiresAt)}。` };
          await loadList({ keepSelection: true, refreshSelected: true, keepFeedback: true });
        },
        onStale,
      });
    },
  };
}

function createLifecycleHandlers({ state, dialogs, loadList, resetReveal }, onStale) {
  return {
    onRevoke(pass, opener) {
      dialogs.action.open({
        opener, focusSelector: '[data-action="revoke-pass"]',
        title: '撤销此通行证？', tone: 'danger', confirmText: '确认撤销', busyText: '正在撤销…',
        paragraphs: [
          `目标通行证：${pass.name}（${pass.maskedCode}）`,
          '撤销后将立即中止全部活跃会话和生成中的回复，且不能重新启用；如需恢复访问，必须执行换发。',
        ],
        submit: () => revokeAdminPass(pass.id, { revision: pass.revision }),
        done: async updated => {
          resetReveal();
          state.feedback = { tone: 'success', text: `已撤销「${updated.name}」，现有会话已全部失效。` };
          await loadList({ keepSelection: true, refreshSelected: true, keepFeedback: true });
        },
        onStale,
      });
    },
    onReissue(pass, opener) {
      dialogs.action.open({
        opener, focusSelector: '[data-action="reissue-pass"]',
        title: '换发新的通行证凭证？', tone: 'primary', confirmText: '确认换发', busyText: '正在换发…',
        paragraphs: [
          `目标通行证：${pass.name}（${pass.maskedCode}）`,
          '换发后将生成新凭证并立即失效旧凭证及所有现有会话，沿用原临时身份、历史对话与原有效截止时间（不自动顺延）。',
        ],
        submit: () => reissueAdminPass(pass.id, { revision: pass.revision }),
        done: async updated => {
          resetReveal();
          state.feedback = { tone: 'success', text: `已为「${updated.name}」换发新凭证（${updated.maskedCode}），请通过下方按钮获取新通行证。` };
          await loadList({ keepSelection: true, refreshSelected: true, keepFeedback: true });
        },
        onStale,
      });
    },
    onDelete(pass, opener) {
      dialogs.action.open({
        opener, focusSelector: '[data-action="issue-pass"]',
        title: '删除此通行证记录？', tone: 'danger', confirmText: '确认删除', busyText: '正在删除…',
        paragraphs: [
          `目标通行证：${pass.name}（${pass.maskedCode}）`,
          '删除后将立即结束所有活跃会话、禁止后续登录，并从常规列表中移除；必要的审计记录仍会保留。',
        ],
        submit: () => deleteAdminPass(pass.id, { revision: pass.revision }),
        done: async updated => {
          resetReveal();
          state.selectedId = null;
          lastSelectedPassId = null;
          state.feedback = { tone: 'success', text: `已删除通行证「${updated.name}」。` };
          await loadList({ keepSelection: false, refreshSelected: true, keepFeedback: true });
        },
        onStale,
      });
    },
  };
}

function createRevealController(ui, state, renderDetail) {
  let seq = 0;
  let ctrl = null;
  const reset = ({ clearSecret = true } = {}) => {
    seq += 1;
    ctrl?.abort();
    ctrl = null;
    state.busyPurpose = '';
    if (clearSecret) state.revealed = null;
  };
  const begin = (passId, purpose) => {
    seq += 1;
    ctrl?.abort();
    const mySeq = seq;
    const reqCtrl = new AbortController();
    ctrl = reqCtrl;
    state.busyPurpose = purpose;
    renderDetail();
    return {
      signal: reqCtrl.signal,
      isCurrent: () => !reqCtrl.signal.aborted && ui.fresh() && mySeq === seq && state.selectedId === passId,
      finish: () => {
        if (ctrl === reqCtrl) ctrl = null;
        if (mySeq === seq) state.busyPurpose = '';
      },
    };
  };
  return { reset, begin };
}

function createRevealHandler({ ui, state, revealCtrl, loadDetail, setFeedback }, onStale) {
  return async function onReveal(purpose) {
    const pass = state.detail.pass;
    if (!pass || state.busyPurpose) return;
    const req = revealCtrl.begin(pass.id, purpose);
    try {
      const result = await revealAdminPass(pass.id, { revision: pass.revision, purpose }, req.signal);
      if (!req.isCurrent()) return;
      req.finish();
      const shareText = buildPassShareText(pass, result.code, { adminUrl: ui.adminUrl, chatUrl: ui.chatUrl });
      const payload = { code: result.code, shareText };
      if (purpose === 'reveal') {
        state.revealed = payload;
        state.feedback = { tone: 'success', text: '已显示通行证并记录审计，请通过私密渠道告知访客。' };
      } else {
        const copied = await writeClipboard(purpose === 'copy_text' ? shareText : result.code);
        if (!req.isCurrent()) return;
        if (copied) {
          state.feedback = {
            tone: 'success',
            text: purpose === 'copy_text' ? '已复制分享文案并记录审计。' : '已复制通行证并记录审计。',
          };
        } else {
          state.revealed = payload;
          state.feedback = { tone: 'error', text: '无法访问系统剪贴板，已展示凭证供手动复制（已记录审计）。' };
        }
      }
      await loadDetail(pass.id, { keepSecret: Boolean(state.revealed), keepFeedback: true });
    } catch (err) {
      if (!req.isCurrent()) return;
      req.finish();
      if (err.status === 401 || err.status === 403) return ui.fail(err);
      if (err.status === 409 && err.code === 'TEMPORARY_ACCESS_STALE') return onStale(err);
      setFeedback('error', err.message || '读取通行证凭证失败，请重试。');
    }
  };
}

function createPassHandlers(ctx) {
  const { state, dialogs, loadList, loadDetail, setFeedback, renderDetail, revealCtrl } = ctx;
  const resetReveal = () => revealCtrl.reset({ clearSecret: true });
  const onStale = async err => {
    resetReveal();
    setFeedback('error', err.message || '通行证状态已变化，正在刷新最新状态。');
    await loadList({ keepSelection: true, refreshSelected: true, keepFeedback: true });
  };
  return {
    onIssue(opener) {
      dialogs.issue.open({
        opener,
        submit: payload => issueAdminPass(payload),
        done: async created => {
          resetReveal();
          state.feedback = {
            tone: 'success',
            text: `已签发「${created.name}」。请点击下方“显示通行证”或“复制分享文案”获取凭证（操作将记入审计）。`,
          };
          await loadList({ keepSelection: true, preferId: created.id, refreshSelected: true, keepFeedback: true });
        },
      });
    },
    ...createDurationHandlers(ctx, onStale),
    ...createLifecycleHandlers({ ...ctx, resetReveal }, onStale),
    onReveal: createRevealHandler(ctx, onStale),
    onHideSecret() {
      revealCtrl.reset({ clearSecret: true });
      renderDetail();
    },
    onRefreshDetail: () => state.selectedId && loadDetail(state.selectedId),
    onLoadMoreEvents: () => state.selectedId && loadDetail(state.selectedId, { appendEvents: true }),
  };
}

function renderEventsAppend(getParts, state, getHandlers) {
  if (getParts()?.eventsBody) {
    renderPassEventsBody(getParts().eventsBody, state.detail.events, {
      onLoadMore: getHandlers().onLoadMoreEvents, preserveScroll: true,
    });
  }
}

async function handleDetailFailure({ ui, error, state, appendEvents, isCurrent, getParts, renderDetail, getHandlers }) {
  if (error.status === 401) return ui.fail(error);
  if (error.status === 403) {
    await ui.fail(error);
    if (!isCurrent()) return;
    state.detail = { ...state.detail, status: 'forbidden', error: error.message };
    return renderDetail();
  }
  if (appendEvents) {
    state.detail.events = { ...state.detail.events, loadingMore: false, moreError: error.message || '加载更早记录失败，请重试。' };
    return renderEventsAppend(getParts, state, getHandlers);
  }
  state.detail = { ...state.detail, status: 'error', error: error.message || '无法加载通行证详情。' };
  renderDetail();
}

function createDetailLoader(ui, state, { getParts, renderDetail, getHandlers, revealCtrl }) {
  let seq = 0;
  let ctrl = null;
  return async function loadDetail(passId, { appendEvents = false, keepSecret = false, keepFeedback = false } = {}) {
    if (!passId) {
      ctrl?.abort();
      seq += 1;
      revealCtrl.reset({ clearSecret: true });
      state.detail = emptyDetailState();
      return renderDetail();
    }
    if (passId !== state.selectedId) return;
    if (appendEvents) {
      if (state.detail.events.loadingMore || state.detail.events.nextOffset === null) return;
      state.detail.events = { ...state.detail.events, loadingMore: true, moreError: '' };
      renderEventsAppend(getParts, state, getHandlers);
    } else {
      ctrl?.abort();
      seq += 1;
      if (!keepSecret) revealCtrl.reset({ clearSecret: true });
      if (!keepFeedback) state.feedback = { tone: '', text: '' };
      state.detail = { ...emptyDetailState(), status: 'loading' };
      renderDetail();
    }
    const mySeq = seq;
    const reqCtrl = new AbortController();
    ctrl = reqCtrl;
    const isCurrent = () => !reqCtrl.signal.aborted && ui.fresh() && mySeq === seq && passId === state.selectedId;
    const offset = appendEvents ? state.detail.events.nextOffset : 0;
    try {
      const data = await fetchAdminPassDetail(passId, { offset, signal: reqCtrl.signal });
      if (!isCurrent()) return;
      ctrl = null;
      state.detail = {
        status: 'ready', error: '', pass: data.pass, sessions: data.sessions, usage: data.usage,
        events: {
          items: appendEvents ? [...state.detail.events.items, ...data.events] : data.events,
          nextOffset: data.nextOffset, loadingMore: false, moreError: '',
        },
      };
      if (appendEvents && getParts()?.eventsBody) renderEventsAppend(getParts, state, getHandlers);
      else renderDetail();
    } catch (error) {
      if (!isCurrent()) return;
      ctrl = null;
      await handleDetailFailure({ ui, error, state, appendEvents, isCurrent, getParts, renderDetail, getHandlers });
    }
  };
}

function resolveNextPassId(list, { keepSelection, preferId, currentId }) {
  if (preferId && list.some(item => item.id === preferId)) return preferId;
  if (keepSelection && list.some(item => item.id === currentId)) return currentId;
  return list[0]?.id ?? null;
}

function createListLoader(ui, state, { renderList, loadDetail, revealCtrl }) {
  let seq = 0;
  let ctrl = null;
  return async function loadList({
    append = false, keepSelection = true, preferId = null, refreshSelected = false, keepFeedback = false,
  } = {}) {
    if (append) {
      if (state.loadingMore || state.nextOffset === null) return;
      state.loadingMore = true;
      state.moreError = '';
      renderList({ preserveScroll: true });
    } else {
      ctrl?.abort();
      seq += 1;
      state.listStatus = 'loading';
      state.listError = '';
      state.moreError = '';
      renderList();
    }
    const mySeq = seq;
    const reqCtrl = new AbortController();
    ctrl = reqCtrl;
    const offset = append ? state.nextOffset : 0;
    try {
      const page = await fetchAdminPasses({ ...state.filters, offset, signal: reqCtrl.signal });
      if (!ui.fresh() || mySeq !== seq) return;
      ctrl = null;
      state.list = append ? [...state.list, ...page.passes] : page.passes;
      state.nextOffset = page.nextOffset;
      state.listStatus = 'ready';
      state.loadingMore = false;
      state.moreError = '';
      const nextId = append
        ? state.selectedId
        : resolveNextPassId(state.list, { keepSelection, preferId, currentId: state.selectedId });
      const selectionChanged = !append && (nextId !== state.selectedId || state.detail.status === 'idle');
      if (nextId !== state.selectedId) revealCtrl.reset({ clearSecret: true });
      state.selectedId = nextId;
      lastSelectedPassId = nextId;
      renderList({ preserveScroll: append });
      if (!append && (selectionChanged || refreshSelected)) {
        await loadDetail(nextId, { keepFeedback: keepFeedback || Boolean(state.feedback.text) });
      }
    } catch (error) {
      if (reqCtrl.signal.aborted || !ui.fresh() || mySeq !== seq) return;
      ctrl = null;
      if (error.status === 401) return ui.fail(error);
      if (error.status === 403) {
        await ui.fail(error);
        if (!ui.fresh() || mySeq !== seq) return;
        state.listStatus = 'forbidden';
        state.listError = error.message;
        return renderList();
      }
      if (append) {
        state.loadingMore = false;
        state.moreError = error.message || '加载更多通行证失败，请重试。';
        renderList({ preserveScroll: true });
      } else {
        state.listStatus = 'error';
        state.listError = error.message || '无法加载通行证列表。';
        renderList();
      }
    }
  };
}

function buildPassesShell(onIssue) {
  const workspace = el('div', null, 'users-workspace passes-workspace');
  const listPanel = el('section', null, 'panel users-panel passes-panel');
  const listHead = el('header', null, 'users-head');
  const listCopy = el('div', null, 'users-head-copy');
  const listHeading = el('h2', '临时通行证');
  listHeading.id = 'passes-list-title';
  const listSummary = el('small', '按角色与状态筛选，或签发新的面试临时通行证');
  listCopy.append(listHeading, listSummary);
  const headActions = el('div', null, 'users-head-actions');
  const issueBtn = button('签发通行证', e => onIssue(e.currentTarget), 'primary');
  issueBtn.dataset.action = 'issue-pass';
  headActions.append(issueBtn);
  listHead.append(listCopy, headActions);
  listPanel.setAttribute('aria-labelledby', listHeading.id);
  const listBody = el('div', null, 'passes-list-body');
  const detailPanel = el('section', null, 'panel user-detail pass-detail');
  detailPanel.setAttribute('aria-labelledby', 'pass-detail-title');
  return { workspace, listPanel, listHead, headActions, listHeading, listSummary, listBody, detailPanel };
}

export async function passesWorkspace(ui) {
  let handlers;
  const shell = buildPassesShell(opener => handlers.onIssue(opener));
  const dialogs = {
    issue: createIssuePassDialog(ui),
    duration: createDurationPassDialog(ui),
    action: createPassActionDialog(ui),
  };
  const state = createInitialPassState();
  let detailParts = null;

  const syncDetailVisibility = () => {
    const show = state.listStatus === 'ready' && state.list.length > 0;
    shell.detailPanel.hidden = !show;
    shell.workspace.classList.toggle('is-single-col', !show);
    return show;
  };
  const renderDetail = () => {
    if (!syncDetailVisibility()) {
      shell.detailPanel.replaceChildren();
      detailParts = null;
      return;
    }
    detailParts = renderPassDetailPanel(shell.detailPanel, state.detail, {
      feedback: state.feedback, revealed: state.revealed, busyPurpose: state.busyPurpose, handlers,
    });
  };
  const setFeedback = (tone, text) => {
    state.feedback = { tone, text };
    renderDetail();
  };
  const revealCtrl = createRevealController(ui, state, renderDetail);
  const loadDetail = createDetailLoader(ui, state, {
    getParts: () => detailParts, renderDetail, getHandlers: () => handlers, revealCtrl,
  });
  const selectPass = id => {
    if (id === state.selectedId) return;
    revealCtrl.reset({ clearSecret: true });
    state.selectedId = id;
    lastSelectedPassId = id;
    state.feedback = { tone: '', text: '' };
    for (const btn of shell.listBody.querySelectorAll('.pass-select')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.passId === id));
    }
    loadDetail(id);
  };
  const resetFilters = () => {
    state.filters = { q: '', role: '', status: '' };
    filterBar.reset();
    loadList({ keepSelection: true });
  };
  const renderList = ({ preserveScroll = false } = {}) => {
    shell.listHeading.textContent = `临时通行证 · ${state.list.length}`;
    shell.listSummary.textContent = buildPassListSummary(state.list, state.filters);
    syncDetailVisibility();
    renderPassListBody(shell.listBody, state, {
      onSelect: selectPass,
      onRetry: () => loadList({ keepSelection: true }),
      onLoadMore: () => loadList({ append: true }),
      onIssue: opener => handlers.onIssue(opener),
      onClearFilters: resetFilters,
      preserveScroll,
    });
  };
  const loadList = createListLoader(ui, state, { renderList, loadDetail, revealCtrl });
  const filterBar = buildPassFilterBar(state.filters, {
    onSubmit: nextFilters => {
      state.filters = nextFilters;
      loadList({ keepSelection: true });
    },
    onReset: resetFilters,
  });
  handlers = createPassHandlers({ ui, state, dialogs, loadList, loadDetail, setFeedback, renderDetail, revealCtrl });

  shell.listPanel.append(shell.listHead, filterBar.form, shell.listBody);
  shell.workspace.append(shell.listPanel, shell.detailPanel);
  ui.dockRefresh?.(shell.headActions, { prepend: true, describedBy: shell.listHeading.id });
  ui.view.replaceChildren(shell.workspace, dialogs.issue.dialog, dialogs.duration.dialog, dialogs.action.dialog);
  await loadList({ keepSelection: true });
}
