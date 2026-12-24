import { createThinkFilter, extractContentText, stripThinking } from './model-content.mjs';
import { hasTaskProposal, observedTaskProposal, taskContinuationName, taskPlanName } from './task-plan.mjs';

export { createThinkFilter, extractContentText, stripThinking } from './model-content.mjs';

export const answerLimit = 1500;
export const safetyNotice = '此回答因安全限制已撤回。';
export const isSearchCall = item => ['web_search_call', 'openrouter:web_search'].includes(item?.type);
export const completedSearchCall = item => isSearchCall(item) &&
  (item.status === 'completed' || (item.status === undefined && Boolean(item.action || item.results?.length)));

const malformedStreamTools = Symbol('malformedStreamTools');
const streamDecision = Symbol('streamDecision');
const maxObservedOtherTools = 128;
const fenceWrap = /^`{3}(?:[a-z0-9_-]+(?=\s*\r?\n))?\s*\r?\n?([\s\S]*?)\r?\n?`{3}$/iu;

export class UpstreamFailoverError extends Error {
  constructor(message, { code = 'upstream_error', status, retryAfter, hasOutput = false, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'UpstreamFailoverError';
    this.failoverEligible = !hasOutput;
    this.code = code;
    this.status = status;
    this.retryAfter = retryAfter;
    this.hasOutput = hasOutput;
  }
}

function unwrapFence(text) {
  const trimmed = text.trim();
  const direct = fenceWrap.exec(trimmed);
  if (direct) return direct[1].trim();
  const embedded = /`{3}(?:json)?\s*\r?\n([\s\S]*?)\r?\n`{3}/iu.exec(trimmed);
  return embedded ? embedded[1].trim() : trimmed;
}

function findJsonObject(text) {
  const start = text.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return text.slice(start, i + 1);
  }
  return null;
}

export function extractJson(raw) {
  const cleaned = unwrapFence(stripThinking(raw));
  try { return JSON.parse(cleaned); }
  catch {
    const candidate = findJsonObject(cleaned);
    if (!candidate) throw SyntaxError('无法提取 JSON 对象');
    return JSON.parse(candidate);
  }
}

export function extractVerdict(raw, allowed) {
  const cleaned = unwrapFence(stripThinking(raw))
    .replace(/^[\s"'`“”‘’]+|[\s"'`“”‘’。\.！!，,；;：:]+$/gu, '');
  return allowed.includes(cleaned) ? cleaned : null;
}

export function upstreamErrorPayload(data) {
  if (!data || typeof data !== 'object') return null;
  const hasNormal = (Array.isArray(data.choices) && data.choices.length > 0) ||
    (Array.isArray(data.output) && data.output.length > 0 && data.status !== 'failed');
  if (data.error && !hasNormal) {
    const detail = typeof data.error === 'string'
      ? data.error
      : data.error.message || data.error.code || data.error.type || '上游模型返回错误';
    return String(detail);
  }
  if (data.status === 'failed') {
    return String(data.error?.message || data.error?.code || '上游模型执行失败');
  }
  return null;
}

export function toChatTools(tools = []) {
  return tools.filter(tool => tool?.type === 'function' && tool.name).map(tool => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description ?? '',
      parameters: tool.parameters ?? { type: 'object', properties: {} },
    },
  }));
}

export function offeredFunctionNames(protocol, body) {
  return (body.tools ?? []).filter(tool => tool.type === 'function')
    .map(tool => protocol === 'chat' ? tool.function.name : tool.name);
}

export function buildChatRequest(model, instructions, messages, { tools = [], stream = false } = {}) {
  const fullMessages = instructions ? [{ role: 'system', content: instructions }, ...messages] : [...messages];
  const chatTools = toChatTools(tools);
  return {
    path: '/chat/completions',
    body: {
      model,
      messages: fullMessages,
      ...(chatTools.length ? { tools: chatTools } : {}),
      ...(stream ? { stream: true } : {}),
    },
  };
}

export function buildResponsesRequest(model, instructions, input, { tools = [], include = [], stream = false } = {}) {
  return {
    path: '/responses',
    body: {
      model,
      input,
      store: false,
      instructions,
      ...(tools.length ? { tools } : {}),
      ...(include.length ? { include } : {}),
      ...(stream ? { stream: true } : {}),
    },
  };
}

