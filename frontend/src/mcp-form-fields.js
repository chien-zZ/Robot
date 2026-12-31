import { button, element as el } from './ui.js';
import {
  AUTH_MODES, HEALTH_PRESETS, MAX_RESPONSIBILITY_CHARS, countResponsibilityChars,
  healthPresetFor, resolveMcpOverrideInfo,
} from './mcp-api.js';
import { createResponsibilityField } from './mcp-responsibility.js';
import { enhanceSelect } from './select.js';

export const MAX_EXTRA_ENTRIES = 12;

export const ADVANCED_FIELDS = new Set([
  'queryParams', 'extraHeaders', 'limits',
  'connectMs', 'executionMs', 'callsPerTurn', 'consecutiveFailures', 'resultBytes', 'dailyLimit', 'monthlyLimit',
]);

export function makeInput(type, value, placeholder = '') {
  const input = el('input');
  input.type = type;
  input.value = value ?? '';
  if (placeholder) input.placeholder = placeholder;
  return input;
}

export function makeSelect(options, value, ariaLabel) {
  const select = el('select');
  if (ariaLabel) select.setAttribute('aria-label', ariaLabel);
  for (const [optVal, text] of options) {
    const option = el('option', text);
    option.value = optVal;
    select.append(option);
  }
  select.value = value;
  return select;
}

export function createKeyValueEditor({ fieldName, title, hint, addLabel, initial, keyPlaceholder, valuePlaceholder, onEdit }) {
  const section = el('div', null, 'mcp-kv-group');
  section.dataset.field = fieldName;
  const head = el('div', null, 'mcp-kv-head');
  const copy = el('div', null, 'mcp-kv-copy');
  copy.append(el('strong', title), el('small', hint));
  const list = el('div', null, 'mcp-kv-list');
  const rows = Object.entries(initial || {}).map(([key, value]) => ({ key, value: String(value ?? '') }));

  const addBtn = button(addLabel, () => {
    if (rows.length >= MAX_EXTRA_ENTRIES) return;
    rows.push({ key: '', value: '' });
    render();
    list.lastElementChild?.querySelector('input')?.focus();
    onEdit();
  }, 'secondary');

  function render() {
    addBtn.disabled = rows.length >= MAX_EXTRA_ENTRIES;
    list.replaceChildren();
    if (!rows.length) {
      list.append(el('small', '当前未配置额外项。', 'mcp-kv-empty'));
      return;
    }
    rows.forEach((row, index) => {
      const line = el('div', null, 'mcp-kv-row');
      const kInput = makeInput('text', row.key, keyPlaceholder);
      kInput.setAttribute('aria-label', `${title} 名称 ${index + 1}`);
      kInput.oninput = () => { row.key = kInput.value; onEdit(); };
      const vInput = makeInput('text', row.value, valuePlaceholder);
      vInput.setAttribute('aria-label', `${title} 值 ${index + 1}`);
      vInput.oninput = () => { row.value = vInput.value; onEdit(); };
      const del = button('移除', () => {
        rows.splice(index, 1);
        render();
        onEdit();
      }, 'quiet destructive');
      del.setAttribute('aria-label', `移除${title} ${index + 1}`);
      line.append(kInput, vInput, del);
      list.append(line);
    });
  }

  head.append(copy, addBtn);
  section.append(head, list);
  render();

  return {
    node: section,
    hasEntries: () => rows.some(r => r.key.trim() || r.value.trim()),
    read() {
      const result = {};
      for (const row of rows) {
        const key = row.key.trim();
        if (!key && !row.value.trim()) continue;
        if (!key) return { error: `${title}存在未填写名称的条目。`, field: fieldName };
        if (Object.hasOwn(result, key)) return { error: `${title}存在重复名称「${key}」。`, field: fieldName };
        result[key] = row.value;
      }
      return { value: result };
    },
  };
}

