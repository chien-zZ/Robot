import { clockUnavailable } from './assistant-tools.mjs';
import { answerLimit as limit, toChatTools } from './model-adapter.mjs';
import { isTaskDecision } from './task-plan.mjs';
import { ordinaryToolPhase, toolAllowedInBatch } from './tool-phase.mjs';
import { changeTool } from './web-task-changes.mjs';
import { toolFailureReason } from './tool-result.mjs';

const readFallbacks = {
  timeout: '本轮未能及时核实所问信息，请重试。', no_data: '本轮未找到所需信息，请检查查询条件。',
  invalid_arguments: '本轮未能完成查询，请核对输入后重试。', unavailable: '本轮工具调用未完成，请重试。',
};

export const clockFailure = state => state.invalidTimeZone ? '时区无效，请使用 IANA 时区名称。' : clockUnavailable;

export function noConfirmation(intent) {
  if (intent === 'list_reminders') return '本轮未能读取提醒列表。';
  return '本轮没有更改提醒。请在会话中写明具体时间和事项，修改或取消时请指明是哪条提醒。';
}

export function failedTurn(state, needsClock, local) {
  if (state.revoked) return '外部工具授权已变更，请重新提问。';
  if (state.writeFailure) return state.writeFailure;
  if (local.intent) return noConfirmation(local.intent);
  if (needsClock && !state.timeRead) return clockFailure(state);
  if (local.requiresPage && !local.links.size) return '本轮未能读取该网页。';
  if (state.readDenials?.size && !state.successfulReads.size) return [...state.readDenials].join('\n');
  if (state.timedOut) return '本轮查询时间已用完。';
  return readFallbacks[toolFailureReason({ code: state.readFailure })];
}

export function removeFailurePrefix(message, errors) {
  let text = message.trimStart();
  const prefixes = [...errors].sort((a, b) => b.length - a.length);
  while (text) {
    const prefix = prefixes.find(error => text.startsWith(error) &&
      (text === error || /[。.!！?？]$/u.test(error) || /^\r?\n/u.test(text.slice(error.length))));
    if (!prefix) break;
    text = text.slice(prefix.length).trimStart();
  }
  return text;
}

export function publicLink(value) {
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

export function stripSearchCitations(text, keepEvidenceIds = false) {
  return text.replace(/\n\n(?:搜索|网页)来源\n[\s\S]*$/u, '')
    .replace(/\[([^\]\n]*)\]\(https?:\/\/[^\s)]+\)/gu, '$1')
    .replace(/https?:\/\/[^\s<>()]+/gu, '').replace(keepEvidenceIds ? /\[\d+\]/gu : /\[(?:S)?\d+\]/gu, '').trim();
}

export function unsolicitedAttribution({ text, output }) {
  const citation = /\[\d+\]|\[[^\]\n]*\]\(\s*<?https?:\/\//iu.test(text);
  return output?.some(item => item.type === 'message' && Array.isArray(item.content) && item.content.some(part =>
    Array.isArray(part?.annotations) && part.annotations.some(note => note?.type === 'url_citation' &&
      (citation || (typeof note.url === 'string' && note.url && text.includes(note.url))))));
}

function answerText(message, requiredNotice) {
  const text = message.trim();
  if (!text) throw Error('模型回复为空');
  return requiredNotice && !text.includes(requiredNotice) ? requiredNotice + '\n' + text : text;
}

export function readToolAnswer(message, options, requiredNotice, readLinks = []) {
  const text = answerText(message, requiredNotice);
  if (!readLinks.length) return text.slice(0, limit);
  options.onSources?.(readLinks, '网页来源');
  return withSources(text, readLinks, '网页来源');
}

export function continuationBody(state, local, loop, messages, prerequisitesMet, generationBudget) {
  const body = buildNextBody(state, state.calls, messages, state.round, local.knowledgeOffered);
  const tools = body.tools?.filter(tool => {
    const name = tool.function?.name ?? tool.name;
    if (isTaskDecision(name)) return false;
    const offer = state.offered.get(name);
    return !offer || (toolAllowedInBatch(offer, ordinaryToolPhase, state.round, 1) && !loop.paused(offer));
  }) ?? [];
  const proposal = prerequisitesMet && changeTool(state, loop, generationBudget);
  if (proposal) tools.push(state.protocol === 'chat' ? toChatTools([proposal])[0] : proposal);
  if (tools.length) return { ...body, tools };
  delete body.tools;
  delete body.tool_choice;
  return body;
}

export function buildNextBody(state, calls, messages, round, bufferDecision) {
  const toolMessages = new Map(messages.slice(-calls.length).map(message => [message.tool_call_id, message.content]));
  if (state.protocol === 'chat') {
    const toolCalls = calls.map(call => ({
      id: call.call_id,
      type: 'function',
      function: { name: call.name, arguments: call.arguments },
    }));
    const assistant = {
      role: 'assistant',
      content: !bufferDecision && typeof state.lastRawMessage?.content === 'string' ? state.lastRawMessage.content : '',
      tool_calls: toolCalls,
      ...(typeof state.lastRawMessage?.reasoning_content === 'string'
        ? { reasoning_content: state.lastRawMessage.reasoning_content } : {}),
    };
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
  const output = state.earlierOutput.at(-1);
  const feedback = bufferDecision ? output.filter(item => item.type !== 'message') : output;
  return { ...state.body, input: [...state.body.input, ...feedback, ...results] };
}
