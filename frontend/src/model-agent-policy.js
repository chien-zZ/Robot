import { element as el } from './ui.js';

export const AGENT_POLICY_INT_FIELDS = [
  'toolBatches',
  'toolDispatches',
  'toolDispatchesPerTool',
  'consecutiveFailures',
  'invalidArgumentsPerTool',
  'generationRequests',
  'timeoutMs',
];

export const AGENT_POLICY_BOOL_FIELDS = [
  'reuseReads',
  'finalizeWithEvidence',
];

export const AGENT_POLICY_FIELDS = new Set([
  ...AGENT_POLICY_INT_FIELDS,
  ...AGENT_POLICY_BOOL_FIELDS,
]);

const POLICY_GROUPS = [
  {
    title: '工具派发与故障隔离',
    fields: [
      {
        key: 'toolBatches',
        label: '工具批次上限（批）',
        span: 'policy-span-2',
        hint: (min, max) => `范围 ${min}–${max}；每批最多受理 12 项本地与 MCP 工具提议。`,
      },
      {
        key: 'toolDispatches',
        label: '每轮派发总量（次）',
        span: 'policy-span-2',
        hint: (min, max) => `范围 ${min}–${max}；本地与 MCP 业务调用合并计入总量。`,
      },
      {
        key: 'toolDispatchesPerTool',
        label: '单工具派发上限（次）',
        span: 'policy-span-2',
        hint: (min, max) => `范围 ${min}–${max}；各工具独立计数，复用与参数校验失败不计入。`,
      },
      {
        key: 'consecutiveFailures',
        label: '单工具连续故障上限（次）',
        span: 'policy-span-3',
        hint: (min, max) => `范围 ${min}–${max}；达上限后仅暂停该工具，成功或无数据清零计数。`,
      },
      {
        key: 'invalidArgumentsPerTool',
        label: '单工具无效参数上限（次）',
        span: 'policy-span-3',
        hint: (min, max) => `范围 ${min}–${max}；参数格式错误次数达上限后暂停该工具。`,
      },
    ],
  },
  {
    title: '模型生成与回合时限',
    fields: [
      {
        key: 'generationRequests',
        label: '模型生成请求上限（次）',
        span: 'policy-span-3',
        hint: (min, max) => `范围 ${min}–${max}；含候选切换与协议重试，开启有据收尾时预留 1 次。`,
      },
      {
        key: 'timeoutMs',
        label: '普通回合总时限（毫秒）',
        span: 'policy-span-3',
        hint: (min, max) => `范围 ${min}–${max} 毫秒；开启有据收尾时为总结与审核预留时间。`,
      },
    ],
  },
];

const SWITCH_SPECS = [
  {
    key: 'reuseReads',
    label: '复用同轮安全读取结果',
    hint: '同一轮内参数一致的安全读取直接复用成功结果；MCP 复用前重新核对权限与批准状态。',
  },
  {
    key: 'finalizeWithEvidence',
    label: '达到预算时基于已有依据收尾',
    hint: '达到预算或重复查询无进展且已有依据时，用已锁定模型进行一次无工具总结并审核。',
  },
];

const FIELD_META = Object.fromEntries(
  POLICY_GROUPS.flatMap(group => group.fields.map(spec => [spec.key, spec])),
);

export function parseAgentPolicyData(data) {
  const hasPolicy = Boolean(data && Object.hasOwn(data, 'agentPolicy'));
  const hasBounds = Boolean(data && Object.hasOwn(data, 'agentPolicyBounds'));
  if (!hasPolicy && !hasBounds) return null;
  const raw = data?.agentPolicy;
  const bounds = data?.agentPolicyBounds;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)
    || !bounds || typeof bounds !== 'object' || Array.isArray(bounds)) {
    throw Error('智能体策略配置返回格式异常，请稍后重试。');
  }
  const policy = {};
  const parsedBounds = {};
  for (const key of AGENT_POLICY_INT_FIELDS) {
    const range = bounds[key];
    if (!Array.isArray(range) || range.length !== 2
      || !Number.isInteger(range[0]) || !Number.isInteger(range[1]) || range[0] > range[1]) {
      throw Error('智能体策略边界返回格式异常，请稍后重试。');
    }
    const value = raw[key];
    if (!Number.isInteger(value) || value < range[0] || value > range[1]) {
      throw Error('智能体策略配置返回格式异常，请稍后重试。');
    }
    parsedBounds[key] = [range[0], range[1]];
    policy[key] = value;
  }
  for (const key of AGENT_POLICY_BOOL_FIELDS) {
    if (typeof raw[key] !== 'boolean') {
      throw Error('智能体策略配置返回格式异常，请稍后重试。');
    }
    policy[key] = raw[key];
  }
  return { policy, bounds: parsedBounds };
}

