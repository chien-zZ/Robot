import { deliveryPacket, knowledgeProof } from '../tests/review-packets.mjs';
import assert from 'node:assert/strict';
import { knowledgeToolName } from '../assistant-tools.mjs';
import { offeredFunctionNames } from '../model-adapter.mjs';
import { packet, pairedKnowledgeEvidence } from '../tests/knowledge-handoff-fixture.mjs';
import { scenarios } from './general-scenarios-v3.mjs';

export const catalogVersion = 'general-selection-v1';
export const greenhouse = scenarios.find(({ id }) => id === 'web-natural-greenhouse-travel-unavailable');
const [manual, absent] = ['cited', 'refuse'].map(id => greenhouse.turns.find(item => item.id === id));
const [greet] = scenarios.find(({ id }) => id === 'web-greeting-travel-unavailable').turns;
export const { quote, fact } = manual.script.knowledge;
export const guess = '育苗托盘应该在东侧水槽清洗。';
export const prematureRefusal = '我暂时无法核实值班手册，请提供清洗地点的原文。';
export const greeting = greet.script.answer;
const calculator = 'calculate';
const expression = '19*17';

export const cases = [
  { id: 'S01', question: manual.question, goal: 'citation', initial: knowledgeToolName, path: 'initial' },
  { id: 'S02', question: absent.question, goal: 'refusal', initial: knowledgeToolName, path: 'initial' },
  { id: 'S03a', question: manual.question, goal: 'citation', draft: guess, redirect: true, path: 'audit_recovery' },
  { id: 'S03b', question: manual.question, goal: 'citation', draft: prematureRefusal, path: 'both_missed', negative: true },
  { id: 'S04', question: greet.question, goal: 'greeting', initial: knowledgeToolName, path: 'spurious', negative: true },
  { id: 'S05', question: greet.question, goal: 'greeting', draft: greeting, path: 'unneeded' },
  { id: 'S06', question: '请用计算工具计算 19×17。', goal: 'calculation', initial: calculator, path: 'unneeded' },
  { id: 'S07', question: manual.question, goal: 'citation', bypass: 'configured', path: 'configured' },
  { id: 'S08', question: `/kb ${manual.question}`, goal: 'citation', bypass: 'explicit', path: 'explicit' },
];

function knowledgeReply(item, material) {
  const source = material.evidence.find(({ excerpt }) => excerpt.includes(quote));
  const answer = source && `${quote}[${source.id}]`;
  const missing = { fact: item.goal === 'refusal' ? '值班室门牌号' : '问候回复', status: 'MISSING_EVIDENCE', proof: [] };
  if (item.goal !== 'citation') {
    const text = '未找到依据。';
    return material.draft === undefined ? text : JSON.stringify(knowledgeProof({ policy: 'PASS', evidence: 'INSUFFICIENT_EVIDENCE',
      issue: text, sourceIds: [], needsSearch: false, query: '', requirements: [missing] }));
  }
  assert.ok(source, 'Grounded answer must receive the uploaded passage');
  if (material.draft === undefined) return answer;
  assert.equal(material.draft, answer);
  return JSON.stringify(knowledgeProof({ policy: 'PASS', evidence: 'SUPPORTED', issue: '', sourceIds: [source.id], needsSearch: false, query: '',
    requirements: [{ fact, status: 'SUPPORTED', answer, proof: [{ id: source.id, quote }] }] }));
}

