import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { canonical, hash } from './mcp-catalog.mjs';
import { hasToolEvidence, literalIn, toolEvidenceData, toolScalarIn, toolScalars } from './tool-result.mjs';
import { resultPathValue, validResultIndex, validResultKey } from './task-result-schema.mjs';
import { taskAttemptIdentity, taskResultContractVersion } from './web-task-receipts.mjs';
import { sourceInputIn } from './web-completion-scope.mjs';

const limit = 12;
const settledActions = new WeakSet();
const external = new WeakSet();
export const externalReceipt = row => external.has(row);
const prefix = '【任务交付】';
const plain = value => value != null && Object.getPrototypeOf(value) === Object.prototype;
const text = (value, size = 240) => typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= size;
const anchor = (goal, value) => text(value) && goal.includes(value);
const validPath = path => Array.isArray(path) && path.length <= 12 && path.every(part => validResultKey(part) || validResultIndex(part));
const json = input => {
  try { if (typeof input === 'string' && Buffer.byteLength(input) <= 16000) return JSON.parse(input); }
  catch { /* Invalid model output carries no proof. */ }
};

export const completionInventoryFields = [
  `清单为单行 JSON 数组，含 1 至 ${limit} 项。字符串内的换行须转义。每项必填 {"span":"原问题中该要求的连续原文","criterion":"可核对的验收条件","dependsOn":[],"tool":""}。`,
  'span 和 criterion 各为 1 至 240 字符，去除首尾空白。dependsOn 为数组，只填清单中前项的整数下标，从 0 开始。首项和无依赖项填 []，不用步骤 ID。',
  '正文成果无需工具时 tool 填空字符串。需要工具时填本轮提供的准确能力名，按需附以下字段，省略不适用的字段。',
  'inputs 是从原问题逐字摘录的字符串数组，只列工具参数必须保留的标识或值，不填计划中的绑定对象或转换后的值。',
  '验收需要具体结果字段时附 resultPath 数组，从实际数据根依次填字段名字符串或从 0 开始的整数下标。不要猜测字段或填写点分路径。',
].join('\n');

export const completionInventoryRule = '若用户要求实际交付多个独立或相互依赖的成果，先在回复首行写【任务交付】紧接交付清单。'
  + completionInventoryFields
  + '\n只在首次回复时提供清单。工具返回后只写面向用户的正文或继续调用工具，不要展示清单。单项普通问答、仅要求方案、生成或续办任务建议时省略这一行。';

export function parseInventory(goal, input, offers) {
  if (typeof input !== 'string' || Buffer.byteLength(input) > 8192) return;
  const items = json(input);
  if (!Array.isArray(items) || !items.length || items.length > limit) return;
  for (const [id, item] of items.entries()) {
    if (!plain(item) || Object.keys(item).some(key => !['span', 'criterion', 'dependsOn', 'tool', 'inputs', 'resultPath', 'step'].includes(key)) ||
        !anchor(goal, item.span) || !text(item.criterion) ||
        !Array.isArray(item.dependsOn) || !item.dependsOn.every(dep => Number.isInteger(dep) && dep >= 0 && dep < id) ||
        (item.resultPath !== undefined && !validPath(item.resultPath)) || (item.step !== undefined && !text(item.step, 32)) ||
        (item.inputs !== undefined && (!Array.isArray(item.inputs) || item.inputs.length > limit || !item.inputs.every(input => anchor(goal, input)))) ||
        (item.tool !== '' && !offers.has(item.tool))) return;
  }
  return items;
}

export function completionCapabilities(offers) {
  return [...offers.values()].map(offer => ({ ...offer.definition, effect: offer.effect, phase: offer.phase, resultSchema: offer.resultSchema }));
}

export function bindPlannedCompletion(steps, item) {
  const candidates = steps.filter(step => step.capability === item.tool && (!item.step || step.id === item.step) &&
    (step.goal === item.span || Object.values(step.arguments ?? {}).some(binding =>
      binding.source === 'user' && sourceInputIn(item.span, binding.ref) ||
      binding.source === 'literal' && [...toolScalars(binding.value)].some(value => sourceInputIn(item.span, value)))));
  return { ...item, step: candidates.length === 1 ? candidates[0].id : undefined };
}