function formatSeconds(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  const sec = Math.round((ms / 1000) * 10) / 10;
  return `${sec} 秒`;
}

function parseIntegerText(raw) {
  const text = String(raw ?? '').trim();
  if (!/^-?\d+$/u.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
}

function buildSwitchGroup(policy, onChange) {
  const group = el('div', null, 'policy-group');
  group.append(el('h4', '读取复用与有据收尾', 'policy-group-title'));
  const grid = el('div', null, 'policy-switches');
  const switches = {};
  for (const spec of SWITCH_SPECS) {
    const item = el('div', null, 'policy-switch-item');
    const wrap = el('label', null, 'switch');
    const box = el('input');
    box.type = 'checkbox';
    box.setAttribute('role', 'switch');
    box.checked = Boolean(policy[spec.key]);
    box.dataset.field = `agentPolicy.${spec.key}`;
    box.dataset.policyField = spec.key;
    box.onchange = () => onChange(spec.key);
    wrap.append(box, el('span', spec.label));
    item.append(wrap, el('small', spec.hint));
    grid.append(item);
    switches[spec.key] = box;
  }
  group.append(grid);
  return { group, switches };
}

function formatSummaryLine(values) {
  const batches = parseIntegerText(values.toolBatches);
  const total = parseIntegerText(values.toolDispatches);
  const perTool = parseIntegerText(values.toolDispatchesPerTool);
  const fails = parseIntegerText(values.consecutiveFailures);
  const gen = parseIntegerText(values.generationRequests);
  const timeout = parseIntegerText(values.timeoutMs);
  const effectivePerTool = total !== null && perTool !== null ? Math.min(total, perTool) : perTool;
  const perToolText = effectivePerTool !== null
    ? (total !== null && perTool !== null && perTool > total
      ? `单工具 ${effectivePerTool} 次（受总量约束）`
      : `单工具 ${effectivePerTool} 次`)
    : '单工具 —';
  return [
    `工具 ${batches ?? '—'} 批`,
    `总派发 ${total ?? '—'} 次`,
    perToolText,
    `连续故障 ${fails ?? '—'} 次`,
    `生成 ${gen ?? '—'} 次`,
    `时限 ${formatSeconds(timeout)}`,
    `安全复用：${values.reuseReads ? '开' : '关'}`,
    `有据收尾：${values.finalizeWithEvidence ? '开' : '关'}`,
  ].join(' · ');
}

function createNumericInputs(policy, bounds, onInput) {
  const inputs = {};
  const hints = {};
  const blocks = [];
  for (const group of POLICY_GROUPS) {
    const groupNode = el('div', null, 'policy-group');
    groupNode.append(el('h4', group.title, 'policy-group-title'));
    const grid = el('div', null, 'policy-grid');
    for (const spec of group.fields) {
      const [min, max] = bounds[spec.key];
      const input = el('input');
      input.type = 'number';
      input.min = String(min);
      input.max = String(max);
      input.step = '1';
      input.value = String(policy[spec.key]);
      input.dataset.field = `agentPolicy.${spec.key}`;
      input.dataset.policyField = spec.key;
      input.oninput = () => onInput(spec.key);
      const hint = el('small', spec.hint(min, max), 'policy-field-hint');
      const wrap = el('label', spec.label, spec.span);
      wrap.append(input, hint);
      grid.append(wrap);
      inputs[spec.key] = input;
      hints[spec.key] = hint;
    }
    groupNode.append(grid);
    blocks.push(groupNode);
  }
  return { inputs, hints, blocks };
}

function refreshPolicyHints(ctx) {
  const raw = {};
  for (const key of AGENT_POLICY_INT_FIELDS) raw[key] = ctx.inputs[key].value;
  for (const key of AGENT_POLICY_BOOL_FIELDS) raw[key] = Boolean(ctx.switches[key].checked);
  ctx.summaryBar.textContent = formatSummaryLine(raw);

  const total = parseIntegerText(raw.toolDispatches);
  const perTool = parseIntegerText(raw.toolDispatchesPerTool);
  const [pMin, pMax] = ctx.bounds.toolDispatchesPerTool;
  const basePerTool = FIELD_META.toolDispatchesPerTool.hint(pMin, pMax);
  ctx.hints.toolDispatchesPerTool.textContent = total !== null && perTool !== null && perTool > total
    ? `${basePerTool} 当前受总派发上限约束，单工具实际最多 ${total} 次。`
    : basePerTool;

  const timeout = parseIntegerText(raw.timeoutMs);
  const [tMin, tMax] = ctx.bounds.timeoutMs;
  const secNote = timeout !== null && timeout > 0 ? `（当前约 ${formatSeconds(timeout)}）` : '';
  ctx.hints.timeoutMs.textContent = `范围 ${tMin}–${tMax} 毫秒${secNote}；开启有据收尾时为总结与审核预留时间。`;
}

function clearPolicyErrors(ctx, fieldKey = '') {
  let anyInvalid = false;
  for (const key of AGENT_POLICY_FIELDS) {
    const node = ctx.inputs[key] ?? ctx.switches[key];
    if (!node) continue;
    if (!fieldKey || fieldKey === key) {
      node.removeAttribute('aria-invalid');
      node.removeAttribute('aria-describedby');
    } else if (node.getAttribute('aria-invalid') === 'true') {
      anyInvalid = true;
    }
  }
  if (!anyInvalid) {
    ctx.statusLine.textContent = '';
    delete ctx.statusLine.dataset.tone;
  }
}

function readPolicyPayload(ctx) {
  const value = {};
  for (const key of AGENT_POLICY_INT_FIELDS) {
    const [min, max] = ctx.bounds[key];
    const num = parseIntegerText(ctx.inputs[key].value);
    if (num === null || num < min || num > max) {
      return {
        error: `${FIELD_META[key].label}须为 ${min}–${max} 的整数。`,
        field: `agentPolicy.${key}`,
      };
    }
    value[key] = num;
  }
  for (const key of AGENT_POLICY_BOOL_FIELDS) {
    value[key] = Boolean(ctx.switches[key].checked);
  }
  return { value };
}

function syncPolicyValues(ctx, nextData) {
  const next = parseAgentPolicyData(nextData);
  if (!next) return;
  ctx.bounds = next.bounds;
  for (const key of AGENT_POLICY_INT_FIELDS) {
    const [min, max] = ctx.bounds[key];
    ctx.inputs[key].min = String(min);
    ctx.inputs[key].max = String(max);
    ctx.inputs[key].value = String(next.policy[key]);
    ctx.hints[key].textContent = FIELD_META[key].hint(min, max);
  }
  for (const key of AGENT_POLICY_BOOL_FIELDS) {
    ctx.switches[key].checked = Boolean(next.policy[key]);
  }
  clearPolicyErrors(ctx);
  refreshPolicyHints(ctx);
}

function showPolicyError(ctx, fieldName, message) {
  ctx.details.open = true;
  ctx.statusLine.dataset.tone = 'error';
  ctx.statusLine.textContent = message;
  const key = fieldName.startsWith('agentPolicy.') ? fieldName.slice('agentPolicy.'.length) : '';
  const target = key ? (ctx.inputs[key] ?? ctx.switches[key]) : null;
  if (target) {
    target.setAttribute('aria-invalid', 'true');
    target.setAttribute('aria-describedby', ctx.statusLine.id);
    target.scrollIntoView?.({ block: 'nearest' });
    target.focus?.();
    return true;
  }
  ctx.statusLine.scrollIntoView?.({ block: 'nearest' });
  return true;
}

export function createAgentPolicySection(initialData) {
  const parsed = parseAgentPolicyData(initialData);
  const section = el('section', null, 'model-section model-policy-section');
  if (!parsed) {
    section.hidden = true;
    return {
      section, available: false,
      read: () => ({ value: null }), sync: () => {}, clearError: () => {}, showError: () => false,
    };
  }

  const head = el('div', null, 'model-section-head');
  const copy = el('div', null, 'model-section-copy');
  copy.append(
    el('h3', '普通回合智能体策略'),
    el('p', '控制普通问答中本地工具与 MCP 外部工具的派发上限、故障隔离、读取复用及有据收尾；审核额度与差旅办理独立计费。'),
  );
  head.append(copy);

  const summaryBar = el('p', '', 'policy-summary-bar');
  const details = el('details', null, 'model-policy-details');
  details.append(el('summary', '高级策略参数（9 项配置）'));
  const body = el('div', null, 'model-policy-body');
  const statusLine = el('p', '', 'policy-status');
  statusLine.id = 'agent-policy-status';
  statusLine.setAttribute('role', 'status');

  const ctx = { bounds: parsed.bounds, summaryBar, details, statusLine, inputs: {}, hints: {}, switches: {} };
  const onEdit = key => { clearPolicyErrors(ctx, key); refreshPolicyHints(ctx); };
  const numeric = createNumericInputs(parsed.policy, parsed.bounds, onEdit);
  const switchBuilt = buildSwitchGroup(parsed.policy, onEdit);
  ctx.inputs = numeric.inputs;
  ctx.hints = numeric.hints;
  ctx.switches = switchBuilt.switches;

  body.append(statusLine, ...numeric.blocks, switchBuilt.group);
  details.append(body);
  section.append(head, summaryBar, details);
  refreshPolicyHints(ctx);

  return {
    section,
    available: true,
    read: () => readPolicyPayload(ctx),
    sync: nextData => syncPolicyValues(ctx, nextData),
    clearError: () => clearPolicyErrors(ctx),
    showError: (fieldName, message) => showPolicyError(ctx, fieldName, message),
  };
}
