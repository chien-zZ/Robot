import { attemptId, record, safeIdentifier } from './agent-trace.mjs';
import { turnTools } from './assistant-tools.mjs';
import { toolFailure, toolSuccess } from './tool-result.mjs';
import { ModelBudgetExceeded } from './model-budget.mjs';

const limit = 1500;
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
    .filter(annotation => annotation.type === 'url_citation' && !annotation.uncited).map(annotation => annotation.url).filter(publicLink);
}

function textParts(output) {
  return output.filter(item => item.type === 'message').flatMap(item => item.content ?? [])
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
    const label = '[' + (count + 1) + ']';
    const line = '\n' + label + ' ' + url;
    if (footer.length + line.length > limit - 80) continue;
    const citation = '\\[[^\\]\\n]*\\]\\(' + RegExp.escape(url) + '\\)';
    body = body.replace(new RegExp('\\(' + citation + '\\)|' + citation, 'gu'), label);
    body = body.replace(new RegExp(RegExp.escape(url) + '(?=[\\s)\\]。，）]|$)', 'gu'), label);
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
    .map(item => ({ url: item.url, title: typeof item.title === 'string' ? item.title.slice(0, 240) : '',
      excerpt: (item.snippet ?? item.content).trim().slice(0, 2400) })).filter(item => item.excerpt);
  return { searched: calls.length > 0 || annotations.length > 0, excerpts };
}