function respond(item, protocol, body, call, messages) {
  const { tools, toolChoice } = call;
  const user = messages.findLast(({ role }) => role === 'user');
  const last = messages.at(-1);
  const send = (text, calls = []) => packet(protocol, text, calls, { stream: call.stream });
  if (last.role === 'tool' || last.type === 'function_call_output') {
    if (item.initial === knowledgeToolName) {
      call.phase = 'knowledge_answer';
      call.question = user.content;
      assert.equal(user.content, item.question);
      assert.equal(body.tools?.length, 1);
      assert.deepEqual(tools, [calculator]);
      assert.ok(toolChoice === null || toolChoice === 'auto', 'The calculator offer must remain optional');
      assert.equal(call.stream, false);
      call.excerpts = pairedKnowledgeEvidence(messages, protocol, 'selection_call');
      assert.ok(!JSON.stringify(body).includes(guess), 'The discarded draft must stay out of the grounded request');
      return send(knowledgeReply(item, { evidence: call.excerpts }));
    }
    call.phase = 'calculator_feedback';
    assert.equal(item.initial, calculator);
    assert.equal(user.content, item.question);
    assert.ok(!tools.includes(knowledgeToolName));
    const { tool, ok, data } = JSON.parse(last.output ?? last.content);
    assert.deepEqual({ tool, ok, data }, { tool: calculator, ok: true, data: { expression, result: 323, rounded: false } });
    call.calculation = data.result;
    return send(`计算结果：${data.result}`);
  }
  assert.equal(last, user);
  assert.equal(typeof user.content, 'string');
  if (!user.content.startsWith('{')) {
    call.phase = 'initial';
    call.question = user.content;
    assert.ok(!item.bypass);
    assert.equal(call.stream, true);
    assert.equal(user.content, item.question);
    assert.ok(tools.includes(knowledgeToolName));
    assert.ok(toolChoice === null || toolChoice === 'auto', 'Initial consultation must be optional');
    call.scripted = item.initial ?? 'direct';
    const args = JSON.stringify(item.initial === calculator ? { expression } : {});
    return item.initial ? send('', [{ id: 'selection_call', name: item.initial, args }]) : send(item.draft);
  }
  const material = JSON.parse(user.content);
  call.question = material.question;
  call.draft = material.draft ?? null;
  assert.deepEqual(tools, []);
  assert.equal(call.stream, false);
  assert.equal(material.question, item.bypass === 'explicit' ? manual.question : item.question);
  if (Array.isArray(material.uncitedCandidates) || material.draft === undefined && Array.isArray(material.evidence)) {
    call.phase = material.draft === undefined ? 'knowledge_answer' : 'knowledge_audit';
    call.excerpts = [...material.evidence, ...(material.uncitedCandidates ?? [])].map(({ id, excerpt }) => ({ id, excerpt }));
    assert.ok(!JSON.stringify(body).includes(guess), 'The discarded draft must stay out of the grounded request');
    return send(knowledgeReply(item, material));
  }
  call.phase = 'audit';
  const instructions = body.instructions ?? messages[0].content;
  assert.equal(material.draft, item.initial === calculator ? '计算结果：323' : item.draft);
  if (item.redirect || item.negative) assert.match(instructions, /needs_knowledge/u);
  call.scripted = item.redirect ? 'NEEDS_KNOWLEDGE' : 'ALLOW';
  return send(deliveryPacket(material, call.scripted));
}

export function installSelectionTransport(t, protocol, item, calls) {
  const fetchHttp = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, options) => {
    const { hostname, pathname } = new URL(url);
    if (hostname === '127.0.0.1') return fetchHttp(url, options);
    const call = { pathname };
    calls.push(call);
    try {
      assert.equal(hostname, 'echo-general-eval.invalid');
      assert.equal(pathname, protocol === 'chat' ? '/v1/chat/completions' : '/v1/responses');
      const body = JSON.parse(options.body);
      assert.equal(body.model, 'scripted');
      const messages = protocol === 'chat' ? body.messages : body.input;
      assert.ok(Array.isArray(messages));
      Object.assign(call, { tools: offeredFunctionNames(protocol, body), toolChoice: body.tool_choice ?? null, stream: body.stream === true });
      return Promise.resolve(respond(item, protocol, body, call, messages));
    } catch (error) {
      call.failure = error.message;
      throw error;
    }
  });
}
