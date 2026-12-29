import { deliveryPacket } from './review-packets.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mcpRuntime } from '../mcp-runtime.mjs';
import { responder } from '../reply.mjs';
import { taskPlanName } from '../task-plan.mjs';
import { toolSuccess } from '../tool-result.mjs';
import { descriptions, expression, unavailable } from '../eval/generalization-v1.mjs';
import { packet } from './knowledge-handoff-fixture.mjs';
import { httpsMcpFixture, replyMcp } from './mcp-https-fixture.mjs';
import { seedMcp, step } from './web-task-admission-fixture.mjs';
import { fixture } from './web-lifecycle-fixture.mjs';

const schema = fields => ({ type: 'object', required: Object.keys(fields), additionalProperties: false,
  properties: Object.fromEntries(Object.entries(fields).map(([key, type]) => [key, { type }])) });
const single = schema({ subject: 'string' });
const pair = schema({ a: 'string', b: 'string' });
const integers = schema({ a: 'integer', b: 'integer' });
const literal = value => ({ source: 'literal', value });
const ref = (stepId, key) => ({ source: 'result', ref: stepId, path: [key] });

function proposal(spec, tools) {
  const { question, subjects: [a, b], variant, names } = spec;
  const name = role => tools.find(tool => tool.description?.endsWith(descriptions[role]))?.name ??
    (variant === 'unoffered' && role === 'right' ? names.right : assert.fail(`Missing offered role ${role}`));
  const read = (id, role, args) => ({ ...step(id, name(role)), arguments: args });
  const batch = variant === 'batch';
  const reads = batch ? [read('batch', 'batch', { a: literal(a), b: literal(b) })] :
    [read('b', 'right', { subject: literal(b) }), read('a', 'left', { subject: literal(a) })];
  const sum = { ...step('sum', name('sum'), reads.map(item => item.id)), arguments: {
    a: batch ? ref('batch', 'a') : ref('a', 'count'), b: batch ? ref('batch', 'b') : ref('b', 'count'),
  } };
  return { mode: 'execute', goal: question, missing: [], steps: variant === 'compare' ? reads : [sum, ...reads] };
}

function script(protocol, body, spec, observed, clock) {
  const tools = (body.tools ?? []).map(tool => tool.function ?? tool);
  const last = (body.messages ?? body.input).at(-1);
  const result = last.role === 'tool' || last.type === 'function_call_output';
  let material;
  try { material = JSON.parse(last.content); } catch { /* A plain user message. */ }
  const purpose = result || tools.length ? 'answer' : material?.draft !== undefined ? 'audit' :
    material?.executionRequest !== undefined ? 'task_intent' : material?.taskExecution ? 'tool_summary' : 'unknown';
  observed.calls.push({ purpose, offsetMs: clock(), stream: Boolean(body.stream), tools: tools.map(tool => tool.name) });
  const reply = (text, name, args) => packet(protocol, text, name ? [{ id: 'f2-call', name, args: JSON.stringify(args) }] : [],
    { stream: Boolean(body.stream) });
  if (purpose === 'audit') return reply(deliveryPacket(material));
  if (purpose === 'task_intent') {
    assert.equal(material.executionRequest, spec.question);
    observed.intentApprovedMs = clock();
    return reply('EXECUTE');
  }
  if (purpose === 'tool_summary') {
    observed.receipts = material.taskExecution;
    const get = id => observed.receipts.find(item => item.step === id && item.status === 'completed')?.data;
    if (spec.variant === 'compare') return reply(`${spec.subjects[Number(get('b').count > get('a').count)]}更大。`);
    return reply(`实测合计 ${get('sum').total}。`);
  }
  if (result) {
    observed.calculation = JSON.parse(last.output ?? last.content);
    return reply(`计算结果为 ${observed.calculation.data?.result}。`);
  }
  assert.equal(purpose, 'answer');
  if (spec.variant === 'welcome') return reply('你好，欢迎你！');
  if (spec.variant === 'calculate') return reply('', 'calculate', { expression });
  if (spec.variant === 'missing') {
    assert.ok(!tools.some(tool => [descriptions.right, descriptions.batch].some(label => tool.description?.endsWith(label))));
    return reply(unavailable);
  }
  observed.proposal = proposal(spec, tools);
  return reply('', taskPlanName, observed.proposal);
}

async function provider(t, protocol, spec, observed, clock) {
  const { question, subjects, variant, names } = spec;
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.url, protocol === 'chat' ? '/chat/completions' : '/responses');
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
      const response = script(protocol, body, { question, subjects, variant, names }, observed, clock);
      res.writeHead(response.status, Object.fromEntries(response.headers)).end(await response.text());
    } catch (error) {
      (observed.providerErrors ??= []).push(error.message);
      res.writeHead(500).end();
    }
  }).listen(0, '127.0.0.1');
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, 'listening');
  const fetchHttp = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, options) => {
    const target = new URL(url);
    assert.equal(target.hostname, '127.0.0.1');
    return fetchHttp(url, { ...options, redirect: 'error' });
  });
  return `http://127.0.0.1:${server.address().port}`;
}

export async function openWeb(t, protocol, spec, observed, clock) {
  const base = await provider(t, protocol, spec, observed, clock);
  const readings = new Map(spec.subjects.map((name, index) => [name, spec.values[index]]));
  const record = (role, args, run) => {
    const startMs = clock(), data = run(args);
    assert.ok(Object.values(data).every(Number.isSafeInteger));
    observed.effects.dispatches.push({ capability: spec.names[role], args, data, startMs, endMs: clock() });
    return data;
  };
  const read = ({ subject }) => ({ count: readings.get(subject) });
  return fixture(t, async (_directory, store) => {
    const register = (role, parameters, run) => ({
      definition: { type: 'function', name: spec.names[role], description: descriptions[role], strict: false, parameters },
      effect: role === 'sum' ? 'none' : 'read', available: () => true,
      run: args => toolSuccess(spec.names[role], record(role, args, run)),
    });
    const registrations = [register('sum', integers, ({ a, b }) => ({ total: a + b }))];
    if (spec.variant === 'provider') {
      const mcp = await httpsMcpFixture(t, (_req, res, request) => {
        if (request.method === 'tools/list') return replyMcp(res, request, { tools: seeded.catalog });
        if (request.method !== 'tools/call') return replyMcp(res, request);
        assert.equal(request.params.name, 'sample_a');
        return replyMcp(res, request, { structuredContent: record('left', request.params.arguments, read) });
      });
      const seeded = await seedMcp(store.pool, mcp.target.endpoint, { sample_a: { description: descriptions.left, inputSchema: single } });
      await store.pool.query("UPDATE mcp_tools SET state='held' WHERE id=$1", [seeded.toolIds[1]]);
      spec.names.left = seeded.toolNames[0];
      store.mcp = mcpRuntime(store.pool, Buffer.alloc(32), mcp.network);
    } else registrations.push(register('left', single, read));
    if (spec.id !== 'G05') registrations.push(register('right', single, read),
      register('batch', pair, ({ a, b }) => ({ a: readings.get(a), b: readings.get(b) })));
    const pool = [{ id: 'f2-scripted', protocol, base, model: 'f2-scripted' }];
    store.answer = (reply, text, history, rules, options) => responder({ reply }, { pool })(text, history, rules, {
      ...options, localToolRegistrations: registrations,
    });
  }, { databaseAuth: true });
}
