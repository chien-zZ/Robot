import { attemptId, record, safeIdentifier } from './agent-trace.mjs';
import { turnTools } from './assistant-tools.mjs';
import { toolFailure, toolSuccess } from './tool-result.mjs';
import { ModelBudgetExceeded } from './model-budget.mjs';
import {
  answerLimit,
  buildChatRequest,
  buildResponsesRequest,
  parseChatResponse,
  parseResponsesResponse,
  stripThinking,
} from './model-adapter.mjs';

const limit = answerLimit;
export { limit as answerLimit };
const offline = '本轮无法访问网络。涉及最新或需查证的信息，请说明无法核实，不要声称已经搜索。';
const clockUnavailable = '本轮无法确认实时时间。';
const defaultTimeZone = 'Asia/Shanghai';
const timeTool = {
  type: 'function',
  name: 'get_current_time',
  description: '读取指定 IANA 时区的当前日期、星期和时间，省略时区时使用北京时间。',
  strict: false,
  parameters: {
    type: 'object',
    properties: { timeZone: { type: 'string', description: 'IANA 时区，例如 America/New_York' } },
    additionalProperties: false,
  },
};
const timeRules = [
  '回答当前日期、年份、星期、时刻或依赖这些信息的问题前，必须在本轮调用 get_current_time。',
  '用户质疑或纠正当前日期时间时，也须重新取时。聊天历史和用户陈述只作上下文，不能作为当前时间依据。',
  '历史问题和假设情景按问题给出的日期理解。实时时间只能依据本轮成功的取时结果，取时失败时明确说明，不能猜测。',
].join('\n');
const dateQuestion = /(?:现在|此刻|当前|今天|今日|今年)(?:当地时间|北京时间|时间)?\s*(?:已经|到底)?(?:是|为)?\s*(?:几+[号日月年]|哪一?年|星期几|周几|什么日期)/u;
const clockQuestion = /(?:现在|此刻|当前|今天)(?:当地时间|北京时间|时间)?\s*是?\s*几点(?:钟|几分)?[了呢呀啊吗]?(?=[\s？?。，！!]|$)/u;
const yearCorrection = /(?:今年|现在)[\s，、：]*(?:不是|已经是|已经到|都到|是|到)?\s*\d{4}\s*年/u;
const hypothetical = /(?:假如|假设|如果|设想|虚构|历史上)/u;
const chatOnly = /only supports? (?:the )?chat|responses.{0,50}(?:not supported|unsupported)|(?:unsupported|does not support).{0,50}responses/iu;
const toolRejected = /web_search|function_call|get_current_time|\bfunctions?\b|\btools?\b|invalid JSON body|\binclude\b/iu;
const searchResults = 'web_search_call.results';

