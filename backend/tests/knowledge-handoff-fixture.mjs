import { mcpData, validMcpArguments } from '../mcp-catalog.mjs';
import { createCooldownStore } from '../model-pool.mjs';
import assert from 'node:assert/strict';
import { knowledgeToolName } from '../assistant-tools.mjs';
import { passageFingerprint } from '../knowledge-history.mjs';
import { toolSuccess } from '../tool-result.mjs';
import { problem } from '../http-errors.mjs';
import { safetyNotice } from '../model-adapter.mjs';
import { reviewReply } from '../reply-review.mjs';
import { createModelTurn, replyRuntime, responder } from '../reply.mjs';

export const reply = { mode: 'model', citationOrigin: 'https://chat.example.test' };

export function passages(texts) {
  const references = texts.map((_text, index) => ({ document_id: String(index + 1).repeat(32), ordinal: 1, fingerprint: 'a'.repeat(64) }));
  return { references, citations: references.map(({ document_id }, index) => ({
    url: '/v1/documents/' + document_id + '/chunks/1', ordinal: 1, filename: '值班手册.md', text: texts[index],
  })) };
}

export async function seedPassage(pool, { references, citations }) {
  const { document_id, ordinal } = references[0];
  const { filename, text } = citations[0];
  await pool.query(`INSERT INTO documents(id,workspace,owner,visibility,acl_scope,filename,digest,original)
    VALUES ($1,'robot-chat','writer','workspace','',$2,$1,'fixture')`, [document_id, filename]);
  await pool.query(`INSERT INTO chunks(document_id,ordinal,text,terms) VALUES ($1,$2,$3,'{}')`, [document_id, ordinal, text]);
  const fingerprint = passageFingerprint({ document_id, ordinal, filename, text });
  return { references: [{ document_id, ordinal, fingerprint }], citations };
}

export function pairedKnowledgeEvidence(items, protocol, id) {
  const [call, result] = items.slice(-2);
  const chat = protocol === 'chat';
  assert.equal(call[chat ? 'role' : 'type'], chat ? 'assistant' : 'function_call');
  if (chat) assert.deepEqual(call.tool_calls, [{ id, type: 'function', function: { name: knowledgeToolName, arguments: '{}' } }]);
  else assert.deepEqual([call.name, call.call_id, call.arguments], [knowledgeToolName, id, '{}']);
  assert.equal(result[chat ? 'role' : 'type'], chat ? 'tool' : 'function_call_output');
  assert.equal(result[chat ? 'tool_call_id' : 'call_id'], id);
  const { tool, ok, data, error } = JSON.parse(result.output ?? result.content);
  assert.deepEqual([tool, ok, error], [knowledgeToolName, true, null]);
  assert.equal(data.source, 'untrusted_knowledge');
  assert.deepEqual(Object.keys(data).sort(), ['evidence', 'source']);
  assert.ok(data.evidence.length > 0);
  for (const item of data.evidence) assert.deepEqual(Object.keys(item).sort(), ['excerpt', 'id']);
  return data.evidence;
}

export function publicRecords(data, name = 'mcp_' + 'e'.repeat(32), assertDelivery = () => {}) {
  const call = { id: 'record', name, args: '{}' };
  const definition = { type: 'function', name, description: '查阅近期公开资料并返回原文和网址。', parameters: { type: 'object', properties: {} } };
  const execute = async () => toolSuccess(name, mcpData(data, '', 32768));
  const validate = args => validMcpArguments(definition.parameters, args);
  const mcp = () => ({ offers: [{ definition, effect: 'read', external: true, personal: false, execute, validate }], assertDelivery });
  return { call, mcp };
}

