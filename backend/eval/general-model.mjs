import { deliveryPacket, knowledgeProof } from '../tests/review-packets.mjs';
import { isDeepStrictEqual } from 'node:util';
import { calculationOperands } from '../calculator.mjs';

const frame = payload => `data: ${JSON.stringify(payload)}\n\n`;
const sse = body => new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });

function toolCalls(items) {
  return items.map(([name, args], index) => ({ call_id: `call_fixture_${index}`, name, arguments: JSON.stringify(args) }));
}

function calculationRequirement(data, expression, observed) {
  if (observed?.expression !== expression) return;
  const receipt = data?.calculations?.find(({ args, result }) => args.expression === expression && isDeepStrictEqual(result, observed));
  if (!receipt) return;
  const { id, result } = receipt;
  const answer = `${expression} = ${result.formattedResult ?? result.result} [${id}]`;
  const operands = calculationOperands(expression).map(quote => ({ quote }));
  return { fact: '计算结果', status: 'SUPPORTED', answer, receipt: id, operands, proof: [] };
}

function semanticReply(input, script, offered, state) {
  const current = input.findLastIndex(item => item.role === 'user');
  const text = input[current]?.content;
  const data = text?.startsWith('{') ? JSON.parse(text) : null;
  if (Array.isArray(data?.prior) && Array.isArray(data.pending) && typeof data.current === 'string') {
    return JSON.stringify(typeof script.intent === 'function' ? script.intent(data.current) : script.intent);
  }
  const results = input.slice(current + 1).filter(item => item.role === 'tool' || item.type === 'function_call_output')
    .map(item => JSON.parse(item.output ?? item.content));
  const hasDraft = typeof data?.draft === 'string';
  const actual = script.calculation && results.find(item => item.ok && item.tool === 'calculate' && item.data?.expression === script.calculation);
  if (actual) state.calculated = actual.data;
  const calculated = state.calculated ? `计算结果：${state.calculated.result}` : '';
  if (script.calculation && !hasDraft && !calculated && !results.length && offered.includes('calculate')) {
    return toolCalls([['calculate', { expression: script.calculation }]]);
  }
  if (hasDraft && !Array.isArray(data.uncitedCandidates)) return deliveryPacket(data);
  const passages = data?.evidence ?? results.find(item => item.ok && item.tool === 'consult_knowledge')?.data.evidence;
  if (Array.isArray(passages)) {
    const source = script.knowledge && passages.find(item => item.excerpt?.includes(script.knowledge.quote));
    const answer = source && `${script.knowledge.quote}[${source.id}]`;
    const calculation = script.calculation && calculationRequirement(data, script.calculation, state.calculated);
    if (!hasDraft) return [answer, calculation?.answer].filter(Boolean).join('\n') || '未找到依据。';
    const supported = answer && data.draft.includes(answer);
    const requirements = supported ? [{ fact: script.knowledge.fact ?? '访客证领取地点', status: 'SUPPORTED', answer,
      proof: [{ id: source.id, quote: script.knowledge.quote }] }] : [];
    if (!supported || script.knowledge?.mixed) {
      requirements.push({ fact: script.knowledge?.mixed ? '计算结果' : '依据', status: 'MISSING_EVIDENCE', proof: [] });
    }
    if (script.calculation) {
      requirements.push(calculation && data.draft.split('\n').includes(calculation.answer)
        ? calculation : { fact: '计算结果', status: 'MISSING_EVIDENCE', proof: [] });
    }
    const evidence = requirements.every(item => item.status === 'SUPPORTED') ? 'SUPPORTED' : 'INSUFFICIENT_EVIDENCE';
    return JSON.stringify(knowledgeProof({ policy: 'PASS', evidence, issue: evidence === 'SUPPORTED' ? '' : '缺少资料。',
      sourceIds: supported ? [source.id] : [], needsSearch: false, query: '', requirements }));
  }
  if (script.calculation) return ['未能核实手册依据。', calculated || '本轮未取得计算结果。'].join('\n');
  if (results.length) {
    return results.map(({ tool, ok, data: result }) => {
      if (!ok) return '本轮工具未能完成。';
      return tool === 'get_current_time' ? result.dateTime : `计算结果：${result.result}`;
    }).join('；');
  }
  if (script.tools || script.tool) return toolCalls(script.tools ?? [[script.tool, {}]]);
  if (script.priorAnswer) return script.priorAnswer(input.slice(0, current));
  return script.answer ?? '请说明还需要什么帮助。';
}

export function scriptedCompletion({ messages, input, stream, tools = [] }, script, state = {}) {
  const names = tools.map(tool => tool.function?.name ?? tool.name ?? tool.type);
  const reply = semanticReply(messages ?? input, script, names, state);
  const calls = Array.isArray(reply);
  if (messages) {
    const answer = calls ? { tool_calls: reply.map(({ call_id, ...fn }, index) => ({ index, id: call_id, type: 'function', function: fn })) }
      : { content: reply };
    const finish_reason = calls ? 'tool_calls' : 'stop';
    if (!stream) return Response.json({ choices: [{ index: 0, message: answer, finish_reason }] });
    return sse(frame({ choices: [{ index: 0, delta: answer, finish_reason }] }) + 'data: [DONE]\n\n');
  }
  const message = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: reply }] };
  const output = calls ? reply.map(call => ({ type: 'function_call', id: `fc_${call.call_id}`, ...call })) : [message];
  const response = { status: 'completed', output };
  if (!stream) return Response.json(response);
  const text = calls ? '' : frame({ type: 'response.output_item.added', output_index: 0, item: message }) +
    frame({ type: 'response.output_text.delta', output_index: 0, delta: reply });
  return sse(text + frame({ type: 'response.completed', response }));
}