function parseIntField(raw, { label, field, min, max, allowEmpty = false, fallback = null }) {
  const text = String(raw ?? '').trim();
  if (!text) {
    if (allowEmpty) return { value: fallback };
    return { error: `请填写${label}。`, field };
  }
  if (!/^-?\d+$/u.test(text)) return { error: `${label}必须为整数。`, field };
  const num = Number(text);
  if (!Number.isSafeInteger(num) || num < min || num > max) {
    return { error: `${label}须在 ${min}–${max} 之间。`, field };
  }
  return { value: num };
}

function buildHealthScheduleFields(limits, defaults, limitBounds, onAnyEdit) {
  const [intMin, intMax] = limitBounds.healthIntervalSeconds;
  const [capMin, capMax] = limitBounds.healthDailyLimit;
  const presetVal = healthPresetFor(limits.healthIntervalSeconds);
  const healthPreset = makeSelect(HEALTH_PRESETS, presetVal, '健康检查方式');
  healthPreset.dataset.field = 'healthIntervalSeconds';
  const healthPresetWrap = el('label', '健康检查计划', 'mcp-span-3');
  healthPresetWrap.append(healthPreset);
  enhanceSelect(healthPreset);

  const customInterval = makeInput(
    'number',
    presetVal === 'custom' ? String(limits.healthIntervalSeconds) : '',
    `${intMin}–${intMax}`,
  );
  customInterval.min = String(intMin);
  customInterval.max = String(intMax);
  customInterval.step = '1';
  customInterval.dataset.field = 'healthIntervalSeconds';
  customInterval.oninput = () => onAnyEdit('healthIntervalSeconds');
  const customIntervalWrap = el('label', '自定义检查间隔（秒）', 'mcp-span-3');
  customIntervalWrap.append(customInterval, el('small', `范围 ${intMin}–${intMax} 秒。`));

  const healthCap = makeInput('number', String(limits.healthDailyLimit), `${capMin}–${capMax}`);
  healthCap.min = String(capMin);
  healthCap.max = String(capMax);
  healthCap.step = '1';
  healthCap.dataset.field = 'healthDailyLimit';
  healthCap.oninput = () => onAnyEdit('healthDailyLimit');
  const healthCapWrap = el('label', '每日健康检查上限（次）', 'mcp-span-3');
  healthCapWrap.append(
    healthCap,
    el('small', `范围 ${capMin}–${capMax}，默认 ${defaults.healthDailyLimit} 次/日（按 UTC 计）。`),
  );

  return {
    nodes: [healthPresetWrap, customIntervalWrap, healthCapWrap],
    inputs: { healthPreset, customInterval, healthCap },
    customIntervalWrap,
  };
}

function oauthFields(server, oauthHourOptions, defaultOAuthHours, onAnyEdit, onConnEdit) {
  const panel = el('details', null, 'mcp-oauth mcp-span-6');
  const currentHours = Number.isInteger(server?.oauthHours) ? server.oauthHours : defaultOAuthHours;
  panel.open = Boolean(server?.oauth || (server?.oauthHours != null && server.oauthHours !== defaultOAuthHours));
  const grid = el('div', null, 'mcp-advanced-body mcp-form-grid');
  const fields = [
    ['authorizationEndpoint', '授权地址', 'url'],
    ['tokenEndpoint', '令牌地址', 'url'],
    ['clientId', '公开客户端 ID', 'text'],
    ['scope', '授权范围（选填）', 'text'],
    ['redirectUri', '聊天站点回调地址', 'url'],
  ];
  const inputs = fields.map(([key, text, type]) => {
    const input = makeInput(type, server?.oauth?.[key]);
    input.dataset.field = 'oauth.' + key;
    input.oninput = () => onConnEdit(input.dataset.field);
    const label = el('label', text, key === 'redirectUri' ? 'mcp-span-6' : 'mcp-span-3');
    label.append(input);
    if (key === 'redirectUri') label.append(el('small', '例如 https://chat.example.org/api/me/mcp/oauth/callback'));
    grid.append(label);
    return [key, input];
  });
  const oauthHours = makeSelect(
    (oauthHourOptions || []).map(opt => [String(opt.hours), opt.label]),
    String(currentHours),
    '个人 OAuth 授权有效期',
  );
  oauthHours.name = 'oauthHours';
  oauthHours.dataset.field = 'oauthHours';
  oauthHours.onchange = () => onAnyEdit('oauthHours');
  const hoursLabel = el('label', '个人 OAuth 授权有效期', 'mcp-span-3');
  hoursLabel.append(oauthHours, el('small', '仅影响后续新授权的有效期，修改不会撤销已有个人连接。'));
  enhanceSelect(oauthHours);
  grid.append(hoursLabel);
  panel.append(el('summary', '个人 OAuth 授权（选填）'), grid,
    el('small', '使用授权码与 PKCE，无需客户端密钥。清空所有字段可移除 OAuth。修改授权端点或客户端信息后需重新审批工具，用户需重新连接。'));
  const read = () => inputs.some(([, input]) => input.value.trim())
    ? Object.fromEntries(inputs.map(([key, input]) => [key, input.value.trim()])) : null;
  const original = JSON.stringify(read());
  return { panel, read, changed: () => JSON.stringify(read()) !== original, hoursInput: oauthHours };
}