export function durableReview(t, answer, { signal, mcp, policy, viewer = { assertAccess() {} }, settings = reply, progress } = {}) {
  const events = [], saved = [];
  let reviewed = 0;
  const query = async (sql, params) => {
    if (sql.startsWith('INSERT INTO conversation_turns')) {
      saved.push(params.slice(1, 4));
      return { rows: [{ turn: 42 }] };
    }
    if (!/^DELETE FROM (?:reminder_follow_up|conversation_turns)\b/u.test(sql)) assert.doesNotMatch(sql, /^(?:INSERT|UPDATE|DELETE)\b/u);
    return { rows: [] };
  };
  const runtime = replyRuntime({ query, connect: async () => ({ query, release() {} }) });
  t.after(() => runtime.close());
  const modelTurn = createModelTurn(signal, policy);
  const turn = { modelTurn, progress, signal: modelTurn.signal, memory: { id: 'request' }, completeSaved: assert.fail,
    delta: value => events.push(['delta', value]), step: value => events.push(['step', value]),
    allowReviewedDelta: () => { reviewed++; },
    correct: () => events.push(['correction']),
    block() { events.push(['replace', safetyNotice]); throw problem(422, safetyNotice); },
  };
  const handler = runtime.handler({ reply: settings }, (text, _config, ...args) => answer(text, ...args), reviewReply);
  return { events, saved, modelTurn, reviewed: () => reviewed, ask: text => handler({ platform: 'web', account: 'web', kind: 'friend',
    chat: 'reader', sender: 'reader', id: 'request', text, turn, webReserved: true, knowledgeHandoff: viewer, mcp },
  value => events.push(['send', value])) };
}

export function packet(protocol, text, calls = [], { stream = true, refused = false, failed = false, annotations } = {}) {
  const frames = [];
  let data;
  if (protocol === 'chat') {
    const tool_calls = calls.map(({ id, name, args }) => ({ id, type: 'function', function: { name, arguments: args } }));
    const finish_reason = refused ? 'content_filter' : calls.length ? 'tool_calls' : 'stop';
    data = { choices: [{ message: { content: text, tool_calls }, finish_reason }] };
    frames.push({ choices: [{ delta: { content: text } }] });
    if (!failed) frames.push({ choices: [{ delta: { tool_calls }, finish_reason }] });
  } else {
    const message = { type: 'message', content: [{ type: 'output_text', text, annotations }] };
    const output = [message, ...calls.map(({ name, id, args }) => ({ type: 'function_call', name, call_id: id, arguments: args }))];
    if (refused) output.push({ type: 'message', content: [{ type: 'refusal', refusal: '拦截' }] });
    data = { status: 'completed', output };
    frames.push({ type: 'response.output_item.added', output_index: 0, item: message });
    frames.push({ type: 'response.output_text.delta', output_index: 0, delta: text });
    if (!failed) frames.push({ type: 'response.completed', response: data });
  }
  if (!stream) return Response.json(data);
  const wire = frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') +
    (protocol === 'chat' && !failed ? 'data: [DONE]\n\n' : '');
  return new Response(wire, { headers: { 'Content-Type': 'text/event-stream' } });
}

export function lookupFixture(t, value) {
  const name = 'mcp_' + '9'.repeat(32);
  const call = { name, id: 'lookup', args: '{}' };
  const execute = t.mock.fn(async (_args, { takeDispatch }) => {
    takeDispatch();
    return toolSuccess(name, value);
  });
  const offer = { external: true, effect: 'read', execute, definition: {
    type: 'function', name, description: '查询公开公告', parameters: { type: 'object', properties: {} },
  } };
  const mcp = () => ({ assertDelivery() {}, offers: [offer] });
  return { call, execute, mcp };
}

export function fixture(t, protocol, knowledge, respond) {
  const pool = ['primary', 'secondary'].map(id => ({ id, protocol, base: `https://${id}.model.test`, model: id }));
  const respondWithPool = responder({ reply }, { pool, knowledge });
  const reviewCooldown = createCooldownStore();
  const cooldown = createCooldownStore();
  const answer = (text, history, rules, options) => respondWithPool(text, history, rules, { cooldown, reviewCooldown, ...options });
  const messages = body => protocol === 'chat' ? body.messages : body.input;
  const tools = body => (body.tools ?? []).map(tool => (tool.function ?? tool).name);
  let index = 0;
  t.mock.method(globalThis, 'fetch', async (url, { body, signal }) => {
    const path = protocol === 'chat' ? '/chat/completions' : '/responses';
    assert.ok(url === 'https://primary.model.test' + path ||
      (protocol === 'responses' && url === 'https://primary.model.test/chat/completions' && JSON.parse(body).messages));
    assert.equal(JSON.parse(body).model, 'primary');
    return respond(JSON.parse(body), index++, signal);
  });
  return { answer, messages, tools, count: () => index };
}