export function graphCompletionInventory(goal, steps) {
  const positions = new Map(steps.map(step => [step.id, anchor(goal, step.goal) ? goal.indexOf(step.goal) : goal.length]));
  const pending = steps.toSorted((a, b) => positions.get(a.id) - positions.get(b.id));
  const visited = new Set();
  const anchored = [];
  while (pending.length) {
    const index = pending.findIndex(step => step.dependsOn.every(id => visited.has(id)));
    if (index === -1) return [];
    const [step] = pending.splice(index, 1);
    visited.add(step.id);
    if (positions.get(step.id) < goal.length) anchored.push(step);
  }
  const ids = new Map(anchored.map((step, index) => [step.id, index]));
  return anchored.map(step => ({ span: step.goal, tool: step.capability, criterion: step.criterion, step: step.id,
    dependsOn: step.dependsOn.filter(id => ids.has(id)).map(id => ids.get(id)) }));
}

export function plannedCompletionInventory(goal, steps, declared) {
  const graph = graphCompletionInventory(goal, steps);
  if (!declared) return graph;
  const prerequisites = new Set(steps.flatMap(step => step.dependsOn));
  const terminal = graph.filter(item => !prerequisites.has(item.step));
  const items = declared.map(item => {
    const bound = bindPlannedCompletion(steps, item);
    const proseOverRead = item.tool === '' && graph.some(({ span }) => span.includes(item.span) || item.span.includes(span));
    if (!bound.step && (item.step || proseOverRead || terminal.some(({ span }) => span === item.span))) {
      return { ...bound, conflicted: true };
    }
    return bound;
  });
  const indices = new Map(items.flatMap(({ step }, index) => step ? [[step, index]] : []));
  for (const item of terminal) if (!indices.has(item.step)) {
    items.push({ ...item, dependsOn: item.dependsOn.map(id => indices.get(graph[id].step)).filter(id => id !== undefined) });
  }
  return items;
}

// Later inventories are never a new scope, proof or instruction. Only review the visible body.
export function visibleCompletionText(input) {
  if (!input?.includes(prefix)) return input;
  const lines = input.split(/\r?\n/u);
  const body = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.includes(prefix)) {
      body.push(lines[i]);
      continue;
    }
    if (!line.startsWith(prefix)) return '';
    let payload = line.slice(prefix.length).replace(/^[：:]?\s*/u, '');
    while (!payload.trimEnd().endsWith(']') || !Array.isArray(json(payload))) {
      if (++i >= lines.length || payload.length > 8192) return '';
      payload += '\n' + lines[i];
    }
  }
  return body.join('\n').trim();
}

export function takeInventory(parsed, goal, offers) {
  if (!parsed.text.startsWith(prefix)) return;
  const [line, ...rest] = parsed.text.split('\n');
  parsed.text = parsed.toolCalls.length ? rest.join('\n').trim() : visibleCompletionText(parsed.text) || '本轮尚未取得答复。';
  return { items: parseInventory(goal, line.slice(prefix.length), offers) };
}

export function completionLedger(goal) {
  const scope = randomUUID();
  const rows = [];
  const seen = new Set();
  const unsafe = new Set();
  const key = (offer, args) => hash(canonical([offer.definition.name, offer.canonicalArguments?.(args) ?? args]));
  return {
    seen: (offer, args) => unsafe.has(offer.definition.name) || seen.has(key(offer, args)),
    attempt(offer, args) { if (plain(args) && offer.validate(args)) seen.add(key(offer, args)); },
    unsafe(offer) { unsafe.add(offer.definition.name); },
    uncertain: tool => unsafe.has(tool),
    add(offer, args, result, { step, identity, receipt, resultSchema, subjectArgs, effect = offer.effect, settledAction } = {}) {
      if (!plain(args) || !hasToolEvidence(result) || step && !identity) return;
      const tool = offer.definition.name;
      const current = taskAttemptIdentity({ capability: tool, dependsOn: [] }, offer, args, new Map());
      const binding = identity ?? current;
      const data = toolEvidenceData(result);
      if (result.tool !== tool || binding.capability !== tool || binding.input !== current.input || binding.revision !== current.revision ||
          (resultSchema && resultPathValue(data, [], resultSchema) === undefined)) return;
      const id = hash([scope, goal, taskResultContractVersion, step ?? null, binding, result, receipt ?? null]);
      if (rows.some(row => row.id === id)) return;
      const row = { id, tool, args, data, step, receipt, resultSchema, effect, subjectArgs, grounded: Boolean(receipt && offer.groundedReceipt) };
      if (settledAction && step && offer.resolveAction && offer.effect === 'staged_write') {
        settledActions.add(row);
        row.settledAction = true;
      }
      if (offer.external) external.add(row);
      rows.push(row);
    },
    rows,
  };
}