export function buildBaseFields(server, defaults, limitBounds, oauthHourOptions, defaultOAuthHours, onAnyEdit, onConnEdit) {
  const limits = { ...defaults, ...(server?.limits || {}) };
  const auth = server?.auth || { mode: 'none', name: '', configured: false };
  const grid = el('div', null, 'mcp-form-grid');

  const name = makeInput('text', server?.name || '', '例如：天气查询服务');
  name.maxLength = 100;
  name.dataset.field = 'name';
  name.oninput = () => onAnyEdit('name');
  const nameWrap = el('label', '服务名称', 'mcp-span-3');
  nameWrap.append(name);

  const endpoint = makeInput('url', server?.endpoint || '', 'https://weather.chukai.io/mcp');
  endpoint.maxLength = 2048;
  endpoint.dataset.field = 'endpoint';
  endpoint.oninput = () => onConnEdit('endpoint');
  const endpointWrap = el('label', '服务地址（Streamable HTTP）', 'mcp-span-6');
  endpointWrap.append(endpoint, el('small', '默认使用公开 HTTPS。内网 HTTPS 或本机回环 HTTP 地址须事先加入部署信任名单。'));

  const authMode = makeSelect(AUTH_MODES, auth.mode || 'none', '认证方式');
  authMode.dataset.field = 'auth';
  const authModeWrap = el('label', '服务认证方式', 'mcp-span-3');
  authModeWrap.append(authMode);
  enhanceSelect(authMode);

  const authName = makeInput('text', auth.name || '', '例如：X-Api-Key');
  authName.maxLength = 64;
  authName.dataset.field = 'auth';
  authName.oninput = () => onConnEdit('auth');
  const authNameLabelText = el('span', '请求头名称');
  const authNameWrap = el('label', null, 'mcp-span-3');
  authNameWrap.append(authNameLabelText, authName);

  const authSecret = makeInput('password', '', '输入认证凭据');
  authSecret.autocomplete = 'new-password';
  authSecret.dataset.field = 'auth.secret';
  authSecret.oninput = () => onConnEdit('auth.secret');
  const authSecretHint = el('small');
  const authSecretWrap = el('label', '认证凭据（密钥 / 令牌）', 'mcp-span-6');
  authSecretWrap.append(authSecret, authSecretHint);

  const notes = el('textarea');
  notes.rows = 3;
  notes.maxLength = 2000;
  notes.value = server?.notes || '';
  notes.placeholder = '记录服务文档链接、业务用途或只读确认依据（选填）';
  notes.dataset.field = 'notes';
  notes.oninput = () => onAnyEdit('notes');
  const notesWrap = el('label', '备注说明（选填）', 'mcp-span-6');
  notesWrap.append(notes);

  const health = buildHealthScheduleFields(limits, defaults, limitBounds, onAnyEdit);
  const oauth = oauthFields(server, oauthHourOptions, defaultOAuthHours, onAnyEdit, onConnEdit);
  const responsibilityField = createResponsibilityField(server, onAnyEdit);
  grid.append(
    nameWrap, authModeWrap, responsibilityField.wrap, endpointWrap,
    authNameWrap, authSecretWrap, oauth.panel, ...health.nodes, notesWrap,
  );
  return {
    grid,
    responsibilityField,
    inputs: {
      name, responsibility: responsibilityField.input, endpoint, authMode,
      authName, authSecret, oauth, oauthHours: oauth.hoursInput, ...health.inputs, notes,
    },
    wraps: { authNameWrap, authNameLabelText, authSecretWrap, authSecretHint, customIntervalWrap: health.customIntervalWrap },
  };
}

