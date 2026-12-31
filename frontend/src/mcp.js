import { button, element as el } from './ui.js';
import { confirmation } from './confirmation.js';
import { handleAdminLoadError, renderAdminLoading } from './users.js';
import {
  checkMcpHealth, deleteMcpServer, formatMcpTime, getGlobalAgentPolicy, getMcpMetrics, getMcpServer,
  getMcpTools, healthMeta, listMcpServers, refreshMcpTools, saveMcpTools, setMcpStatus,
} from './mcp-api.js';
import { buildDetailView, buildServerListItem } from './mcp-detail.js';
import { createMcpForm } from './mcp-form.js';
import { buildSelectionsPayload, createToolSelectionState, isAnonymousServer } from './mcp-tools.js';

let lastSelectedId = null;

function createPolicyLoader(ui, state, notify) {
  let seq = 0;
  let ctrl = null;
  return {
    abort() {
      ctrl?.abort();
      ctrl = null;
    },
    async load() {
      ctrl?.abort();
      const token = ++seq;
      const nextCtrl = new AbortController();
      ctrl = nextCtrl;
      state.globalPolicy = { status: 'loading', policy: null, error: '' };
      notify();
      try {
        const policy = await getGlobalAgentPolicy(nextCtrl.signal);
        if (nextCtrl.signal.aborted || !ui.fresh() || token !== seq) return;
        state.globalPolicy = { status: 'ready', policy, error: '' };
        notify();
      } catch (error) {
        if (nextCtrl.signal.aborted || !ui.fresh() || token !== seq) return;
        if (error.status === 401) return ui.fail(error);
        if (error.status === 403) {
          await ui.fail(error);
          if (nextCtrl.signal.aborted || !ui.fresh() || token !== seq) return;
          state.globalPolicy = { status: 'forbidden', policy: null, error: error.message };
          return notify();
        }
        state.globalPolicy = { status: 'error', policy: null, error: error.message };
        notify();
      } finally {
        if (ctrl === nextCtrl) ctrl = null;
      }
    },
  };
}

function createDetailLoaders(ui, state, renderMain) {
  let toolsSeq = 0;
  let metricsSeq = 0;
  let toolsCtrl = null;
  let metricsCtrl = null;

  async function loadTools(serverId) {
    toolsCtrl?.abort();
    const seq = ++toolsSeq;
    const ctrl = new AbortController();
    toolsCtrl = ctrl;
    state.tools = { status: 'loading', tools: [], selectionMap: new Map(), error: '', refreshing: false, saving: false };
    renderMain();
    try {
      const result = await getMcpTools(serverId, ctrl.signal);
      if (!ui.fresh() || seq !== toolsSeq || state.selectedId !== serverId) return;
      const server = state.servers.find(s => s.id === serverId);
      state.tools = {
        status: 'ready',
        serverId,
        tools: result.tools,
        selectionMap: createToolSelectionState(result.tools, { anonymous: isAnonymousServer(server) }),
        error: '',
        refreshing: false,
        saving: false,
      };
      renderMain();
    } catch (error) {
      if (ctrl.signal.aborted || !ui.fresh() || seq !== toolsSeq || state.selectedId !== serverId) return;
      if (error.status === 401) return ui.fail(error);
      if (error.status === 403) {
        await ui.fail(error);
        if (!ui.fresh() || seq !== toolsSeq || state.selectedId !== serverId) return;
        state.tools = { status: 'forbidden', tools: [], selectionMap: new Map(), error: error.message, refreshing: false, saving: false };
        return renderMain();
      }
      state.tools = { status: 'error', tools: [], selectionMap: new Map(), error: error.message, refreshing: false, saving: false };
      renderMain();
    }
  }

  async function loadMetrics(serverId) {
    metricsCtrl?.abort();
    const seq = ++metricsSeq;
    const ctrl = new AbortController();
    metricsCtrl = ctrl;
    state.metrics = { status: 'loading', records: [], error: '' };
    renderMain();
    try {
      const records = await getMcpMetrics(serverId, ctrl.signal);
      if (!ui.fresh() || seq !== metricsSeq || state.selectedId !== serverId) return;
      state.metrics = { status: 'ready', records, error: '' };
      renderMain();
    } catch (error) {
      if (ctrl.signal.aborted || !ui.fresh() || seq !== metricsSeq || state.selectedId !== serverId) return;
      if (error.status === 401) return ui.fail(error);
      if (error.status === 403) {
        await ui.fail(error);
        if (!ui.fresh() || seq !== metricsSeq || state.selectedId !== serverId) return;
        state.metrics = { status: 'forbidden', records: [], error: error.message };
        return renderMain();
      }
      state.metrics = { status: 'error', records: [], error: error.message };
      renderMain();
    }
  }

  return {
    abortAll() { toolsCtrl?.abort(); metricsCtrl?.abort(); },
    loadTools,
    loadMetrics,
    loadBoth(serverId) { return Promise.all([loadTools(serverId), loadMetrics(serverId)]); },
  };
}