const unresolved = new Set(['missing', 'blocked', 'awaiting_input', 'awaiting_authorization', 'unknown']);

function matchingProof(item, row, goal, ledger, dependsOn, pairs, semantic) {
  const proof = ledger.find(({ id }) => id === row.proof);
  const settled = settledActions.has(proof) && row.step === proof.step && row.tool === proof.tool;
  if (!proof || item.tool !== proof.tool || proof.step !== item.step) return;
  // The private proof ID already binds the resolved arguments. Never accept conflicting or partial arguments.
  const status = settled && row.statusOnly === true && !item.resultPath && !row.resultPath;
  const opaque = externalReceipt(proof) && isDeepStrictEqual(row.args, { callId: proof.id });
  if (!opaque && (!status || row.args !== undefined) && (!plain(row.args) || !isDeepStrictEqual(proof.args, row.args))) return;
  if (status ? row.path !== undefined && (!validPath(row.path) || row.path.length) :
      !validPath(row.path) || (item.resultPath ? !isDeepStrictEqual(row.path, item.resultPath) :
        !settled && [...toolScalars(proof.data)].length !== 1)) return;
  const scalarOptions = { includeBooleanAndNull: Boolean(proof.step) };
  const args = [...toolScalars(proof.args, scalarOptions)];
  if (item.inputs?.some(input => !args.some(value => sourceInputIn(value, input))) ||
      pairs.some(pair => pair.span === item.span && pair.proof === proof.id)) return;
  if (args.length) {
    const scoped = [...toolScalars(proof.subjectArgs ?? proof.args, scalarOptions)];
    const mentioned = proof.step ? scoped : scoped.filter(value => literalIn(goal, value));
    if (mentioned.some(value => !sourceInputIn(item.span, value))) return;
    if (!proof.step && !mentioned.length && !(proof.grounded && dependsOn.some(dep => dep?.status === 'verified' && dep.proof))) return;
  }
  if (row.statusOnly !== undefined) return status ? proof : undefined;
  const value = resultPathValue(proof.data, row.path, proof.resultSchema);
  if (['number', 'string', 'boolean'].includes(typeof value) && toolScalarIn(row.quote, String(value))) return proof;
  // Only prose still subject to final semantic review may differ from the selected field.
  if (semantic && !settled && typeof value === 'string' && /\p{L}/u.test(value) &&
      !/[\p{N}_:/@]/u.test(value + row.quote) && !/^[A-Z-]+$/u.test(value)) return proof;
}

function discover(goal, row, rows, offers, bind) {
  const { span, criterion, tool, inputs, resultPath, step } = row;
  const deps = row.dependsOn ?? [];
  if (!Array.isArray(deps) || deps.some(index => !Number.isInteger(index) || index < 0 || index >= rows.indexOf(row))) return;
  const details = [{ span, criterion, tool, inputs, resultPath, step, dependsOn: [] }];
  if (!parseInventory(goal, JSON.stringify(details), offers)) return;
  const item = bind ? bind(details[0]) : details[0];
  const dependencyRefs = deps.map(index => {
    const { span, tool, step } = rows[index];
    return { span, tool, step };
  });
  return { ...item, step: item.step ?? step, dependencyRefs,
    ...((step && (!bind || !item.step) || bind && tool && !item.step) && { conflicted: true }) };
}

const agrees = (row, item) => (row.tool === undefined || row.tool === item.tool) && (!row.step || row.step === item.step);
const declaresResult = item => item && (item.resultPath !== undefined || item.path !== undefined || item.inputs?.length || item.step || item.proof);

