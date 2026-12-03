export const answerLimit = 1500;
export const safetyNotice = '此回答因安全限制已撤回。';

const thinkBlock = /<think\b[^>]*>[\s\S]*?<\/think>/giu;
const openThink = /<think\b[^>]*>[\s\S]*$/iu;
const closeThink = /<\/think>/giu;
const reasoningTypes = new Set(['reasoning', 'thinking', 'thought']);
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

export function stripThinking(value) {
  if (typeof value !== 'string') return '';
  let text = value.replace(thinkBlock, '');
  const closing = [...text.matchAll(closeThink)];
  if (closing.length) {
    const last = closing.at(-1);
    text = text.slice(last.index + last[0].length);
  }
  text = text.replace(openThink, '');
  return text.trim();
}

export function extractContentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const part of content) {
    if (typeof part === 'string') {
      parts.push(part);
      continue;
    }
    if (!part || typeof part !== 'object' || reasoningTypes.has(part.type)) continue;
    if (typeof part.text === 'string') parts.push(part.text);
    else if (typeof part.content === 'string' && part.type === 'text') parts.push(part.content);
  }
  return parts.join('');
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

function normalizeChatToolCalls(message) {
  if (Array.isArray(message?.tool_calls) && message.tool_calls.length) {
    return message.tool_calls.filter(call => call && typeof call === 'object').map((call, index) => ({
      call_id: call.id || `call_${index}`,
      name: call.function?.name ?? call.name ?? '',
      arguments: typeof call.function?.arguments === 'string'
        ? call.function.arguments
        : JSON.stringify(call.function?.arguments ?? {}),
      raw: call,
    }));
  }
  if (message?.function_call?.name) {
    return [{
      call_id: 'call_0',
      name: message.function_call.name,
      arguments: typeof message.function_call.arguments === 'string'
        ? message.function_call.arguments
        : JSON.stringify(message.function_call.arguments ?? {}),
      raw: { id: 'call_0', type: 'function', function: message.function_call },
    }];
  }
  return [];
}

export function parseChatResponse(data) {
  const upstreamError = upstreamErrorPayload(data);
  if (upstreamError) throw new UpstreamFailoverError(upstreamError, { code: 'upstream_error_payload' });
  if (!data || typeof data !== 'object' || !Array.isArray(data.choices) || !data.choices.length) {
    throw new UpstreamFailoverError('上游响应格式异常', { code: 'malformed_envelope' });
  }
  const choice = data.choices.find(item => (item?.index ?? 0) === 0) ?? data.choices[0];
  const message = choice?.message ?? {};
  const refused = choice?.finish_reason === 'content_filter' || Boolean(message.refusal);
  const text = stripThinking(extractContentText(message.content));
  const toolCalls = normalizeChatToolCalls(message);
  return {
    protocol: 'chat',
    text,
    toolCalls,
    finishReason: choice?.finish_reason ?? (toolCalls.length ? 'tool_calls' : 'stop'),
    refused,
    rawMessage: message,
    raw: data,
  };
}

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
  const hasRefusal = data.incomplete_details?.reason === 'content_filter' ||
    output.some(item => item?.type === 'message' && Array.isArray(item.content) &&
      item.content.some(part => part?.type === 'refusal'));
  const toolCalls = output.filter(item => item?.type === 'function_call').map(call => ({
    call_id: call.call_id,
    name: call.name,
    arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {}),
    raw: call,
  }));
  return {
    protocol: 'responses',
    text: stripThinking(texts.join('\n')),
    toolCalls,
    finishReason: data.status,
    refused: hasRefusal,
    output,
    raw: { ...data, output },
  };
}

function partialTagTail(buffer, tag) {
  const lower = buffer.toLowerCase();
  const max = Math.min(buffer.length, tag.length - 1);
  for (let len = max; len >= 1; len--) {
    if (tag.startsWith(lower.slice(-len))) return len;
  }
  return 0;
}

export function createThinkFilter(onText) {
  let inThink = false;
  let pending = '';

  function drain(final = false) {
    while (pending) {
      if (inThink) {
        const match = /<\/think>/iu.exec(pending);
        if (match) {
          pending = pending.slice(match.index + match[0].length);
          inThink = false;
          continue;
        }
        if (final) { pending = ''; return; }
        const keep = partialTagTail(pending, '</think>');
        pending = keep ? pending.slice(-keep) : '';
        return;
      }
      const open = /<think\b[^>]*>/iu.exec(pending);
      const strayClose = /<\/think>/iu.exec(pending);
      if (strayClose && (!open || strayClose.index < open.index)) {
        pending = pending.slice(strayClose.index + strayClose[0].length);
        continue;
      }
      if (open) {
        if (open.index > 0) onText(pending.slice(0, open.index));
        pending = pending.slice(open.index + open[0].length);
        inThink = true;
        continue;
      }
      if (final) {
        onText(pending);
        pending = '';
        return;
      }
      const keep = Math.max(partialTagTail(pending, '<think>'), partialTagTail(pending, '</think>'));
      const openPrefix = /<think\b[^>]*$/iu.exec(pending);
      const hold = openPrefix ? Math.max(keep, pending.length - openPrefix.index) : keep;
      const emitLen = pending.length - hold;
      if (emitLen > 0) {
        onText(pending.slice(0, emitLen));
        pending = pending.slice(emitLen);
      }
      return;
    }
  }

  return {
    push(chunk) {
      if (typeof chunk !== 'string' || !chunk) return;
      pending += chunk;
      drain(false);
    },
    flush() { drain(true); },
  };
}