async function runServerError(ctx, error) {
  const { ui, state, renderMain } = ctx;
  if (!ui.fresh()) return;
  if (error.status === 401) return ui.fail(error);
  if (error.status === 403) {
    await ui.fail(error);
    if (!ui.fresh()) return;
  }
  state.feedback = { tone: 'error', text: error.message, stale: error.status === 409 && error.code === 'MCP_STALE' };
  renderMain();
}

async function toggleServerStatus(ctx) {
  const { ui, state, updateServer, renderAll, renderMain } = ctx;
  const server = state.servers.find(s => s.id === state.selectedId);
  if (!server || state.busyStatus) return;
  state.busyStatus = true;
  state.feedback = { tone: '', text: '', stale: false };
  renderMain();
  try {
    const updated = await setMcpStatus(server.id, server.revision, !server.enabled);
    if (!ui.fresh()) return;
    updateServer(updated);
    state.feedback = {
      tone: 'success',
      text: updated.enabled ? '服务已启用，下一轮普通网页对话即可调用已批准工具。' : '服务已停用，排队调用将被拒绝。',
      stale: false,
    };
  } catch (error) {
    await runServerError(ctx, error);
  } finally {
    state.busyStatus = false;
    if (ui.fresh()) renderAll();
  }
}

async function runManualHealthCheck(ctx) {
  const { ui, state, loaders, updateServer, renderAll, renderMain } = ctx;
  const server = state.servers.find(s => s.id === state.selectedId);
  if (!server || state.busyHealth) return;
  state.busyHealth = true;
  state.feedback = { tone: '', text: '', stale: false };
  renderMain();
  try {
    const res = await checkMcpHealth(server.id, server.revision);
    if (!ui.fresh()) return;
    const freshServer = await getMcpServer(server.id).catch(() => ({
      ...server,
      health: { ...server.health, status: res.status, checkedAt: res.checkedAt },
    }));
    if (!ui.fresh()) return;
    updateServer(freshServer);
    const hm = healthMeta(freshServer.health);
    state.feedback = {
      tone: res.status === 'ok' ? 'success' : 'error',
      text: `手动健康检查完成：${hm.label}（${formatMcpTime(res.checkedAt)}）。`,
      stale: false,
    };
    loaders.loadMetrics(server.id);
  } catch (error) {
    await runServerError(ctx, error);
  } finally {
    state.busyHealth = false;
    if (ui.fresh()) renderAll();
  }
}