function inheritOptionLabel(field, globalPolicy) {
  const baseInfo = resolveMcpOverrideInfo(field, null, globalPolicy);
  const unit = field === 'callsPerTurn' ? '次/轮' : '次';
  return baseInfo.globalCap !== null
    ? `继承全局策略（当前 ${baseInfo.globalCap} ${unit}）`
    : '继承全局策略';
}

function buildOverrideControl({ field, label, value, bounds, globalPolicy, onEdit }) {
  const [min, max] = bounds;
  let currentPolicy = globalPolicy;
  const modeSelect = makeSelect(
    [['inherit', inheritOptionLabel(field, currentPolicy)], ['custom', '单独收紧上限']],
    value == null ? 'inherit' : 'custom',
    `${label}方式`,
  );
  modeSelect.dataset.overrideMode = field;

  const numInput = makeInput('number', value == null ? '' : String(value), `${min}–${max}`);
  numInput.min = String(min);
  numInput.max = String(max);
  numInput.step = '1';
  numInput.dataset.field = field;

  const modeWrap = el('label', label, 'mcp-override-mode');
  modeWrap.append(modeSelect);
  enhanceSelect(modeSelect);

  const numWrap = el('label', `自定义上限（${min}–${max}）`, 'mcp-override-input');
  numWrap.append(numInput);

  const effectiveHint = el('small', '', 'mcp-override-effective');
  const sync = () => {
    const isCustom = modeSelect.value === 'custom';
    numWrap.hidden = !isCustom;
    numInput.disabled = !isCustom;
    if (!isCustom) {
      delete effectiveHint.dataset.tone;
      effectiveHint.textContent = `当前生效：${resolveMcpOverrideInfo(field, null, currentPolicy).summary}`;
      return;
    }
    const parsed = parseIntField(numInput.value, { label, field, min, max });
    if (parsed.error) {
      delete effectiveHint.dataset.tone;
      effectiveHint.textContent = `请填写 ${min}–${max} 的整数；仅可收紧，不能扩大全局上限。`;
      return;
    }
    const info = resolveMcpOverrideInfo(field, parsed.value, currentPolicy);
    if (info.clamped) effectiveHint.dataset.tone = 'warn';
    else delete effectiveHint.dataset.tone;
    effectiveHint.textContent = `当前生效：${info.summary}`;
  };
  const syncGlobalPolicy = nextPolicy => {
    currentPolicy = nextPolicy;
    const inheritOpt = modeSelect.options[0];
    const nextLabel = inheritOptionLabel(field, currentPolicy);
    if (inheritOpt && inheritOpt.textContent !== nextLabel) inheritOpt.textContent = nextLabel;
    sync();
  };
  modeSelect.onchange = () => { sync(); onEdit(field); };
  numInput.oninput = () => { sync(); onEdit(field); };
  sync();

  const card = el('div', null, 'mcp-override-card');
  card.dataset.overrideField = field;
  card.append(modeWrap, numWrap, effectiveHint);
  return {
    card,
    modeSelect,
    numInput,
    syncGlobalPolicy,
    read() {
      if (modeSelect.value !== 'custom') return { value: null };
      return parseIntField(numInput.value, { label, field, min, max });
    },
  };
}