function encodeToolArguments(value) {
  return typeof value === 'string' ? value : JSON.stringify(value) ?? '';
}

function objectRecord(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function nonBlank(value) {
  return typeof value === 'string' && Boolean(value.trim());
}

function normalizeChatToolCalls(message) {
  const { tool_calls: modern, function_call: legacy } = message;
  let invalidToolCalls = Boolean(message[malformedStreamTools]);
  const toolCalls = [];
  if (modern != null && !Array.isArray(modern)) return { toolCalls, invalidToolCalls: true };
  if (modern?.length) {
    invalidToolCalls ||= legacy != null;
    for (const call of modern) {
      if (!objectRecord(call)) {
        invalidToolCalls = true;
        continue;
      }
      const { name, arguments: args } = call.function ?? {};
      invalidToolCalls ||= !nonBlank(call.id) || (call.type !== undefined && call.type !== 'function') ||
        !objectRecord(call.function) || !nonBlank(name) || args === undefined;
      toolCalls.push({ call_id: call.id, name, arguments: encodeToolArguments(args), raw: call });
    }
  } else if (legacy != null) {
    if (!objectRecord(legacy) || !nonBlank(legacy.name)) return { toolCalls, invalidToolCalls: true };
    toolCalls.push({
      call_id: 'call_0', name: legacy.name, arguments: encodeToolArguments(legacy.arguments),
      raw: { id: 'call_0', type: 'function', function: legacy }, legacy: true,
    });
  }
  return { toolCalls, invalidToolCalls };
}

export const primaryChatChoice = choices => choices.find(item => (item?.index ?? 0) === 0) ?? choices[0];
export const chatRefused = choice => choice?.finish_reason === 'content_filter' || Boolean(choice?.message?.refusal);

export function parseChatResponse(data) {
  const upstreamError = upstreamErrorPayload(data);
  if (upstreamError) throw new UpstreamFailoverError(upstreamError, { code: 'upstream_error_payload' });
  if (!data || typeof data !== 'object' || !Array.isArray(data.choices) || !data.choices.length) {
    throw new UpstreamFailoverError('上游响应格式异常', { code: 'malformed_envelope' });
  }
  const choice = primaryChatChoice(data.choices);
  const message = choice?.message ?? {};
  const refused = chatRefused(choice);
  const text = stripThinking(extractContentText(message.content));
  const { toolCalls, invalidToolCalls } = normalizeChatToolCalls(message);
  const multipleChoices = data.choices.length !== 1;
  const missingFinish = !choice?.finish_reason;
  return {
    protocol: 'chat',
    text,
    toolCalls,
    invalidToolCalls: invalidToolCalls || (multipleChoices && toolCalls.length > 0) ||
      (missingFinish && toolCalls.some(call => !call.legacy)),
    invalidDecision: Boolean(message[streamDecision] || multipleChoices || (toolCalls.length && missingFinish)),
    finishReason: choice?.finish_reason ?? (toolCalls.length ? 'tool_calls' : 'stop'),
    taskProposal: hasTaskProposal(data),
    refused,
    rawMessage: message,
    raw: data,
  };
}

function invalidDecisionOutput(output) {
  return output.some(item => !objectRecord(item) || !['message', 'reasoning', 'function_call', 'web_search_call',
    'openrouter:web_search'].includes(item.type) || (item.phase === 'commentary' && !['message', 'reasoning'].includes(item.type)));
}

function containsRefusal(output) {
  return output.some(item => item?.type === 'message' && Array.isArray(item.content) && item.content.some(part => part?.type === 'refusal'));
}

const commentaryFunction = item => item?.type === 'function_call' && item.phase === 'commentary';

export const responsesRefused = data =>
  Boolean(data[streamDecision]?.refused || data.incomplete_details?.reason === 'content_filter' || containsRefusal(data.output));

export function parseResponsesResponse(data) {
  const upstreamError = upstreamErrorPayload(data);
  if (upstreamError) throw new UpstreamFailoverError(upstreamError, { code: 'upstream_error_payload' });
  if (!data || typeof data !== 'object' || typeof data.status !== 'string' || !Array.isArray(data.output)) {
    throw new UpstreamFailoverError('上游响应格式异常', { code: 'malformed_envelope' });
  }
  const output = data.output.filter(part => part?.phase !== 'commentary');
  const texts = output.filter(item => item?.type === 'message')
    .flatMap(item => (Array.isArray(item.content) ? item.content : []))
    .filter(part => part?.type === 'output_text' && typeof part.text === 'string')
    .map(part => part.text);
  const hasRefusal = responsesRefused(data);
  const toolCalls = output.filter(item => item?.type === 'function_call').map(call => ({
    call_id: call.call_id,
    name: call.name,
    arguments: encodeToolArguments(call.arguments),
    raw: call,
  }));
  const invalidOutput = data[streamDecision]?.invalidOutput || invalidDecisionOutput(data.output);
  const incompleteCall = toolCalls.some(({ call_id, name, raw }) => !nonBlank(call_id) || !nonBlank(name) ||
    raw.arguments === undefined || (raw.status !== undefined && raw.status !== 'completed'));
  return {
    protocol: 'responses',
    text: stripThinking(texts.join('\n')),
    toolCalls,
    invalidToolCalls: Boolean(data[streamDecision]?.invalidToolCalls || incompleteCall || data.output.some(commentaryFunction) ||
      (toolCalls.length > 0 && invalidOutput)),
    invalidDecision: Boolean(data[streamDecision]?.invalidToolCalls || invalidOutput),
    finishReason: data.status,
    taskProposal: hasTaskProposal(data),
    refused: hasRefusal,
    output,
    raw: { ...data, output },
  };
}

function mergeStreamToolCalls(map, deltas) {
  if (!Array.isArray(deltas)) return false;
  const seen = new Set();
  for (const item of deltas) {
    if (!objectRecord(item) || (item.index !== undefined && (!Number.isSafeInteger(item.index) || item.index < 0)) ||
        (item.id !== undefined && !nonBlank(item.id)) || (item.type !== undefined && item.type !== 'function') ||
        (item.function !== undefined && !objectRecord(item.function)) || (!item.id && !item.function)) return false;
    const knownId = item.id && [...map].find(([, entry]) => entry.id === item.id);
    let index = item.index ?? knownId?.[0];
    if (index === undefined && item.id) index = Math.max(-1, ...map.keys()) + 1;
    if (index === undefined && map.size === 1) index = map.keys().next().value;
    if (index === undefined || seen.has(index) || (knownId && knownId[0] !== index)) return false;
    seen.add(index);
    const entry = map.get(index) ?? { id: '', type: 'function', function: { name: '' } };
    if (entry.id && item.id && entry.id !== item.id) return false;
    if (item.id) entry.id = item.id;
    if (item.function?.name !== undefined) {
      if (typeof item.function.name !== 'string') return false;
      entry.function.name += item.function.name;
    }
    if (item.function && Object.hasOwn(item.function, 'arguments')) {
      const part = item.function.arguments;
      if (part !== null && typeof part !== 'string') return false;
      const accumulated = entry.function.arguments;
      entry.function.arguments = typeof part === 'string' && accumulated !== null ? (accumulated ?? '') + part : null;
    }
    map.set(index, entry);
  }
  return true;
}

function finalizeChatStream({ text, toolMap, finishReason, refused, invalidToolCalls, invalidDecision, reasoning, taskProposal }) {
  const toolCalls = [...toolMap.entries()].sort((a, b) => a[0] - b[0]).map(([, call]) => call);
  const message = {
    role: 'assistant',
    content: text,
    [malformedStreamTools]: invalidToolCalls || (toolCalls.length > 0 && (invalidDecision || !finishReason)),
    [streamDecision]: invalidDecision || (toolCalls.length > 0 && !finishReason),
    ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
    ...(reasoning ? { reasoning_content: reasoning } : {}),
    ...(refused ? { refusal: 'content_filter' } : {}),
  };
  return {
    [observedTaskProposal]: taskProposal,
    choices: [{
      index: 0,
      finish_reason: finishReason || (toolCalls.length ? 'tool_calls' : 'stop'),
      message,
    }],
  };
}

const conflictingValue = (earlier, later) => earlier !== undefined && later !== undefined && earlier !== later;

function observeResponsesTool(item, state) {
  const index = item.output_index;
  const observed = state.toolMap.get(index) ?? { deltas: '' };
  const { call_id: callId, name, id, status } = item.item ?? {};
  state.invalidToolCalls ||= commentaryFunction(item.item) || conflictingValue(id, item.item_id) ||
    (item.type === 'response.output_item.done' && status !== undefined && status !== 'completed');
  for (const [key, value] of Object.entries({ callId, name, id: id ?? item.item_id })) {
    if (value === undefined) continue;
    state.invalidToolCalls ||= observed[key] !== undefined && observed[key] !== value;
    observed[key] ??= value;
  }
  if (item.type === 'response.function_call_arguments.delta') {
    if (typeof item.delta === 'string' && observed.completedArguments === undefined) observed.deltas += item.delta;
    else state.invalidToolCalls = true;
  } else {
    const args = item.item ? item.item.arguments : item.arguments;
    const field = item.type === 'response.output_item.added' ? 'initialArguments' : 'completedArguments';
    if (args !== undefined || !item.item) {
      state.invalidToolCalls ||= typeof args !== 'string' || (observed[field] !== undefined && observed[field] !== args);
      observed[field] ??= args;
    }
  }
  state.toolMap.set(index, observed);
}

function observeResponsesOtherTool(state, index, { type, id, status }) {
  if (state.invalidOtherTools) return;
  const observations = state.otherTools;
  const previousIndex = id === undefined ? undefined : [...observations]
    .find(([key, item]) => typeof key === 'number' && item.id === id)?.[0];
  const key = index ?? previousIndex ?? id ?? type;
  const terminal = ['completed', 'failed', 'incomplete'].includes(status) ? status : undefined;
  const prior = observations.get(key);
  const unindexed = typeof key === 'number' && id !== undefined ? observations.get(id) : undefined;
  const conflicts = earlier => earlier &&
    (earlier.type !== type || conflictingValue(earlier.id, id) || conflictingValue(earlier.terminal, terminal));
  if (conflictingValue(previousIndex, index) || conflicts(prior) || conflicts(unindexed) ||
      conflictingValue(prior?.terminal, unindexed?.terminal) || (!prior && !unindexed && observations.size >= maxObservedOtherTools)) {
    state.invalidOtherTools = true;
    return;
  }
  if (unindexed) observations.delete(id);
  observations.set(key, { type, id: prior?.id ?? unindexed?.id ?? id, terminal: prior?.terminal ?? unindexed?.terminal ?? terminal });
}

function missingResponsesTool(output, observedTools) {
  return [...observedTools].some(([index, observed]) => {
    const matches = item => item?.type === observed.type && !conflictingValue(observed.terminal, item.status);
    if (typeof index === 'number') {
      const item = output[index];
      return !matches(item) || conflictingValue(observed.id, item.id);
    }
    return !output.some(item => matches(item) && (observed.id === undefined || item.id === observed.id));
  });
}

function handleResponsesEvent(item, state, emitDelta, turn, markConnected) {
  const err = upstreamErrorPayload(item);
  if (err) {
    throw new UpstreamFailoverError(err, { code: 'upstream_error_payload', hasOutput: state.connected });
  }
  if (item.type === 'response.refusal.delta' || item.response?.incomplete_details?.reason === 'content_filter') {
    markConnected();
    state.refused = true;
    turn?.block?.();
  }
  if (item.type === 'error' || item.type === 'response.failed') {
    const message = item.response?.error?.message || item.error?.message || '模型回答未完成';
    throw new UpstreamFailoverError(message, {
      code: 'upstream_stream_error', hasOutput: state.connected,
    });
  }
  if (item.type === 'response.incomplete') {
    markConnected();
    throw Error('模型回答未完成');
  }
  const outputItem = ['response.output_item.added', 'response.output_item.done'].includes(item.type);
  const nativeSearchEvent = /^response\.web_search_call\.(?:in_progress|searching|completed)$/u.test(item.type);
  if (nativeSearchEvent || (outputItem && isSearchCall(item.item))) {
    state.firstOutput?.();
    markConnected();
    state.onSearch?.(item);
  }
  if (item.type === 'response.output_item.added' && item.item?.type === 'message' && item.item.phase !== 'commentary') {
    state.messages.add(item.output_index);
  }
  if (nativeSearchEvent) {
    observeResponsesOtherTool(state, item.output_index, { type: 'web_search_call', id: item.item_id,
      status: item.type.endsWith('.completed') ? 'completed' : undefined });
  } else if (outputItem && item.item?.type && !['message', 'reasoning', 'function_call'].includes(item.item.type)) {
    observeResponsesOtherTool(state, item.output_index, item.item);
  }
  if (['response.function_call_arguments.delta', 'response.function_call_arguments.done'].includes(item.type) ||
      (outputItem && item.item?.type === 'function_call')) {
    state.firstOutput?.();
    markConnected();
    observeResponsesTool(item, state);
  }
  if (item.type === 'response.output_text.delta' && state.messages.has(item.output_index)) {
    emitDelta(item.delta);
  }
  if (item.type === 'response.completed') {
    markConnected();
    const output = item.response?.output ?? [];
    const invalidOtherTools = state.invalidOtherTools || missingResponsesTool(output, state.otherTools);
    const invalidToolCalls = state.invalidToolCalls || output.some(commentaryFunction) ||
      (invalidOtherTools && output.some(part => part?.type === 'function_call')) || [...state.toolMap].some(([index, observed]) => {
      const call = output[index];
      const initial = observed.initialArguments ?? '';
      return call?.type !== 'function_call' || (observed.callId && observed.callId !== call.call_id) ||
        (observed.name && observed.name !== call.name) || conflictingValue(observed.id, call.id) ||
        (observed.deltas ? initial + observed.deltas !== call.arguments :
          initial && (typeof call.arguments !== 'string' || !call.arguments.startsWith(initial))) ||
        (observed.completedArguments !== undefined && observed.completedArguments !== call.arguments);
    });
    return { ...item.response, output: output.filter(part => part?.phase !== 'commentary'),
      [observedTaskProposal]: hasTaskProposal(item.response) || [...state.toolMap.values()].some(tool =>
        tool.name === taskPlanName || tool.name === taskContinuationName),
      [streamDecision]: { invalidToolCalls, invalidOutput: invalidOtherTools || invalidDecisionOutput(output),
        refused: state.refused || containsRefusal(output) } };
  }
  return null;
}

function handleChatEvent(item, state, emitDelta, turn, markConnected) {
  const err = upstreamErrorPayload(item);
  if (err) {
    throw new UpstreamFailoverError(err, { code: 'upstream_error_payload', hasOutput: state.connected });
  }
  const choice = item.choices?.find(value => (value?.index ?? 0) === 0);
  state.taskProposal ||= hasTaskProposal(item);
  state.invalidToolCalls ||= item.choices?.length > 1;
  state.invalidDecision ||= item.choices?.some(value => (value?.index ?? 0) !== 0);
  if (!choice) return;
  if (state.reasoning !== undefined && typeof choice.delta?.reasoning_content === 'string') {
    state.reasoning += choice.delta.reasoning_content;
  }
  if (choice.finish_reason === 'content_filter' || choice.delta?.refusal) {
    markConnected();
    state.refused = true;
    turn?.block?.();
  }
  const content = extractContentText(choice.delta?.content);
  if (content) emitDelta(content);
  state.invalidDecision ||= choice.delta?.function_call != null;
  const deltas = choice.delta?.tool_calls;
  if (deltas != null && (!Array.isArray(deltas) || deltas.length)) {
    state.firstOutput?.();
    markConnected();
    state.invalidToolCalls ||= Boolean(state.finishReason) || !mergeStreamToolCalls(state.toolMap, deltas);
  }
  if (choice.finish_reason) {
    markConnected();
    if (state.toolMap.size && state.finishReason && state.finishReason !== choice.finish_reason) state.invalidToolCalls = true;
    state.finishReason = choice.finish_reason;
  }
}

function readWithIdleTimeout(reader, idleMs) {
  if (!idleMs || idleMs <= 0) return reader.read();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const error = new DOMException('Stream timeout', 'TimeoutError');
      reader.cancel(error).catch(() => {});
      reject(error);
    }, idleMs);
    timer.unref?.();
    reader.read().then(
      result => { clearTimeout(timer); resolve(result); },
      error => { clearTimeout(timer); reject(error); },
    );
  });
}

