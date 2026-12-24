import { button, element as el } from './ui.js';
import { metricKindLabel, metricOutcomeLabel, readOnlyMeta, toolStateMeta } from './mcp-api.js';

export function createToolSelectionState(tools, previousTools = undefined) {
  const isDraft = previousTools !== undefined;
  const prevByName = new Map(Array.isArray(previousTools) ? previousTools.map(item => [item.name, item]) : []);
  const map = new Map();
  for (const tool of tools) {
    if (isDraft) {
      const prev = prevByName.get(tool.name);
      const keep = Boolean(
        prev && prev.state === 'approved' && prev.fingerprint === tool.fingerprint && tool.selectable,
      );
      map.set(tool.name, {
        selected: keep,
        attested: keep && tool.readOnly === 'attestation_required' && Boolean(prev.readOnlyAttested),
      });
    } else {
      const approved = tool.state === 'approved' && Boolean(tool.selectable);
      map.set(tool.name, {
        selected: approved,
        attested: approved && tool.readOnly === 'attestation_required' && Boolean(tool.readOnlyAttested),
      });
    }
  }
  return map;
}

export function countSelectedTools(tools, selectionMap) {
  let selected = 0;
  let unattested = 0;
  for (const tool of tools) {
    const entry = selectionMap.get(tool.name);
    if (!entry?.selected || !tool.selectable) continue;
    selected += 1;
    if (tool.readOnly === 'attestation_required' && !entry.attested) unattested += 1;
  }
  return { selected, unattested };
}

export function buildSelectionsPayload(tools, selectionMap) {
  const selections = [];
  const missingAttestations = [];
  for (const tool of tools) {
    const entry = selectionMap.get(tool.name);
    if (!entry?.selected || !tool.selectable) continue;
    if (tool.readOnly === 'attestation_required') {
      if (!entry.attested) {
        missingAttestations.push(tool.name);
        continue;
      }
      selections.push({ name: tool.name, fingerprint: tool.fingerprint, attestedReadOnly: true });
    } else if (tool.readOnly === 'declared') {
      selections.push({ name: tool.name, fingerprint: tool.fingerprint });
    }
  }
  if (missingAttestations.length) {
    return {
      error: `请先勾选确认以下工具仅用于只读查询：${missingAttestations.join('、')}`,
      missingAttestations,
    };
  }
  return { selections };
}

function disabledReasonFor(tool) {
  if (tool.state === 'missing') return '该工具在上次目录刷新后已消失，当前不可用。';
  if (tool.readOnly === 'blocked') return '该工具声明了写入或破坏性操作，按安全策略禁止批准。';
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

function buildToolItem(tool, selectionMap, mode, onChange) {
  const entry = selectionMap.get(tool.name) || { selected: false, attested: false };
  selectionMap.set(tool.name, entry);
  const canSelect = Boolean(tool.selectable && tool.state !== 'missing' && tool.readOnly !== 'blocked');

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
  const ro = readOnlyMeta(tool.readOnly);
  badges.append(makeBadge(ro.label, ro.tone));
  if (mode === 'saved' && tool.readOnly === 'attestation_required' && tool.readOnlyAttested) {
    badges.append(makeBadge('已人工确认', 'info'));
  }
  head.append(pick, badges);
  li.append(head);

  li.append(el('p', tool.description || '上游未提供工具说明。', tool.description ? 'mcp-tool-desc' : 'mcp-tool-desc is-empty'));

  if (!canSelect) {
    li.append(el('small', disabledReasonFor(tool), 'mcp-tool-reason'));
  }

  let attestNode = null;
  const syncAttestation = () => {
    if (canSelect && tool.readOnly === 'attestation_required' && entry.selected) {
      if (!attestNode) {
        attestNode = buildAttestationBox(tool, entry, onChange);
        li.insertBefore(attestNode, detailsNode);
      }
    } else if (attestNode) {
      attestNode.remove();
      attestNode = null;
    }
  };

  box.onchange = () => {
    entry.selected = box.checked;
    if (!entry.selected) entry.attested = false;
    syncAttestation();
    onChange?.();
  };

  const detailsNode = buildSchemaDetails(tool);
  li.append(detailsNode);
  syncAttestation();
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