function mergeStreamToolCalls(map, deltas) {
  if (!Array.isArray(deltas)) return;
  for (const item of deltas) {
    if (!item || typeof item !== 'object') continue;
    let index;
    if (Number.isInteger(item.index)) {
      index = item.index;
    } else if (item.id) {
      const existing = [...map.entries()].find(([, entry]) => entry.id === item.id);
      index = existing ? existing[0] : map.size;
    } else {
      index = map.size ? Math.max(...map.keys()) : 0;
    }
    const entry = map.get(index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } };
    if (item.id) entry.id = item.id;
    if (item.type) entry.type = item.type;
    if (item.function?.name) entry.function.name += item.function.name;
    if (typeof item.function?.arguments === 'string') entry.function.arguments += item.function.arguments;
    map.set(index, entry);
  }
}

function finalizeChatStream(text, toolMap, finishReason, refused) {
  const toolCalls = [...toolMap.entries()].sort((a, b) => a[0] - b[0]).map(([, call], idx) => ({
    id: call.id || `call_${idx}`,
    type: call.type || 'function',
    function: { name: call.function.name, arguments: call.function.arguments || '{}' },
  }));
  const message = {
    role: 'assistant',
    content: text,
    ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
    ...(refused ? { refusal: 'content_filter' } : {}),
  };
  return {
    choices: [{
      index: 0,
      finish_reason: finishReason || (toolCalls.length ? 'tool_calls' : 'stop'),
      message,
    }],
  };
}

function handleResponsesEvent(item, state, emitDelta, turn, markConnected) {
  const err = upstreamErrorPayload(item);
  if (err) {
    throw new UpstreamFailoverError(err, { code: 'upstream_error_payload', hasOutput: state.connected });
  }
  if (item.type === 'response.refusal.delta' || item.response?.incomplete_details?.reason === 'content_filter') {
    markConnected();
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
  if (item.type === 'response.output_item.added') {
    if (item.item?.type === 'message' && item.item.phase !== 'commentary') {
      state.messages.add(item.output_index);
    } else if (item.item?.type === 'function_call') {
      markConnected();
    }
  }
  if (item.type === 'response.function_call_arguments.delta') markConnected();
  if (item.type === 'response.output_text.delta' && state.messages.has(item.output_index)) {
    emitDelta(item.delta);
  }
  if (item.type === 'response.completed') {
    markConnected();
    const output = (item.response?.output ?? []).filter(part => part?.phase !== 'commentary');
    return { ...item.response, output };
  }
  return null;
}

function handleChatEvent(item, state, emitDelta, turn, markConnected) {
  const err = upstreamErrorPayload(item);
  if (err) {
    throw new UpstreamFailoverError(err, { code: 'upstream_error_payload', hasOutput: state.connected });
  }
  const choice = item.choices?.find(value => (value?.index ?? 0) === 0);
  if (!choice) return;
  if (choice.finish_reason === 'content_filter' || choice.delta?.refusal) {
    markConnected();
    state.refused = true;
    turn?.block?.();
  }
  const content = extractContentText(choice.delta?.content);
  if (content) emitDelta(content);
  if (Array.isArray(choice.delta?.tool_calls) && choice.delta.tool_calls.length) {
    markConnected();
    mergeStreamToolCalls(state.toolMap, choice.delta.tool_calls);
  }
  if (choice.finish_reason) {
    markConnected();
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
    if (path === '/chat/completions' && (state.finishReason || state.text || state.toolMap.size)) {
      return finalizeChatStream(state.text, state.toolMap, state.finishReason, state.refused);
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
  if (path === '/responses') {
    const completed = handleResponsesEvent(item, state, chunk => thinkFilter.push(chunk), turn, markConnected);
    if (completed) { thinkFilter.flush(); return completed; }
    return null;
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
    refused: false, messages: new Set(), toolMap: new Map(),
  };
  const markConnected = () => {
    if (state.connected) return;
    state.connected = true;
    options.onConnected?.();
  };
  const emitVisible = value => {
    if (typeof value !== 'string' || !value) return;
    const part = value.slice(0, answerLimit - state.text.length);
    if (!part) return;
    state.text += part;
    markConnected();
    if (!turn?.preparing) {
      state.hasOutput = true;
      turn?.delta?.(part);
    }
  };
  const thinkFilter = createThinkFilter(emitVisible);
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
        return finalizeChatStream(state.text, state.toolMap, state.finishReason, state.refused);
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