function processSseFrame(frame, path, state, thinkFilter, turn, markConnected) {
  const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:'))
    .map(line => line.slice(5).trimStart()).join('\n');
  if (!data) return null;
  if (data === '[DONE]') {
    thinkFilter.flush();
    if (path === '/chat/completions' && (state.finishReason || state.text || state.toolMap.size || state.invalidToolCalls)) {
      return finalizeChatStream(state);
    }
    return null;
  }
  let item;
  try { item = JSON.parse(data); }
  catch (cause) {
    throw new UpstreamFailoverError('上游流式数据格式异常', {
      code: 'malformed_envelope', hasOutput: state.connected, cause,
    });
  }
  if (!item || typeof item !== 'object') {
    throw new UpstreamFailoverError('上游流式数据格式异常', {
      code: 'malformed_envelope', hasOutput: state.connected,
    });
  }
  const terminalUsage = item.type === 'response.completed' ||
    (path === '/chat/completions' && Array.isArray(item.choices) &&
      (!item.choices.length || item.choices.some(choice => choice?.finish_reason)));
  state.observe?.(item.response ?? item, terminalUsage);
  if (path === '/responses') {
    const completed = handleResponsesEvent(item, state, chunk => thinkFilter.push(chunk), turn, markConnected);
    if (completed) {
      thinkFilter.flush();
      if (completed[observedTaskProposal] && state.hasVisibleText) completed[streamDecision].invalidToolCalls = true;
    }
    return completed;
  }
  handleChatEvent(item, state, chunk => thinkFilter.push(chunk), turn, markConnected);
  return null;
}

