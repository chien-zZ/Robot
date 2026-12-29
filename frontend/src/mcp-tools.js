import { button, element as el } from './ui.js';
import { metricKindLabel, metricOutcomeLabel, readOnlyMeta, toolStateMeta } from './mcp-api.js';
import { makeSelect } from './mcp-form-fields.js';
import { enhanceSelect } from './select.js';

function policies(tool) {
  const options = [];
  if (tool.state === 'missing' || !tool.schema) return options;
  if ((tool.canRead ?? tool.selectable) === true && ['declared', 'attestation_required'].includes(tool.readOnly)) {
    options.push(['personal', '个人只读'], ['shared', '共享只读']);
  }
  if (tool.canWrite === true) options.push(['R1', '个人写入 · R1'], ['R2', '个人写入 · R2']);
  return options;
}

function initialPolicy(tool) {
  return tool.canRead === undefined && tool.canWrite === undefined && tool.selectable ? 'shared' : '';
}

const writing = policy => policy === 'R1' || policy === 'R2';

export function createToolSelectionState(tools, previousTools = undefined) {
  const isDraft = previousTools !== undefined;
  const prevByName = new Map(Array.isArray(previousTools) ? previousTools.map(item => [item.name, item]) : []);
  const map = new Map();
  for (const tool of tools) {
    const prev = isDraft ? prevByName.get(tool.name) : tool;
    const policy = prev?.access === 'write' ? prev.risk : (prev?.personal ? 'personal' : 'shared');
    const keep = prev?.state === 'approved' && prev.fingerprint === tool.fingerprint
      && policies(tool).some(([value]) => value === policy);
    map.set(tool.name, {
      selected: keep,
      policy: keep ? policy : initialPolicy(tool),
      attested: keep && !writing(policy) && tool.readOnly === 'attestation_required' && prev.readOnlyAttested === true,
    });
  }
  return map;
}

function collectSelections(tools, selectionMap) {
  const selections = [];
  const incomplete = [];
  for (const tool of tools) {
    const entry = selectionMap.get(tool.name);
    if (!entry?.selected) continue;
    const { policy } = entry;
    const write = writing(policy);
    const attest = !write && tool.readOnly === 'attestation_required';
    if (!policies(tool).some(([value]) => value === policy) || (attest && !entry.attested)) {
      incomplete.push(tool.name);
      continue;
    }
    const choice = { name: tool.name, fingerprint: tool.fingerprint };
    if (write) Object.assign(choice, { access: 'write', risk: policy, personal: true });
    else if (tool.canRead !== undefined) Object.assign(choice, { access: 'read', personal: policy === 'personal' });
    if (attest) choice.attestedReadOnly = true;
    selections.push(choice);
  }
  return { selections, incomplete };
}

export function countSelectedTools(tools, selectionMap) {
  const { selections, incomplete } = collectSelections(tools, selectionMap);
  return { selected: selections.length + incomplete.length, incomplete: incomplete.length };
}

export function buildSelectionsPayload(tools, selectionMap) {
  const { selections, incomplete } = collectSelections(tools, selectionMap);
  if (incomplete.length) return { error: `请完成权限选择或只读确认：${incomplete.join('、')}` };
  return { selections };
}

function disabledReasonFor(tool) {
  if (tool.state === 'missing') return '该工具在上次目录刷新后已消失，当前不可用。';
  if (tool.readOnly === 'blocked') return '当前策略禁止批准此工具。';
  if (!tool.schema) return '该工具的参数定义不受当前安全策略支持，暂不可批准。';
  return '该工具当前不可批准。';
}

function makeBadge(label, tone, extraClass = '') {
  const node = el('span', label, ['mcp-badge', `tone-${tone}`, extraClass].filter(Boolean).join(' '));
  return node;
}

function buildSchemaDetails(tool) {
  const details = el('details', null, 'mcp-schema-details');
  details.append(el('summary', '查看参数定义与元信息'));
  const metaParts = [];
  if (tool.fingerprint) metaParts.push(`指纹：${tool.fingerprint.slice(0, 12)}`);
  if (tool.modelName) metaParts.push(`模型工具名：${tool.modelName}`);
  if (metaParts.length) details.append(el('small', metaParts.join(' · '), 'mono mcp-schema-meta'));
  const pre = el('pre', tool.schema ? JSON.stringify(tool.schema, null, 2) : '无可用参数定义', 'mcp-schema-pre');
  details.append(pre);
  return details;
}

function buildAttestationBox(tool, entry, onChange) {
  const box = el('div', null, 'mcp-attest-box');
  box.dataset.attested = String(Boolean(entry.attested));
  const label = el('label', null, 'mcp-attest-label');
  const check = el('input');
  check.type = 'checkbox';
  check.checked = Boolean(entry.attested);
  check.dataset.attestTool = tool.name;
  check.onchange = () => {
    entry.attested = check.checked;
    box.dataset.attested = String(entry.attested);
    onChange?.();
  };
  label.append(check, el('span', `我已核对服务文档与参数定义，确认「${tool.name}」仅用于只读查询`));
  box.append(label);
  return box;
}