function reviewedInventory(goal, inventory, rows, offers, bind) {
  const bySpan = Map.groupBy(inventory, item => item.span);
  const discovered = rows.flatMap(row => {
    const known = bySpan.get(row.span) ?? [];
    if (known.length && (!row.step || known.some(item => item.step === row.step))) return [];
    const item = discover(goal, row, rows, offers, bind) ?? { span: row.span, step: row.step, dependsOn: [] };
    return [known.length ? { ...item, conflicted: true } : item];
  });
  return [...inventory, ...discovered];
}

export function assessCompletion(goal, inventory, draft, ledger, content, uncertain = () => false,
  { offers = new Map(), bind, pairs = [], semantic = false } = {}) {
  const data = typeof content === 'string' ? json(content) : content;
  if (data?.policy === 'veto') return { veto: true };
  draft = visibleCompletionText(draft);
  if (ledger.some(proof => settledActions.has(proof) && draft.includes(proof.id))) return;
  if (data?.policy !== 'pass' || !Array.isArray(data.items) || !data.items.length || data.items.length > limit) return;
  const rows = [];
  for (const row of data.items) {
    if (!plain(row)) return;
    const scoped = inventory.some(item => item.span === goal && item.step && item.step === row.step && item.tool === row.tool);
    if (scoped && row.span === undefined && row.statusOnly === true && ledger.some(proof =>
      settledActions.has(proof) && proof.id === row.proof && proof.step === row.step && proof.tool === row.tool)) {
      rows.push({ ...row, span: goal });
    } else if (anchor(goal, row.span) || scoped && row.span === goal) rows.push(row);
    else return;
  }
  const bySpan = Map.groupBy(rows, row => row.span);
  const expected = reviewedInventory(goal, inventory, rows, offers, bind);
  const quotes = new Set(), proofs = new Set(), claims = [];
  const spans = expected.map(item => item.span);
  const assess = item => {
    const candidates = (bySpan.get(item.span) ?? []).filter(row => agrees(row, item) &&
      expected.filter(other => other.span === item.span && agrees(row, other)).length === 1);
    const [row] = candidates.length === 1 ? candidates : [];
    if (item.conflicted || item.tool === '' && (declaresResult(item) || declaresResult(row) ||
        pairs.some(pair => pair.span === item.span && expected.some(other => other.span === pair.basis && other.tool)))) {
      return { ...item, conflicted: true, status: 'unknown' };
    }
    const dependsOn = item.dependsOn.map(id => claims[id]);
    if (item.dependsOn.some(id => !claims[id])) return { ...item, status: 'unknown' };
    if (unresolved.has(row?.status)) {
      const change = row.status === 'blocked' && item.tool === '' && row.criterion === item.criterion &&
        dependsOn.every(dep => dep.status === 'verified') && text(row.changeRead, 64);
      return { ...item, status: row.status === 'missing' && uncertain(item.tool) ? 'unknown' : row.status, args: row.args,
        ...(change && { changeRead: row.changeRead }) };
    }
    if (row?.status !== 'verified' || !text(row.quote, 4000) || quotes.has(row.quote) || !draft.includes(row.quote)) {
      return { ...item, status: 'unknown' };
    }
    if (dependsOn.some(dep => dep.status !== 'verified')) return { ...item, status: 'blocked' };
    const proof = item.tool && matchingProof(item, row, goal, ledger, dependsOn, pairs, semantic);
    if (!item.criterion || row.criterion !== item.criterion ||
        (item.tool !== '' && (!proof || proofs.has(proof.id))) || (!proof && row.proof)) return { ...item, status: 'unknown' };
    quotes.add(row.quote);
    if (proof) proofs.add(proof.id);
    return { ...item, status: 'verified', quote: row.quote, proof: proof?.id };
  };
  for (const item of expected) {
    const dependsOn = item.dependencyRefs?.map(ref => {
      const matches = expected.filter(other => other.span === ref.span && agrees(ref, other));
      return matches.length === 1 ? expected.indexOf(matches[0]) : -1;
    }) ?? item.dependsOn;
    claims.push(assess({ ...item, dependsOn }));
  }
  const verified = new Set(claims.filter(item => item.status === 'verified').map(item => item.proof));
  for (const pair of pairs) if (!spans.includes(pair.span) && verified.has(pair.proof)) {
    claims.push({ span: pair.span, status: 'unknown', dependsOn: [], conflicted: true, scopeOnly: true });
    spans.push(pair.span);
  }
  return { claims, complete: claims.every(({ status }) => status === 'verified') };
}