function renderPolicyStatusBar(bar, globalPolicy, onReloadGlobalPolicy) {
  bar.replaceChildren();
  const status = globalPolicy?.status || 'ready';
  if (status === 'ready' || status === 'idle') {
    bar.hidden = true;
    delete bar.dataset.status;
    return;
  }
  bar.hidden = false;
  bar.dataset.status = status;
  if (status === 'loading') {
    bar.setAttribute('role', 'status');
    bar.append(el('span', '正在加载全局普通回合策略…'));
    return;
  }
  bar.setAttribute('role', 'alert');
  if (status === 'forbidden') {
    bar.append(el('span', `无权读取全局策略：${globalPolicy.error}。仍可保存本服务配置，但无法核对全局上限。`));
    return;
  }
  bar.append(el('span', `未能加载全局策略：${globalPolicy.error}`));
  if (onReloadGlobalPolicy) {
    const retry = button('重试加载全局策略', onReloadGlobalPolicy, 'secondary');
    retry.dataset.action = 'retry-global-policy';
    bar.append(retry);
  }
}

function buildOverrideSection(limits, limitBounds, globalPolicy, onAnyEdit, onReloadGlobalPolicy) {
  const section = el('div', null, 'mcp-override-section');
  const head = el('div', null, 'mcp-override-head');
  head.append(
    el('strong', '单工具回合策略覆盖'),
    el('small', '作用于该服务的每一个工具，默认继承「模型设置」中的全局普通回合策略；仅可收紧，不能扩大全局上限。'),
  );
  const policyStatusBar = el('div', null, 'mcp-policy-banner mcp-policy-form-banner');
  renderPolicyStatusBar(policyStatusBar, globalPolicy, onReloadGlobalPolicy);
  const grid = el('div', null, 'mcp-override-grid');
  const callsPerTurn = buildOverrideControl({
    field: 'callsPerTurn',
    label: '单工具每轮派发上限',
    value: limits.callsPerTurn,
    bounds: limitBounds.callsPerTurn,
    globalPolicy,
    onEdit: onAnyEdit,
  });
  const consecutiveFailures = buildOverrideControl({
    field: 'consecutiveFailures',
    label: '单工具连续故障上限',
    value: limits.consecutiveFailures,
    bounds: limitBounds.consecutiveFailures,
    globalPolicy,
    onEdit: onAnyEdit,
  });
  grid.append(callsPerTurn.card, consecutiveFailures.card);
  section.append(head, policyStatusBar, grid);
  const syncGlobalPolicy = nextPolicy => {
    renderPolicyStatusBar(policyStatusBar, nextPolicy, onReloadGlobalPolicy);
    callsPerTurn.syncGlobalPolicy(nextPolicy);
    consecutiveFailures.syncGlobalPolicy(nextPolicy);
  };
  return { section, overrideControls: { callsPerTurn, consecutiveFailures }, syncGlobalPolicy };
}

