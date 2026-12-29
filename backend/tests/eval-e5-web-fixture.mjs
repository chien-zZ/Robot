import { deliveryPacket } from './review-packets.mjs';
import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { externalName } from '../mcp-catalog.mjs';
import { mcpRuntime } from '../mcp-runtime.mjs';
import { responder } from '../reply.mjs';
import { taskPlanName } from '../task-plan.mjs';
import { toolFailure, toolSuccess } from '../tool-result.mjs';
import { calculation, contract, proposal } from '../eval/e5-scenarios-v1.mjs';
import { packet } from './knowledge-handoff-fixture.mjs';
import { rpcFixture, rpcReply } from './mcp-fixture.mjs';
import { seedMcp } from './web-task-admission-fixture.mjs';
import { fixture } from './web-lifecycle-fixture.mjs';

const base = 'https://e5-model.invalid';
const remoteEndpoint = 'https://mcp.example.org/task-execution';
const registry = (name, properties, effect, run) => ({
  definition: { type: 'function', name, strict: false, description: '测量或合计合成样本。',
    parameters: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false } },
  effect, available: () => true, run,
});
const integer = { type: 'integer' };

function scriptedProvider(t, protocol, observed, expected, clock) {
  const path = protocol === 'chat' ? '/chat/completions' : '/responses';
  const fetchHttp = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    if (url.origin !== base) {
      assert.equal(url.hostname, '127.0.0.1', 'E5 transport is offline');
      return fetchHttp(input, options);
    }
    const body = JSON.parse(options.body);
    const items = body.messages ?? body.input;
    const tools = (body.tools ?? []).map(tool => (tool.function ?? tool).name);
    const last = items.at(-1);
    let material;
    try { material = JSON.parse(last?.content); } catch { /* Plain chat message. */ }
    const result = last?.role === 'tool' || last?.type === 'function_call_output';
    const purpose = result || tools.length ? 'answer' : material?.draft !== undefined ? 'audit' :
      material?.executionRequest !== undefined ? 'task_intent' : material?.taskExecution ? 'tool_summary' : 'unknown';
    observed.calls.push({ purpose, path: url.pathname, offsetMs: clock(), stream: Boolean(body.stream), tools });
    assert.equal(url.pathname, path);
    const call = (name, args) => packet(protocol, '', [{ id: 'e5-call', name, args: JSON.stringify(args) }], { stream: Boolean(body.stream) });
    const reply = text => packet(protocol, text, [], { stream: Boolean(body.stream) });
    if (purpose === 'audit') return reply(deliveryPacket(material));
    if (purpose === 'task_intent') {
      observed.intentMs = clock();
      return reply(material.executionRequest === expected().question ? 'EXECUTE' : 'DENY');
    }
    if (purpose === 'tool_summary') {
      observed.receipts = material.taskExecution;
      const [source, , join] = expected().capabilities;
      const completed = name => observed.receipts.find(item => item.capability === name && item.status === 'completed')?.data;
      const total = completed(join)?.total;
      return reply(total === undefined ? `甲项实测 ${completed(source)?.count}，乙项未核实，无法合计。` : `实测合计 ${total}。`);
    }
    if (result) {
      observed.calculation = JSON.parse(last.output ?? last.content);
      return reply(`结果为 ${observed.calculation.data?.result}。`);
    }
    if (purpose === 'unknown') throw Error('Unrecognized scripted provider request');
    const spec = expected();
    if (spec.kind === 'greeting') return reply(spec.answer);
    if (spec.kind === 'single') return call('calculate', { expression: calculation.expression });
    assert.ok([taskPlanName, ...spec.capabilities].every(name => tools.includes(name)));
    observed.proposal = proposal(spec);
    return call(taskPlanName, observed.proposal);
  });
}

export async function openE5Web(t, protocol, spec, observed, clock, nonce) {
  const values = [randomInt(31, 80), randomInt(81, 130)];
  const local = spec.swap ? `e5_read_${nonce}` : 'e5_read_counter';
  const join = 'e5_combine_counts';
  const effects = observed.effects.dispatches;
  const peer = Promise.withResolvers();
  let expected;
  scriptedProvider(t, protocol, observed, () => expected, clock);

  async function measure(capability, args, result, root = true) {
    const dispatch = { capability, args, startMs: clock(), endMs: null, result: null };
    effects.push(dispatch);
    if (root && !spec.serial) {
      if (effects.length === 2) peer.resolve();
      // Bound the observation even if a regression prevents the other read from being dispatched.
      const timeout = setTimeout(peer.resolve, 3000);
      try { await peer.promise; } finally { clearTimeout(timeout); }
    }
    dispatch.endMs = clock();
    dispatch.result = result;
    return result;
  }

  const f = await fixture(t, async (_directory, store) => {
    const seeded = await seedMcp(store.pool, remoteEndpoint);
    const index = Number(Boolean(spec.swap));
    const remote = seeded.toolNames[index];
    expected = contract(spec, [remote, local, join], values);
    const transport = rpcFixture(async (url, options, { method, params }) => {
      assert.equal(url.href, remoteEndpoint);
      if (method === 'tools/list') return rpcReply(options, { tools: seeded.catalog });
      if (method !== 'tools/call') return rpcReply(options);
      const selected = seeded.toolNames[['sample_a', 'sample_b'].indexOf(params.name)];
      const result = await measure(selected ?? params.name, params.arguments, toolSuccess(selected, { count: values[0] }));
      return rpcReply(options, { structuredContent: result.data });
    });
    store.mcp = mcpRuntime(store.pool, Buffer.alloc(32), transport);
    const registrations = [registry(local, {}, 'read', args => measure(local, args, spec.fail
      ? toolFailure(local, 'E5_READING_UNAVAILABLE', '合成读数缺失。') : toolSuccess(local, { count: values[1] }))),
    registry(join, { a: integer, b: integer }, 'none', args => measure(join, args, toolSuccess(join, { total: args.a + args.b }), false))];
    const pool = [{ id: 'e5-scripted', base, protocol, model: 'e5-scripted' }];
    store.answer = (reply, text, history, rules, options) => responder({ reply }, { pool })(text, history, rules, {
      ...options, localToolRegistrations: registrations,
    });
  }, { databaseAuth: true, foreignLogin: false });
  return { ...f, expected };
}

export async function readE5Effects(pool, requestId, observed) {
  const { rows: [task] } = await pool.query('SELECT id,state FROM web_tasks WHERE origin_id=$1', [requestId]);
  observed.task = task ?? null;
  observed.effects.attempts = task ? (await pool.query(
    'SELECT step_id AS "stepId",receipt FROM web_task_attempts WHERE task_id=$1 ORDER BY step_id', [task.id])).rows : [];
  const { rows: mcp } = await pool.query("SELECT id,tool_id,dispatched,outcome FROM mcp_calls WHERE kind='tool' ORDER BY id");
  observed.effects.mcp = mcp.map(({ tool_id, ...row }) => ({ ...row, tool: externalName(tool_id) }));
  const { rows } = await pool.query('SELECT reply FROM conversation_turns WHERE web_request_id=$1', [requestId]);
  observed.effects.savedAnswers = rows.map(row => row.reply);
}