async function runRefreshTools(ctx) {
  const { ui, state, updateServer, renderAll, renderMain } = ctx;
  const server = state.servers.find(s => s.id === state.selectedId);
  if (!server || state.tools.refreshing) return;
  state.tools.refreshing = true;
  const catalog = state.tools;
  state.feedback = { tone: '', text: '', stale: false };
  renderMain();
  try {
    const res = await refreshMcpTools(server.id, server.revision);
    if (!ui.fresh()) return;
    if (catalog !== state.tools || state.mode !== 'detail') return;
    updateServer({ ...server, revision: res.revision, discoveredAt: res.discoveredAt });
    state.tools = {
      status: 'ready',
      serverId: server.id,
      tools: res.tools,
      selectionMap: createToolSelectionState(res.tools, { anonymous: isAnonymousServer(server) }),
      error: '',
      refreshing: false,
      saving: false,
    };
    state.feedback = {
      tone: 'success',
      text: `目录已刷新（共 ${res.tools.length} 个工具）。新增项默认关闭，定义变更的工具需重新确认。`,
      stale: false,
    };
  } catch (error) {
    if (catalog !== state.tools || state.mode !== 'detail') return;
    state.tools.refreshing = false;
    await runServerError(ctx, error);
  }
  if (ui.fresh()) renderAll();
}

async function runSaveTools(ctx) {
  const { ui, state, updateServer, renderAll, renderMain } = ctx;
  const server = state.servers.find(s => s.id === state.selectedId);
  if (!server || state.tools.saving || state.tools.status !== 'ready') return;
  const built = buildSelectionsPayload(state.tools.tools, state.tools.selectionMap);
  if (built.error) {
    state.feedback = { tone: 'error', text: built.error, stale: false };
    return renderMain();
  }
  state.tools.saving = true;
  const catalog = state.tools;
  state.feedback = { tone: '', text: '', stale: false };
  renderMain();
  try {
    const res = await saveMcpTools(server.id, server.revision, built.selections);
    if (!ui.fresh()) return;
    if (catalog !== state.tools || state.mode !== 'detail') return;
    updateServer({ ...server, revision: res.revision });
    state.tools = {
      status: 'ready',
      serverId: server.id,
      tools: res.tools,
      selectionMap: createToolSelectionState(res.tools, { anonymous: isAnonymousServer(server) }),
      error: '',
      refreshing: false,
      saving: false,
    };
    state.feedback = {
      tone: 'success',
      text: `工具授权已保存（已批准 ${built.selections.length} 个工具），下一轮普通网页对话生效。`,
      stale: false,
    };
  } catch (error) {
    if (catalog !== state.tools || state.mode !== 'detail') return;
    state.tools.saving = false;
    await runServerError(ctx, error);
  }
  if (ui.fresh()) renderAll();
}

function openDeleteServerDialog(ctx) {
  const { state, loaders, deletePrompt, renderAll } = ctx;
  const server = state.servers.find(s => s.id === state.selectedId);
  if (!server) return;
  deletePrompt.open({
    title: `删除 MCP 服务「${server.name}」？`,
    paragraphs: [
      `服务地址：${server.endpoint}`,
      '删除后将立即撤销访问权限、清除已加密凭据并阻止未交付的工具结果，此操作不可恢复。',
    ],
    async submit() {
      await deleteMcpServer(server.id, server.revision);
    },
    done() {
      loaders.abortAll();
      state.servers = state.servers.filter(item => item.id !== server.id);
      state.selectedId = state.servers[0]?.id ?? null;
      lastSelectedId = state.selectedId;
      state.feedback = { tone: 'success', text: `已删除 MCP 服务「${server.name}」。`, stale: false };
      renderAll();
      if (state.selectedId) loaders.loadBoth(state.selectedId);
    },
  });
}

function createDetailHandlers(ctx) {
  const { ui, state, loaders, policyLoader, openForm } = ctx;
  return {
    onEdit() {
      const server = state.servers.find(s => s.id === state.selectedId);
      if (server) openForm('edit', server);
    },
    onReloadAll: () => ui.reload(),
    onReloadTools: () => { if (state.selectedId) loaders.loadTools(state.selectedId); },
    onReloadMetrics: () => { if (state.selectedId) loaders.loadMetrics(state.selectedId); },
    onReloadGlobalPolicy: () => policyLoader.load(),
    onToggleStatus: () => toggleServerStatus(ctx),
    onCheckHealth: () => runManualHealthCheck(ctx),
    onRefreshTools: () => runRefreshTools(ctx),
    onSaveTools: () => runSaveTools(ctx),
    onDelete: () => openDeleteServerDialog(ctx),
  };
}