export function buildAdvancedFields(
  server, defaults, limitBounds, globalPolicy, onAnyEdit, onConnEdit, onReloadGlobalPolicy,
) {
  const limits = { ...defaults, ...(server?.limits || {}) };
  const details = el('details', null, 'mcp-advanced');
  const hasCustomAdvanced = Boolean(
    globalPolicy?.status === 'error'
    || globalPolicy?.status === 'forbidden'
    || Object.keys(server?.extraHeaders || {}).length
    || Object.keys(server?.queryParams || {}).length
    || (server && (
      limits.connectMs !== defaults.connectMs
      || limits.executionMs !== defaults.executionMs
      || limits.callsPerTurn !== defaults.callsPerTurn
      || limits.consecutiveFailures !== defaults.consecutiveFailures
      || limits.resultBytes !== defaults.resultBytes
      || limits.dailyLimit !== defaults.dailyLimit
      || limits.monthlyLimit !== defaults.monthlyLimit
    )),
  );
  details.open = hasCustomAdvanced;
  details.append(el('summary', '高级选项（请求头、查询参数与调用限额）'));

  const body = el('div', null, 'mcp-advanced-body');
  const headersEditor = createKeyValueEditor({
    fieldName: 'extraHeaders',
    title: '额外请求头',
    hint: '最多 12 项，仅允许 Accept-Language 或安全 X-* 自定义头，保存后名称自动转为小写；不可填入认证或敏感头。',
    addLabel: '添加请求头',
    initial: server?.extraHeaders,
    keyPlaceholder: '例如：Accept-Language 或 X-Client',
    valuePlaceholder: '公开字符串值',
    onEdit: () => onConnEdit('extraHeaders'),
  });
  const paramsEditor = createKeyValueEditor({
    fieldName: 'queryParams',
    title: '额外查询参数',
    hint: '最多 12 项公开查询参数，不可包含凭据或与查询认证参数重名。',
    addLabel: '添加查询参数',
    initial: server?.queryParams,
    keyPlaceholder: '参数名',
    valuePlaceholder: '公开参数值',
    onEdit: () => onConnEdit('queryParams'),
  });

  const overrides = buildOverrideSection(limits, limitBounds, globalPolicy, onAnyEdit, onReloadGlobalPolicy);
  const limGrid = el('div', null, 'mcp-form-grid mcp-limits-grid');
  const numField = (labelText, field, value, { span = 'mcp-span-2', placeholder = '', hintText = '' }) => {
    const [min, max] = limitBounds[field];
    const input = makeInput('number', value == null ? '' : String(value), placeholder);
    input.min = String(min);
    input.max = String(max);
    input.step = '1';
    input.dataset.field = field;
    input.oninput = () => onAnyEdit(field);
    const wrap = el('label', labelText, span);
    wrap.append(input);
    if (hintText) wrap.append(el('small', hintText));
    limGrid.append(wrap);
    return input;
  };
  const [cMin, cMax] = limitBounds.connectMs;
  const [eMin, eMax] = limitBounds.executionMs;
  const [rMin, rMax] = limitBounds.resultBytes;
  const limitInputs = {
    connectMs: numField('建连超时（毫秒）', 'connectMs', limits.connectMs, {
      hintText: `${cMin}–${cMax}，默认 ${defaults.connectMs}`,
    }),
    executionMs: numField('执行超时（毫秒）', 'executionMs', limits.executionMs, {
      hintText: `${eMin}–${eMax}，默认 ${defaults.executionMs}`,
    }),
    resultBytes: numField('结果上限（字节）', 'resultBytes', limits.resultBytes, {
      hintText: `${rMin}–${rMax}，默认 ${defaults.resultBytes}`,
    }),
    dailyLimit: numField('每日调用上限（选填）', 'dailyLimit', limits.dailyLimit, {
      span: 'mcp-span-3', placeholder: '不限', hintText: '按 UTC 日计，留空不限',
    }),
    monthlyLimit: numField('每月调用上限（选填）', 'monthlyLimit', limits.monthlyLimit, {
      span: 'mcp-span-3', placeholder: '不限', hintText: '按 UTC 月计，留空不限',
    }),
  };
  body.append(headersEditor.node, paramsEditor.node, overrides.section, limGrid);
  details.append(body);
  return {
    details, headersEditor, paramsEditor, limitInputs,
    overrideControls: overrides.overrideControls,
    syncGlobalPolicy: overrides.syncGlobalPolicy,
  };
}

function validateResponsibility(responsibility) {
  if ((typeof responsibility.isWellFormed === 'function' && !responsibility.isWellFormed())
    || responsibility.includes('\0')) {
    return { error: '主要职责包含无效字符，请检查后重试。', field: 'responsibility' };
  }
  if (countResponsibilityChars(responsibility) > MAX_RESPONSIBILITY_CHARS) {
    return { error: `主要职责不能超过 ${MAX_RESPONSIBILITY_CHARS} 个字符。`, field: 'responsibility' };
  }
  return null;
}