export function attachUpstreamStream(response, path, turn, options = {}) {
  if (!response.ok) return response;
  const contentType = response.headers.get('content-type') || '';
  if (!contentType.includes('text/event-stream')) {
    response.body?.cancel?.().catch(() => {});
    throw new UpstreamFailoverError('模型未提供流式回答。', { code: 'non_sse', hasOutput: false });
  }
  if (!response.body) {
    throw new UpstreamFailoverError('上游流式连接提前结束', { code: 'malformed_envelope', hasOutput: false });
  }
  const ttftDeadline = options.ttftTimeoutMs > 0 ? Date.now() + options.ttftTimeoutMs : 0;
  const state = {
    connected: false, hasOutput: false, text: '', finishReason: null,
    refused: false, messages: new Set(), toolMap: new Map(), otherTools: new Map(), invalidToolCalls: false,
    firstOutput: options.firstOutput, observe: options.observe, onSearch: options.onSearch,
    reasoning: options.keepReasoning ? '' : undefined,
  };
  const markConnected = () => {
    if (state.connected) return;
    state.connected = true;
    options.onConnected?.();
  };
  const emitVisible = value => {
    if (typeof value !== 'string' || !value) return;
    state.hasVisibleText ||= /\S/u.test(value);
    const part = value.slice(0, answerLimit - state.text.length);
    if (!part) return;
    state.firstOutput?.();
    state.text += part;
    markConnected();
    if (!turn?.preparing) {
      state.hasOutput = true;
      turn?.delta?.(part);
    }
  };
  const thinkFilter = createThinkFilter(emitVisible, options.noteThought);
  response.json = async () => {
    let pending = '';
    let finished = false;
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    try {
      while (true) {
        let timeoutMs = options.idleTimeoutMs;
        if (!state.connected && ttftDeadline) {
          timeoutMs = ttftDeadline - Date.now();
          if (timeoutMs <= 0) throw new DOMException('TTFT timeout', 'TimeoutError');
        }
        const { done, value } = await readWithIdleTimeout(reader, timeoutMs);
        if (done) { finished = true; break; }
        pending += value;
        let boundary;
        while ((boundary = /\r?\n\r?\n/.exec(pending))) {
          const frame = pending.slice(0, boundary.index);
          pending = pending.slice(boundary.index + boundary[0].length);
          const donePayload = processSseFrame(frame, path, state, thinkFilter, turn, markConnected);
          if (donePayload) return donePayload;
        }
      }
      if (pending.trim()) {
        const tail = processSseFrame(pending, path, state, thinkFilter, turn, markConnected);
        if (tail) return tail;
      }
      thinkFilter.flush();
      if (path === '/chat/completions' && state.finishReason && state.finishReason !== 'content_filter') {
        return finalizeChatStream(state);
      }
      if (!state.connected) {
        throw new UpstreamFailoverError('上游流式连接提前结束', { code: 'malformed_envelope', hasOutput: false });
      }
      throw Error('模型回答未完成');
    } finally {
      if (!finished) reader.cancel().catch(() => {});
      try { reader.releaseLock(); } catch {}
    }
  };
  return response;
}