function renderEmptyServersPanel(ui, state, openForm) {
  const panel = el('section', null, 'panel empty-state mcp-empty');
  if (state.feedback.text) {
    const msg = el('p', state.feedback.text, 'mcp-feedback');
    msg.dataset.tone = state.feedback.tone;
    msg.setAttribute('role', 'status');
    panel.append(msg);
  }
  const actions = el('div', null, 'actions');
  actions.append(button('添加 MCP 服务', () => openForm('create'), 'primary'));
  ui.dockRefresh?.(actions, { prepend: true });
  panel.append(
    el('h2', '还没有配置 MCP 服务'),
    el('p', '添加服务并逐项批准工具，供普通网页对话使用。写入操作需要用户连接个人账号并逐次确认。'),
    actions,
  );
  return panel;
}

function buildWorkspaceShell(ui, state, openForm, selectServer) {
  const workspace = el('div', null, 'mcp-workspace');
  const listPanel = el('section', null, 'panel mcp-list-panel');
  const listHead = el('header', null, 'mcp-list-head');
  const listCopy = el('div', null, 'mcp-list-copy');
  const listHeading = el('h2', `MCP 服务 · ${state.servers.length}`);
  listHeading.id = 'mcp-list-title';
  listCopy.append(listHeading, el('small', '仅普通网页问答可用'));
  const listActions = el('div', null, 'mcp-list-actions');
  const addBtn = button('添加服务', () => openForm('create'), state.mode === 'create' ? 'secondary' : 'primary');
  addBtn.dataset.action = 'add-server';
  addBtn.disabled = state.mode === 'create';
  listActions.append(addBtn);
  ui.dockRefresh?.(listActions, { prepend: true, describedBy: listHeading.id });
  listHead.append(listCopy, listActions);

  const listWrap = el('div', null, 'mcp-server-list');
  for (const server of state.servers) {
    listWrap.append(buildServerListItem(server, state.mode === 'detail' ? state.selectedId : null, selectServer));
  }
  listPanel.append(listHead, listWrap);
  const mainSlot = el('div', null, 'mcp-main-slot');
  workspace.append(listPanel, mainSlot);
  return { workspace, mainSlot };
}

export async function mcp(ui) {
  ui.setRefreshHidden?.(true);
  ui.view.replaceChildren(renderAdminLoading('MCP 服务', '正在加载 MCP 服务列表…'));
  let loaded;
  try {
    loaded = await listMcpServers();
  } catch (error) {
    return handleAdminLoadError(ui, error, {
      heading: '无法加载 MCP 服务',
      forbiddenHeading: '无权管理 MCP 服务',
    });
  }
  if (!ui.fresh()) return;

  const initialId = loaded.servers.some(s => s.id === lastSelectedId)
    ? lastSelectedId
    : (loaded.servers[0]?.id ?? null);
  lastSelectedId = initialId;
  const state = {
    servers: loaded.servers, defaults: loaded.defaults, limitBounds: loaded.limitBounds,
    oauthHourOptions: loaded.oauthHourOptions, defaultOAuthHours: loaded.defaultOAuthHours,
    globalPolicy: { status: initialId ? 'loading' : 'idle', policy: null, error: '' },
    selectedId: initialId,
    mode: 'detail', editingServer: null, busyStatus: false, busyHealth: false,
    feedback: { tone: '', text: '', stale: false },
    tools: { status: 'loading', tools: [], selectionMap: new Map(), error: '', refreshing: false, saving: false },
    metrics: { status: 'loading', records: [], error: '' },
  };
  return mountWorkspace(ui, state);
}