function readLimitsPayload({ inputs, limitInputs, overrideControls, limitBounds }) {
  let healthIntervalSeconds = null;
  if (inputs.healthPreset.value === 'custom') {
    const [intMin, intMax] = limitBounds.healthIntervalSeconds;
    const parsed = parseIntField(inputs.customInterval.value, {
      label: '自定义检查间隔', field: 'healthIntervalSeconds', min: intMin, max: intMax,
    });
    if (parsed.error) return parsed;
    healthIntervalSeconds = parsed.value;
  } else if (inputs.healthPreset.value !== 'manual') {
    healthIntervalSeconds = Number(inputs.healthPreset.value);
  }
  const callsRes = overrideControls.callsPerTurn.read();
  if (callsRes.error) return callsRes;
  const failsRes = overrideControls.consecutiveFailures.read();
  if (failsRes.error) return failsRes;
  const specs = [
    ['connectMs', limitInputs.connectMs.value, '建连超时', false],
    ['executionMs', limitInputs.executionMs.value, '执行超时', false],
    ['resultBytes', limitInputs.resultBytes.value, '结果字节上限', false],
    ['dailyLimit', limitInputs.dailyLimit.value, '每日调用上限', true],
    ['monthlyLimit', limitInputs.monthlyLimit.value, '每月调用上限', true],
    ['healthDailyLimit', inputs.healthCap.value, '每日健康检查上限', false],
  ];
  const limits = { healthIntervalSeconds, callsPerTurn: callsRes.value, consecutiveFailures: failsRes.value };
  for (const [field, raw, label, allowEmpty] of specs) {
    const [min, max] = limitBounds[field];
    const parsed = parseIntField(raw, { label, field, min, max, allowEmpty, fallback: null });
    if (parsed.error) return parsed;
    limits[field] = parsed.value;
  }
  return { limits };
}

export function readFormPayload({
  server, inputs, limitInputs, overrideControls, limitBounds, oauthHourOptions, headersEditor, paramsEditor,
  skipResponsibility = false, omitEditorial = false,
}) {
  const name = inputs.name.value.trim();
  const endpoint = inputs.endpoint.value.trim();
  const responsibility = inputs.responsibility.value;
  if (!name) return { error: '请填写服务名称。', field: 'name' };
  const respError = skipResponsibility ? null : validateResponsibility(responsibility);
  if (respError) return respError;
  if (!endpoint) return { error: '请填写服务地址。', field: 'endpoint' };
  const oauth = inputs.oauth.read();
  const missing = oauth && Object.keys(oauth).find(key => key !== 'scope' && !oauth[key]);
  if (missing) return { error: '请补齐个人 OAuth 配置，或清空全部字段。', field: 'oauth.' + missing };
  const oauthHours = Number(inputs.oauthHours.value);
  if (!Array.isArray(oauthHourOptions) || !oauthHourOptions.some(opt => opt.hours === oauthHours)) {
    return { error: '请选择有效的个人 OAuth 授权有效期。', field: 'oauthHours' };
  }
  const headersRes = headersEditor.read();
  if (headersRes.error) return headersRes;
  const paramsRes = paramsEditor.read();
  if (paramsRes.error) return paramsRes;

  const mode = inputs.authMode.value;
  const authName = inputs.authName.value.trim();
  const secret = inputs.authSecret.value;
  if ((mode === 'header' || mode === 'query') && !authName) {
    return { error: mode === 'header' ? '请填写认证请求头名称。' : '请填写认证查询参数名称。', field: 'auth' };
  }
  const auth = {
    mode,
    ...((mode === 'header' || mode === 'query') ? { name: authName } : {}),
    ...(mode !== 'none' && secret ? { secret } : {}),
  };
  const limitsRes = readLimitsPayload({ inputs, limitInputs, overrideControls, limitBounds });
  if (limitsRes.error) return limitsRes;

  return {
    payload: {
      ...(server ? { id: server.id, revision: server.revision } : {}),
      name,
      ...(omitEditorial ? {} : { responsibility, notes: inputs.notes.value }),
      endpoint,
      auth,
      oauth,
      oauthHours,
      queryParams: paramsRes.value,
      extraHeaders: headersRes.value,
      limits: limitsRes.limits,
    },
  };
}