function buildPolicy(tool, entry, options, onChange) {
  const panel = el('div', null, 'mcp-approval');
  const hint = el('small');
  const attest = el('div');
  const select = makeSelect([['', '请选择权限与风险'], ...options], entry.policy, `${tool.name} 的权限与风险`);
  const sync = () => {
    const write = writing(entry.policy);
    hint.textContent = write ? '仅限非破坏性变更。用户须先连接个人账号，每次写入都需单独确认。'
      : entry.policy === 'shared' ? '所有有权使用此工具的用户共享服务身份。'
        : entry.policy === 'personal' ? '仅使用当前用户的个人授权。' : '核对文档和参数后再选择。';
    if (write && tool.helpers) {
      hint.textContent += `请另行批准预览工具 ${tool.helpers.preview} 和回执工具 ${tool.helpers.receipt} 为个人只读。`;
    }
    attest.replaceChildren();
    if (entry.policy && !write && tool.readOnly === 'attestation_required') {
      attest.append(buildAttestationBox(tool, entry, onChange));
    }
  };
  select.onchange = () => {
    entry.policy = select.value;
    entry.attested = false;
    sync();
    onChange?.();
  };
  if (tool.canRead !== undefined || tool.canWrite !== undefined) panel.append(enhanceSelect(select), hint);
  panel.append(attest);
  sync();
  return panel;
}

function buildToolItem(tool, selectionMap, mode, onChange) {
  const entry = selectionMap.get(tool.name) || { selected: false, attested: false };
  selectionMap.set(tool.name, entry);
  const options = policies(tool);
  const canSelect = options.length > 0;

  const li = el('li', null, 'mcp-tool-item');
  li.dataset.toolName = tool.name;
  if (!canSelect) li.dataset.blocked = 'true';
  if (tool.state) li.dataset.state = tool.state;

  const head = el('div', null, 'mcp-tool-head');
  const pick = el('label', null, 'mcp-tool-pick');
  const box = el('input');
  box.type = 'checkbox';
  box.checked = canSelect && Boolean(entry.selected);
  box.disabled = !canSelect;
  box.dataset.selectTool = tool.name;
  pick.append(box, el('code', tool.name, 'mcp-tool-name'));

  const badges = el('div', null, 'mcp-tool-badges');
  if (mode === 'saved' && tool.state) {
    const st = toolStateMeta(tool.state);
    badges.append(makeBadge(st.label, st.tone));
  }
  if (tool.canWrite) {
    badges.append(makeBadge(tool.canRead ? '未声明读写类型' : '写入', 'warn'));
  } else {
    const ro = readOnlyMeta(tool.readOnly);
    badges.append(makeBadge(ro.label, ro.tone));
  }
  head.append(pick, badges);
  li.append(head);

  li.append(el('p', tool.description || '上游未提供工具说明。', tool.description ? 'mcp-tool-desc' : 'mcp-tool-desc is-empty'));

  if (!canSelect) {
    li.append(el('small', disabledReasonFor(tool), 'mcp-tool-reason'));
  }

  const detailsNode = buildSchemaDetails(tool);
  li.append(detailsNode);
  const syncPolicy = () => {
    li.querySelector('.mcp-approval')?.remove();
    if (canSelect && entry.selected) li.insertBefore(buildPolicy(tool, entry, options, onChange), detailsNode);
  };

  box.onchange = () => {
    entry.selected = box.checked;
    if (!entry.selected) Object.assign(entry, { attested: false, policy: initialPolicy(tool) });
    syncPolicy();
    onChange?.();
  };

  syncPolicy();
  return li;
}

export function renderToolCatalogList({ tools, selectionMap, mode = 'saved', onChange }) {
  const list = el('ul', null, 'mcp-tool-list');
  for (const tool of tools) {
    list.append(buildToolItem(tool, selectionMap, mode, onChange));
  }
  return list;
}

export function renderMetricsBody(container, state, onRetry) {
  if (state.status === 'loading') {
    container.setAttribute('aria-busy', 'true');
    const wrap = el('div', null, 'mcp-sub-loading');
    const msg = el('p', '正在加载调用与检查统计…', 'mcp-sub-status');
    msg.setAttribute('role', 'status');
    const skel = el('div', null, 'model-loading-skeleton');
    skel.setAttribute('aria-hidden', 'true');
    skel.append(
      el('div', null, 'model-skeleton-bar model-skeleton-input'),
      el('div', null, 'model-skeleton-bar model-skeleton-short'),
    );
    wrap.append(msg, skel);
    container.replaceChildren(wrap);
    return;
  }
  container.removeAttribute('aria-busy');
  if (state.status === 'error' || state.status === 'forbidden') {
    const box = el('div', null, `mcp-sub-state is-${state.status}`);
    const alert = el('p', state.error, 'admin-state-error');
    alert.setAttribute('role', 'alert');
    box.append(alert);
    if (state.status === 'error') box.append(button('重试', onRetry, 'secondary'));
    container.replaceChildren(box);
    return;
  }
  if (!state.records.length) {
    const empty = el('div', null, 'mcp-sub-state is-empty');
    empty.append(
      el('p', '暂无调用或健康检查统计'),
      el('small', '网页对话调用或执行健康检查后，按 UTC 自然日与自然月统计的次数会显示在这里。'),
    );
    container.replaceChildren(empty);
    return;
  }
  const table = el('table', null, 'mcp-metrics-table');
  const thead = el('thead');
  const headRow = el('tr');
  for (const [text, cls] of [['类别', ''], ['结果', ''], ['今日 (UTC)', 'num'], ['本月 (UTC)', 'num']]) {
    const th = el('th', text, cls);
    th.scope = 'col';
    headRow.append(th);
  }
  thead.append(headRow);
  const tbody = el('tbody');
  for (const item of state.records) {
    const tr = el('tr');
    tr.append(
      el('td', metricKindLabel(item.kind)),
      el('td', metricOutcomeLabel(item.outcome)),
      el('td', String(item.daily ?? 0), 'num'),
      el('td', String(item.monthly ?? 0), 'num'),
    );
    tbody.append(tr);
  }
  table.append(thead, tbody);
  container.replaceChildren(table);
}