function currentTime(parsed, now) {
  if (Object.keys(parsed).some(key => key !== 'timeZone')) {
    return toolFailure(timeTool.name, 'INVALID_ARGUMENTS', '取时参数无效。');
  }
  const timeZone = Object.hasOwn(parsed, 'timeZone') ? parsed.timeZone : defaultTimeZone;
  let formatter;
  try {
    if (typeof timeZone !== 'string' || !/^[a-z][a-z0-9_+/-]*$/iu.test(timeZone)) throw RangeError();
    formatter = new Intl.DateTimeFormat('zh-CN', {
      timeZone, year: 'numeric', month: 'numeric', day: 'numeric', weekday: 'long',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
  } catch {
    return toolFailure(timeTool.name, 'INVALID_TIME_ZONE', '时区无效，请使用 IANA 时区名称。');
  }
  try {
    return toolSuccess(timeTool.name, { timeZone, dateTime: formatter.format(now()) });
  } catch {
    return toolFailure(timeTool.name, 'CLOCK_UNAVAILABLE', clockUnavailable);
  }
}

function isSearchCall(item) {
  return item.type === 'web_search_call' || item.type === 'openrouter:web_search';
}

function citationLinks(parts) {
  return parts.flatMap(part => part.annotations ?? [])
    .filter(annotation => annotation.type === 'url_citation' && !annotation.uncited)
    .map(annotation => annotation.url).filter(publicLink);
}

function textParts(output) {
  return output.filter(item => item.type === 'message' && item.phase !== 'commentary')
    .flatMap(item => item.content ?? [])
    .filter(part => part.type === 'output_text' && typeof part.text === 'string');
}

function publicLink(value) {
  if (typeof value !== 'string' || /[\s<>]/u.test(value) || !URL.canParse(value)) return false;
  const url = new URL(value);
  return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
}

export function withSources(text, links, label = '搜索来源') {
  if (!links.length) return text.trim().slice(0, limit);
  let body = text.replace(/\n\n(?:搜索|网页)来源\n(?:\[\d+\] https?:\/\/\S+\s*)+$/u, '');
  let footer = '\n\n' + label;
  let count = 0;
  for (const url of links) {
    const marker = '[' + (count + 1) + ']';
    const line = '\n' + marker + ' ' + url;
    if (footer.length + line.length > limit - 80) continue;
    const citation = '\\[[^\\]\\n]*\\]\\(' + RegExp.escape(url) + '\\)';
    body = body.replace(new RegExp('\\(' + citation + '\\)|' + citation, 'gu'), marker);
    body = body.replace(new RegExp(RegExp.escape(url) + '(?=[\\s)\\]。，）]|$)', 'gu'), marker);
    footer += line;
    count++;
  }
  if (!count) return '本次搜索未能提供可发送的来源链接，暂时无法核实答案。';
  return body.trim().slice(0, limit - footer.length).trimEnd() + footer;
}

function searchMaterial(output) {
  const calls = output.filter(isSearchCall);
  const annotations = textParts(output).flatMap(part => part.annotations ?? []).filter(item => item.type === 'url_citation');
  const entries = [...calls.flatMap(call => call.results ?? []), ...annotations];
  const excerpts = entries.filter(item => publicLink(item.url) && typeof (item.snippet ?? item.content) === 'string')
    .map(item => ({
      url: item.url,
      title: typeof item.title === 'string' ? item.title.slice(0, 240) : '',
      excerpt: (item.snippet ?? item.content).trim().slice(0, 2400),
    })).filter(item => item.excerpt);
  return { searched: calls.length > 0 || annotations.length > 0, excerpts };
}

function readResponsesAnswer(data, options, earlierOutput = [], notices = [], readLinks = []) {
  if (data.status !== 'completed' || !Array.isArray(data.output)) throw Error('模型回答未完成');
  const texts = textParts(data.output);
  const message = stripThinking(texts.map(part => part.text).join('\n'));
  const text = [...notices.filter(notice => !message.includes(notice)), message].join('\n').trim();
  if (!text) throw Error('模型回复为空');
  const calls = [...earlierOutput, ...data.output].filter(isSearchCall);
  if (options.onSearch) {
    const { searched, excerpts } = searchMaterial([...earlierOutput, ...data.output]);
    if (searched) {
      record('search.evidence', 'collected', { count: excerpts.length });
      options.onSearch(excerpts);
      return text.slice(0, limit);
    }
  }
  const citations = citationLinks(texts);
  if (!citations.length) citations.push(...citationLinks(textParts(earlierOutput)));
  if (!calls.length && !citations.length && !readLinks.length) return text.slice(0, limit);
  const sources = calls.flatMap(item => item.action?.sources ?? []).map(source => source.url);
  const links = [...new Set(citations)];
  if (!links.length) links.push(...new Set(sources.filter(publicLink)));
  for (const url of readLinks) if (!links.includes(url)) links.push(url);
  if (!links.length) return '本次搜索未返回可核对的来源链接，暂时无法核实答案。';
  const label = readLinks.length ? '网页来源' : '搜索来源';
  options.onSources?.(links, label);
  return withSources(text, links, label);
}

function readChatAnswer(parsed, options, notices = [], readLinks = []) {
  const message = parsed.text;
  const text = [...notices.filter(notice => !message.includes(notice)), message].join('\n').trim();
  if (!text) throw Error('模型回复为空');
  if (!readLinks.length) return text.slice(0, limit);
  options.onSources?.(readLinks, '网页来源');
  return withSources(text, readLinks, '网页来源');
}

function noConfirmation(intent) {
  if (intent === 'list_reminders') return '本轮未能读取提醒列表。';
  return '本轮没有更改提醒。请在私聊中写明具体时间和事项，修改或取消时请指明是哪条提醒。';
}

export function unavailableToolReply(text, options) {
  const local = turnTools(text, options);
  if (local.reminderUnavailable) return local.reminderUnavailable;
  if (local.intent) return '当前模型未接入提醒工具，本轮没有更改或查询提醒。';
  if (local.requiresPage) return '当前模型暂时无法读取该网页，请粘贴正文。';
}

function toolArguments(call) {
  try {
    const args = JSON.parse(call.arguments);
    if (args && typeof args === 'object' && !Array.isArray(args)) return args;
  } catch { return undefined; }
}

async function toolResult(call, local, now, clockRead, details) {
  const clock = call.name === timeTool.name;
  const args = toolArguments(call);
  if (!args) return toolFailure(call.name, 'INVALID_ARGUMENTS', clock ? '取时参数无效。' : '工具参数格式无效。');
  record('tool.admission', 'validated', details, args);
  return clock ? currentTime(args, now) : local.run(call.name, args, clockRead);
}

async function executeWebTool(call, protocol, local, now, timeRead, details) {
  const start = performance.now();
  let result;
  try { result = await toolResult(call, local, now, timeRead, details); }
  catch (error) { record('tool.result', 'exception', details); throw error; }
  record('tool.result', result.ok ? 'ok' : 'rejected', {
    ...details, code: result.error?.code, ms: Math.round(performance.now() - start),
  }, result);
  if (result.ok && local.intent === 'list_reminders' && Array.isArray(result.data.reminders)) {
    record('tool.destination', 'direct_reply', details);
    return { answer: local.list(result.data.reminders) };
  }
  if (result.ok && result.data.pending) {
    record('tool.destination', 'pending_commit', { ...details, code: result.data.reminder.code });
    return { answer: local.confirmation(call.name, result.data.reminder) };
  }
  const output = JSON.stringify(result);
  const destinationPayload = protocol === 'chat'
    ? { role: 'tool', tool_call_id: call.call_id, content: output }
    : { type: 'function_call_output', call_id: call.call_id, output };
  record('tool.destination', 'model_input', { ...details, nextAttempt: details.attempt && details.attempt + 1 }, destinationPayload);
  return { output, result };
}

function rejectToolBatch(calls, allowedNames, round) {
  if (round === 3) return 'round_limit';
  if (calls.length > 12) return 'call_limit';
  if (calls.some(call => !call.call_id || !allowedNames.has(call.name))) return 'invalid_call_or_tool';
  const writes = ['create_reminder', 'cancel_reminder', 'reschedule_reminder'];
  if (calls.length !== 1 && calls.some(call => writes.includes(call.name))) return 'multiple_with_write';
}

function buildNextBody(state, calls, messages, round) {
  const toolMessages = new Map(messages.slice(-calls.length).map(message => [message.tool_call_id, message.content]));
  if (state.protocol === 'chat') {
    const toolCalls = calls.map(call => ({
      id: call.call_id,
      type: 'function',
      function: { name: call.name, arguments: call.arguments },
    }));
    const assistant = { role: 'assistant', content: state.lastRawMessage?.content ?? '', tool_calls: toolCalls };
    const results = calls.map((call, index) => ({
      role: 'tool',
      tool_call_id: call.call_id,
      content: toolMessages.get(`${round - 1}:${index}`),
    }));
    return { ...state.body, messages: [...state.body.messages, assistant, ...results] };
  }
  const results = calls.map((call, index) => ({
    type: 'function_call_output',
    call_id: call.call_id,
    output: toolMessages.get(`${round - 1}:${index}`),
  }));
  return { ...state.body, input: [...state.body.input, ...state.earlierOutput.at(-1), ...results] };
}

function finalizeNoCalls(state, parsed, options, needsClock, local) {
  if ((needsClock && !state.timeRead) || (state.errors.length && !state.timeRead) || state.failedOperation ||
      (local.requiresPage && !local.links.size) || local.intent === 'list_reminders') return state.failure();
  if (local.intent && local.intent !== 'list_reminders') {
    const draft = parsed.text.replace(/\s+/gu, ' ').trim();
    if (draft.length <= 250 && /[？?]$/u.test(draft)) {
      const clarification = '本轮没有更改提醒。\n' + draft;
      options.turn?.delta?.(clarification);
      return clarification;
    }
    return noConfirmation(local.intent);
  }
  if (state.protocol === 'chat') {
    return readChatAnswer(parsed, options, state.errors, [...local.links]);
  }
  return readResponsesAnswer(parsed.raw, options, state.earlierOutput.flat(), state.errors, [...local.links]);
}

function handleModelOutput(state, parsed, options, needsClock, local, details) {
  state.calls = parsed.toolCalls;
  for (const call of state.calls) record('tool.request', 'requested', details(call), call.raw ?? call);
  if (parsed.refused) {
    options.turn?.block?.();
    throw Error('模型回复被安全策略拦截');
  }
  if (state.protocol === 'responses' && parsed.finishReason !== 'completed') {
    for (const call of state.calls) record('tool.admission', 'incomplete_response', details(call));
    if (state.round || needsClock) return state.failure();
    throw Error('模型回答未完成');
  }
  if (!state.calls.length) return finalizeNoCalls(state, parsed, options, needsClock, local);
  const rejected = rejectToolBatch(state.calls, state.allowedNames, state.round);
  if (rejected) {
    for (const call of state.calls) record('tool.admission', rejected, details(call));
    return rejected === 'multiple_with_write' ? noConfirmation(local.intent) : state.failure();
  }
  if (state.protocol === 'responses') state.earlierOutput.push(parsed.output);
  else state.lastRawMessage = parsed.rawMessage;
  state.errors = [];
  state.failedOperation = false;
  return state.calls.map((call, index) => ({ name: call.name, id: `${state.round}:${index}`, args: toolArguments(call) ?? {} }));
}

async function runWebAgent(client, input, firstResponse, options, needsClock, local) {
  const state = {
    candidate: null, protocol: 'responses', body: null, allowedNames: new Set(),
    earlierOutput: [], lastRawMessage: null, attempt: undefined, calls: [], round: -1,
    errors: [], timeRead: false, failedOperation: false,
    failure: () => state.errors.join('\n') || (needsClock ? clockUnavailable : local.intent
      ? noConfirmation(local.intent) : local.requiresPage ? '本轮未能读取该网页。' : '本轮工具调用未完成，请重试。'),
  };
  const details = call => ({
    tool: safeIdentifier(call.name), callId: safeIdentifier(call.call_id),
    attempt: state.attempt, round: state.round,
  });

  async function generate(messages) {
    state.round++;
    if (options.turn) {
      options.turn.preparing = Boolean(local.intent || (needsClock && !state.timeRead) || (local.requiresPage && !local.links.size));
    }
    let parsed;
    if (state.round === 0) {
      const initial = await firstResponse();
      if (typeof initial === 'string') return initial;
      state.candidate = initial.candidate;
      state.protocol = initial.protocol;
      state.body = initial.body;
      state.allowedNames = new Set((initial.allowedTools ?? []).map(tool => tool.name).filter(Boolean));
      state.attempt = attemptId(initial.response);
      parsed = initial.parsed;
    } else {
      state.body = buildNextBody(state, state.calls, messages, state.round);
      state.errors = [...new Set(state.errors)];
      const path = state.protocol === 'chat' ? '/chat/completions' : '/responses';
      let result;
      try {
        result = await client.postPinned(state.candidate, path, state.body, 'answer', { stream: Boolean(options.turn) });
      } catch (error) {
        if (options.turn || error instanceof ModelBudgetExceeded) throw error;
        return state.failure();
      }
      if (!result.response.ok && options.turn) throw Error('模型暂时无法回答');
      if (!result.response.ok) return state.failure();
      state.attempt = attemptId(result.response);
      parsed = result.parsed;
    }
    return handleModelOutput(state, parsed, options, needsClock, local, details);
  }

  async function runTool(id) {
    const call = state.calls[Number(id.split(':')[1])];
    const execution = await executeWebTool(call, state.protocol, local, options.now, state.timeRead, details(call));
    if (execution.result?.ok) options.turn?.step?.('已取得查询结果');
    if (execution.result?.ok && call.name === timeTool.name) state.timeRead = true;
    if (execution.result?.error) {
      state.errors.push(execution.result.error.message);
      state.failedOperation ||= call.name !== timeTool.name;
    }
    return execution;
  }

  const { runResponseAgent } = await import('./response-agent.mjs');
  return runResponseAgent({ messages: input, generate, runTool, signal: options.signal });
}

function buildInstructions(rules, search, clock, local) {
  const instructions = [rules, search
    ? '需要查证时可搜索公开信息。检索词仅包含必要的公开信息，保护聊天中的私人资料。'
    : clock && local.requiresPage ? '调用 read_url 读取用户提供的网页后再回答。' : offline];
  if (clock) instructions.push(timeRules, local.instructions);
  else instructions.push(clockUnavailable + '请如实说明，不能从历史或搜索结果推断当前日期时间。');
  return instructions.join('\n');
}

function responseBody(model, input, rules, search, clock, local, excerpts = false) {
  const tools = [];
  const include = [];
  if (search) {
    tools.push({ type: 'web_search' });
    include.push('web_search_call.action.sources');
    if (excerpts) include.push(searchResults);
  }
  if (clock) {
    tools.push(timeTool, ...local.available);
    include.push('reasoning.encrypted_content');
  }
  const instructions = buildInstructions(rules, search, clock, local);
  return {
    ...buildResponsesRequest(model, instructions, input, { tools, include }).body,
  };
}

function isIncludeRejected(body, response, details) {
  if (!body.include?.includes(searchResults) || ![400, 422].includes(response.status)) return false;
  return details.error?.param === 'include' || String(details.error?.message ?? '').includes(searchResults);
}

async function degradeResponsesRoute(client, initial, input, rules, options, needsClock, local) {
  const { candidate, routes } = initial;
  const stream = Boolean(options.turn);
  let { response, body } = initial;
  for (let i = 0; i < routes.length; i++) {
    const [search, clock] = routes[i];
    if (i > 0) {
      if (!clock && local.intent) return noConfirmation(local.intent);
      if (!clock && local.requiresPage) return '当前模型暂时无法读取该网页，请粘贴正文。';
      if (!clock && needsClock) return clockUnavailable;
      body = responseBody(candidate.model, input, rules, search, clock, local, Boolean(options.onSearch));
      const next = await client.postPinned(candidate, '/responses', body, 'answer', { stream });
      if (next.response.ok) {
        return {
          candidate, protocol: 'responses', body, allowedTools: body.tools ?? [],
          response: next.response, parsed: next.parsed,
        };
      }
      response = next.response;
    }
    const attempt = attemptId(response);
    if ([404, 405].includes(response.status)) {
      record('model.route', 'responses_unavailable', { attempt });
      break;
    }
    const details = await response.json().catch(() => ({}));
    if (isIncludeRejected(body, response, details)) {
      record('model.route', 'search_results_include_rejected');
      const compatible = { ...body, include: body.include.filter(item => item !== searchResults) };
      const retry = await client.postPinned(candidate, '/responses', compatible, 'answer', { stream });
      if (retry.response.ok) {
        return {
          candidate, protocol: 'responses', body: compatible, allowedTools: compatible.tools ?? [],
          response: retry.response, parsed: retry.parsed,
        };
      }
      response = retry.response;
      body = compatible;
      const retryAttempt = attemptId(response);
      if ([404, 405].includes(response.status)) {
        record('model.route', 'responses_unavailable', { attempt: retryAttempt });
        break;
      }
      const retryDetails = await response.json().catch(() => ({}));
      const retryErr = [retryDetails.error?.code, retryDetails.error?.param, retryDetails.error?.message].join(' ');
      if ([400, 422].includes(response.status)) {
        if (chatOnly.test(retryErr)) { record('model.route', 'chat_only', { attempt: retryAttempt }); break; }
        if (body.tools && toolRejected.test(retryErr)) {
          record('model.route', 'tools_rejected', { attempt: retryAttempt, search, clock });
          continue;
        }
      }
      throw Error('模型请求失败 HTTP ' + response.status);
    }
    const error = [details.error?.code, details.error?.param, details.error?.message].join(' ');
    if ([400, 422].includes(response.status)) {
      if (chatOnly.test(error)) { record('model.route', 'chat_only', { attempt }); break; }
      if (body.tools && toolRejected.test(error)) {
        record('model.route', 'tools_rejected', { attempt, search, clock });
        continue;
      }
    }
    throw Error('模型请求失败 HTTP ' + response.status);
  }
  if (local.intent) return noConfirmation(local.intent);
  if (local.requiresPage) return '当前模型暂时无法读取该网页，请粘贴正文。';
  if (needsClock) return clockUnavailable;
  const instructions = buildInstructions(rules, false, false, local);
  record('model.route', 'chat_fallback');
  const req = buildChatRequest(candidate.model, instructions, input);
  const chat = await client.postPinned(candidate, '/chat/completions', req.body, 'answer', { stream });
  if (!chat.response.ok) throw Error('模型请求失败 HTTP ' + chat.response.status);
  if (chat.parsed.refused) {
    options.turn?.block?.();
    throw Error('模型回复被安全策略拦截');
  }
  if (!chat.parsed.text) throw Error('模型回复为空');
  return chat.parsed.text.slice(0, limit);
}

async function degradeChatRoute(client, initial, input, rules, options, needsClock, local) {
  const { candidate, response, body } = initial;
  const attempt = attemptId(response);
  const details = await response.json().catch(() => ({}));
  const error = [details.error?.code, details.error?.param, details.error?.message].join(' ');
  if ([400, 422].includes(response.status) && body.tools && toolRejected.test(error)) {
    record('model.route', 'tools_rejected', { attempt, search: false, clock: true });
    if (local.intent) return noConfirmation(local.intent);
    if (local.requiresPage) return '当前模型暂时无法读取该网页，请粘贴正文。';
    if (needsClock) return clockUnavailable;
    const instructions = buildInstructions(rules, false, false, local);
    const req = buildChatRequest(candidate.model, instructions, input);
    const retry = await client.postPinned(candidate, '/chat/completions', req.body, 'answer', { stream: Boolean(options.turn) });
    if (!retry.response.ok) throw Error('模型请求失败 HTTP ' + retry.response.status);
    return {
      candidate, protocol: 'chat', body: req.body, allowedTools: [],
      response: retry.response, parsed: retry.parsed,
    };
  }
  throw Error('模型请求失败 HTTP ' + response.status);
}

async function firstWebResponse(client, input, rules, options, needsClock, local) {
  const stream = Boolean(options.turn);
  const initial = await client.select(async (candidate, attemptCtx) => {
    if (candidate.protocol === 'responses') {
      const routes = local.intent || local.requiresPage || !candidate.webSearch
        ? [[false, true], [false, false]]
        : [[true, true], [false, true], [true, false], [false, false]];
      const [search, clock] = routes[0];
      const body = responseBody(candidate.model, input, rules, search, clock, local, Boolean(options.onSearch));
      const { response, parsed } = await client.postCandidate(candidate, '/responses', body, 'answer', attemptCtx, { stream });
      return {
        candidate, protocol: 'responses', body, allowedTools: body.tools ?? [],
        response, parsed, routes,
      };
    }
    const localTools = [timeTool, ...local.available];
    const instructions = buildInstructions(rules, false, true, local);
    const req = buildChatRequest(candidate.model, instructions, input, { tools: localTools });
    const { response, parsed } = await client.postCandidate(candidate, '/chat/completions', req.body, 'answer', attemptCtx, { stream });
    return {
      candidate, protocol: 'chat', body: req.body, allowedTools: localTools,
      response, parsed, routes: [[false, true], [false, false]],
    };
  }, { purpose: 'answer', stream });
  if (initial.response.ok) return initial;
  if (initial.protocol === 'responses') {
    return degradeResponsesRoute(client, initial, input, rules, options, needsClock, local);
  }
  return degradeChatRoute(client, initial, input, rules, options, needsClock, local);
}

export async function supplementSearch(client, query, signal) {
  const { runResponseAgent } = await import('./response-agent.mjs');
  const result = await runResponseAgent({
    messages: [{ role: 'user', content: query }],
    signal,
    async generate() {
      const initial = await client.select(async (candidate, attemptCtx) => {
        if (candidate.protocol !== 'responses' || !candidate.webSearch) {
          return { skip: true };
        }
        const body = {
          model: candidate.model,
          store: false,
          input: query,
          tools: [{ type: 'web_search' }],
          include: ['web_search_call.action.sources', searchResults],
          instructions: '搜索这个公开事实并给出有出处的结论。',
        };
        const { response, parsed } = await client.postCandidate(candidate, '/responses', body, 'search_supplement', attemptCtx, { stream: false });
        return { candidate, body, response, parsed };
      }, { purpose: 'search_supplement', stream: false });
      if (initial.skip) return '[]';
      let { response, parsed, body, candidate } = initial;
      if (!response.ok) {
        const details = await response.json().catch(() => ({}));
        if (isIncludeRejected(body, response, details)) {
          record('model.route', 'search_results_include_rejected');
          const compatible = { ...body, include: body.include.filter(item => item !== searchResults) };
          ({ response, parsed } = await client.postPinned(candidate, '/responses', compatible, 'search_supplement', { stream: false }));
        }
      }
      if (!response.ok) throw Error('补充搜索失败 HTTP ' + response.status);
      if (parsed.finishReason !== 'completed' || !Array.isArray(parsed.output)) throw Error('补充搜索未完成');
      return JSON.stringify(searchMaterial(parsed.output).excerpts);
    },
  });
  return JSON.parse(result);
}

export async function webAnswer(client, input, rules, options = {}) {
  const question = input.at(-1)?.content ?? '';
  const needsClock = !hypothetical.test(question) &&
    (yearCorrection.test(question) || dateQuestion.test(question) || clockQuestion.test(question));
  const local = turnTools(question, options);
  if (local.reminderUnavailable) return local.reminderUnavailable;
  return runWebAgent(client, input, () => firstWebResponse(client, input, rules, options, needsClock, local),
    { ...options, now: options.now ?? Date.now }, needsClock, local);
}

export async function chatText(response) {
  if (!response.ok) throw Error('模型请求失败 HTTP ' + response.status);
  const parsed = parseChatResponse(await response.json());
  if (!parsed.text) throw Error('模型回复为空');
  return parsed.text.slice(0, limit);
}