function readAnswer(data, options, earlierOutput = [], notices = [], readLinks = []) {
  if (data.status !== 'completed' || !Array.isArray(data.output)) throw Error('模型回答未完成');
  const texts = textParts(data.output);
  const message = texts.map(part => part.text).join('\n').trim();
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

async function executeWebTool(call, local, now, timeRead, details) {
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
  record('tool.destination', 'model_input', { ...details, nextAttempt: details.attempt && details.attempt + 1 }, {
    type: 'function_call_output', call_id: call.call_id, output,
  });
  return { output, result };
}

function rejectToolBatch(calls, tools, round) {
  if (round === 3) return 'round_limit';
  if (calls.length > 12) return 'call_limit';
  if (calls.some(call => !call.call_id || !tools?.some(tool => tool.name === call.name))) return 'invalid_call_or_tool';
  const writes = ['create_reminder', 'cancel_reminder', 'reschedule_reminder'];
  if (calls.length !== 1 && calls.some(call => writes.includes(call.name))) return 'multiple_with_write';
}

async function runWebAgent(post, input, firstResponse, options, needsClock, local) {
  const earlierOutput = [];
  let body;
  let attempt;
  let calls = [];
  let round = -1;
  let errors = [];
  let timeRead = false;
  let failedOperation = false;
  const failure = () => errors.join('\n') || (needsClock ? clockUnavailable : local.intent
    ? noConfirmation(local.intent) : local.requiresPage ? '本轮未能读取该网页。' : '本轮工具调用未完成，请重试。');
  const details = call => ({ tool: safeIdentifier(call.name), callId: safeIdentifier(call.call_id), attempt, round });

  async function generate(messages) {
    round++;
    if (options.turn) options.turn.preparing = Boolean(local.intent || (needsClock && !timeRead) || (local.requiresPage && !local.links.size));
    let response;
    if (round === 0) {
      const initial = await firstResponse();
      if (typeof initial === 'string') return initial;
      ({ response, body } = initial);
    } else {
      const toolMessages = new Map(messages.slice(-calls.length).map(message => [message.tool_call_id, message.content]));
      const results = calls.map((call, index) => ({
        type: 'function_call_output', call_id: call.call_id, output: toolMessages.get(`${round - 1}:${index}`),
      }));
      body = { ...body, input: [...body.input, ...earlierOutput.at(-1), ...results] };
      errors = [...new Set(errors)];
      try { response = await post('/responses', body); }
      catch (error) {
        if (options.turn || error instanceof ModelBudgetExceeded) throw error;
        return failure();
      }
    }
    if (!response.ok && options.turn) throw Error('模型暂时无法回答');
    if (!response.ok) return failure();
    const data = await response.json();
    attempt = attemptId(response);
    calls = Array.isArray(data?.output) ? data.output.filter(item => item?.type === 'function_call') : [];
    for (const call of calls) record('tool.request', 'requested', details(call), call);
    if (data?.status !== 'completed' || !Array.isArray(data.output)) {
      for (const call of calls) record('tool.admission', 'incomplete_response', details(call));
      if (round || needsClock) return failure();
      throw Error('模型回答未完成');
    }
    if (!calls.length) {
      if ((needsClock && !timeRead) || (errors.length && !timeRead) || failedOperation ||
          (local.requiresPage && !local.links.size) || local.intent === 'list_reminders') return failure();
      if (local.intent && local.intent !== 'list_reminders') {
        const draft = textParts(data.output).map(part => part.text).join(' ').trim();
        if (draft.length <= 250 && /[？?]$/u.test(draft)) {
          const clarification = '本轮没有更改提醒。\n' + draft;
          options.turn?.delta?.(clarification);
          return clarification;
        }
        return noConfirmation(local.intent);
      }
      return readAnswer(data, options, earlierOutput.flat(), errors, [...local.links]);
    }
    const rejected = rejectToolBatch(calls, body.tools, round);
    if (rejected) {
      for (const call of calls) record('tool.admission', rejected, details(call));
      return rejected === 'multiple_with_write' ? noConfirmation(local.intent) : failure();
    }
    earlierOutput.push(data.output);
    errors = [];
    failedOperation = false;
    return calls.map((call, index) => ({ name: call.name, id: `${round}:${index}`, args: toolArguments(call) ?? {} }));
  }

  async function runTool(id) {
    const call = calls[Number(id.split(':')[1])];
    const execution = await executeWebTool(call, local, options.now, timeRead, details(call));
    if (execution.result?.ok) options.turn?.step?.('已取得查询结果');
    if (execution.result?.ok && call.name === timeTool.name) timeRead = true;
    if (execution.result?.error) {
      errors.push(execution.result.error.message);
      failedOperation ||= call.name !== timeTool.name;
    }
    return execution;
  }

  const { runResponseAgent } = await import('./response-agent.mjs');
  return runResponseAgent({ messages: input, generate, runTool, signal: options.signal });
}

function responseBody(model, input, rules, search, clock, local, excerpts = false) {
  const instructions = [rules, search
    ? '需要查证时可搜索公开信息。检索词仅包含必要的公开信息，保护聊天中的私人资料。'
    : clock && local.requiresPage ? '调用 read_url 读取用户提供的网页后再回答。' : offline];
  const tools = [];
  const include = [];
  if (search) {
    tools.push({ type: 'web_search' });
    include.push('web_search_call.action.sources');
    if (excerpts) include.push(searchResults);
  }
  if (clock) {
    instructions.push(timeRules, local.instructions);
    tools.push(timeTool, ...local.available);
    include.push('reasoning.encrypted_content');
  } else instructions.push(clockUnavailable + '请如实说明，不能从历史或搜索结果推断当前日期时间。');
  return {
    model, input, store: false, instructions: instructions.join('\n'),
    ...(tools.length && { tools, include }),
  };
}

async function postSearch(post, body, purpose) {
  const response = await post('/responses', body, purpose);
  if (!body.include?.includes(searchResults) || ![400, 422].includes(response.status)) return { response, body };
  const { error } = await response.clone().json().catch(() => ({}));
  if (error?.param !== 'include' && !String(error?.message ?? '').includes(searchResults)) return { response, body };
  record('model.route', 'search_results_include_rejected');
  const compatible = { ...body, include: body.include.filter(item => item !== searchResults) };
  return { response: await post('/responses', compatible, purpose), body: compatible };
}

export async function supplementSearch(post, model, query, signal) {
  const { runResponseAgent } = await import('./response-agent.mjs');
  const result = await runResponseAgent({ messages: [{ role: 'user', content: query }], signal, async generate() {
    const { response } = await postSearch(post, { model, store: false, input: query, tools: [{ type: 'web_search' }],
      include: ['web_search_call.action.sources', searchResults], instructions: '搜索这个公开事实并给出有出处的结论。' }, 'search_supplement');
    if (!response.ok) throw Error('补充搜索失败 HTTP ' + response.status);
    const data = await response.json();
    if (data.status !== 'completed' || !Array.isArray(data.output)) throw Error('补充搜索未完成');
    return JSON.stringify(searchMaterial(data.output).excerpts);
  } });
  return JSON.parse(result);
}

export async function webAnswer(post, model, input, rules, options = {}) {
  const question = input.at(-1)?.content ?? '';
  const needsClock = !hypothetical.test(question) &&
    (yearCorrection.test(question) || dateQuestion.test(question) || clockQuestion.test(question));
  const local = turnTools(question, options);
  if (local.reminderUnavailable) return local.reminderUnavailable;
  return runWebAgent(post, input, () => firstWebResponse(post, model, input, rules, options, needsClock, local),
    { ...options, now: options.now ?? Date.now }, needsClock, local);
}

async function firstWebResponse(post, model, input, rules, options, needsClock, local) {
  const routes = local.intent || local.requiresPage ? [[false, true], [false, false]] : [[true, true], [false, true], [true, false], [false, false]];
  for (const [search, clock] of routes) {
    if (!clock && local.intent) return noConfirmation(local.intent);
    if (!clock && local.requiresPage) return '当前模型暂时无法读取该网页，请粘贴正文。';
    if (!clock && needsClock) return clockUnavailable;
    const { response, body } = await postSearch(post, responseBody(model, input, rules, search, clock, local, Boolean(options.onSearch)));
    if (response.ok) return { response, body };
    const attempt = attemptId(response);
    if ([404, 405].includes(response.status)) {
      record('model.route', 'responses_unavailable', { attempt });
      break;
    }
    const details = await response.json().catch(() => ({}));
    const error = [details.error?.code, details.error?.param, details.error?.message].join(' ');
    if ([400, 422].includes(response.status)) {
      if (chatOnly.test(error)) { record('model.route', 'chat_only', { attempt }); break; }
      if (body.tools && toolRejected.test(error)) { record('model.route', 'tools_rejected', { attempt, search, clock }); continue; }
    }
    throw Error('模型请求失败 HTTP ' + response.status);
  }
  if (local.intent) return noConfirmation(local.intent);
  if (local.requiresPage) return '当前模型暂时无法读取该网页，请粘贴正文。';
  if (needsClock) return clockUnavailable;
  const { instructions } = responseBody(model, input, rules, false, false, local);
  record('model.route', 'chat_fallback');
  const chat = await post('/chat/completions', { model, messages: [{ role: 'system', content: instructions }, ...input] });
  return chatText(chat);
}

export async function chatText(response) {
  if (!response.ok) throw Error('模型请求失败 HTTP ' + response.status);
  const text = (await response.json()).choices?.[0]?.message?.content;
  if (typeof text !== 'string' || !text.trim()) throw Error('模型回复为空');
  return text.trim().slice(0, limit);
}