function createServerEditor({ ui, state, loaders, policyLoader, updateServer, renderAll }) {
  const existingTools = state.mode === 'edit' && state.tools.status === 'ready'
    && state.tools.serverId === state.editingServer?.id ? state.tools.tools : null;
  return createMcpForm({
    ui, server: state.mode === 'edit' ? state.editingServer : null,
    defaults: state.defaults, limitBounds: state.limitBounds,
    oauthHourOptions: state.oauthHourOptions, defaultOAuthHours: state.defaultOAuthHours,
    globalPolicy: state.globalPolicy,
    onReloadGlobalPolicy: () => policyLoader.load(),
    existingTools,
    onCancel() {
      state.mode = 'detail';
      state.editingServer = null;
      renderAll();
      if (state.selectedId) loaders.loadBoth(state.selectedId);
    },
    onSaved(saved, notice) {
      updateServer(saved);
      state.selectedId = saved.id;
      lastSelectedId = saved.id;
      state.mode = 'detail';
      state.editingServer = null;
      state.feedback = { tone: notice.tone, text: notice.text, stale: false };
      renderAll();
      loaders.loadBoth(saved.id);
    },
  });
}

async function mountWorkspace(ui, state) {
  const root = el('div', null, 'mcp-root');
  const deletePrompt = confirmation(ui, 'mcp-delete', '确认删除', '正在删除…');
  ui.view.replaceChildren(root, deletePrompt.dialog);

  const updateServer = updated => {
    const idx = state.servers.findIndex(s => s.id === updated.id);
    if (idx >= 0) state.servers[idx] = updated;
    else state.servers.push(updated);
    state.servers.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  };

  let mainSlot = null;
  let activeFormSync = null;
  let activeFormCleanup = null;
  const loaders = createDetailLoaders(ui, state, () => renderMain());
  const policyLoader = createPolicyLoader(ui, state, () => {
    if (state.mode === 'create' || state.mode === 'edit') activeFormSync?.(state.globalPolicy);
    else if (state.selectedId) renderMain();
  });
  const openForm = (mode, server = null) => {
    loaders.abortAll();
    state.mode = mode;
    state.editingServer = server;
    state.feedback = { tone: '', text: '', stale: false };
    renderAll(true);
    if (state.globalPolicy.status === 'idle') policyLoader.load();
  };
  const ctx = { ui, state, loaders, policyLoader, deletePrompt, updateServer, renderAll, renderMain, openForm };
  const handlers = createDetailHandlers(ctx);

  function selectServer(id) {
    if (state.mode === 'detail' && id === state.selectedId) return;
    state.mode = 'detail';
    state.editingServer = null;
    state.selectedId = id;
    lastSelectedId = id;
    state.feedback = { tone: '', text: '', stale: false };
    renderAll();
    loaders.loadBoth(id);
  }

  function renderMain(focusForm = false) {
    if (!mainSlot) return;
    activeFormCleanup?.();
    activeFormCleanup = null;
    if (state.mode === 'create' || state.mode === 'edit') {
      const { form, focusFirst, syncGlobalPolicy, observeLayout, destroy } = createServerEditor(ctx);
      activeFormSync = syncGlobalPolicy;
      activeFormCleanup = destroy;
      mainSlot.replaceChildren(form);
      observeLayout?.();
      if (focusForm) focusFirst();
      return;
    }
    activeFormSync = null;
    const server = state.servers.find(s => s.id === state.selectedId);
    if (server) mainSlot.replaceChildren(buildDetailView(server, state, handlers));
  }

  function renderAll(focusForm = false) {
    if (!state.servers.length && state.mode === 'detail') {
      activeFormCleanup?.();
      activeFormCleanup = null;
      mainSlot = null;
      activeFormSync = null;
      return root.replaceChildren(renderEmptyServersPanel(ui, state, openForm));
    }
    if (!state.servers.length && state.mode === 'create') {
      ui.undockRefresh?.({ hidden: true });
      mainSlot = el('div', null, 'mcp-solo');
      root.replaceChildren(mainSlot);
      return renderMain(focusForm);
    }
    const shell = buildWorkspaceShell(ui, state, openForm, selectServer);
    mainSlot = shell.mainSlot;
    root.replaceChildren(shell.workspace);
    renderMain(focusForm);
  }

  renderAll();
  if (state.selectedId) await Promise.all([loaders.loadBoth(state.selectedId), policyLoader.load()]);
}
