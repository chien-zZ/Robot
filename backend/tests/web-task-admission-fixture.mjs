import { verdictText } from './review-packets.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { knowledgeToolName } from '../assistant-tools.mjs';
import { externalName, normalizeCatalog } from '../mcp-catalog.mjs';
import { mcpRuntime } from '../mcp-runtime.mjs';
import { responder } from '../reply.mjs';
import { taskPlanName } from '../task-plan.mjs';
import { packet } from './knowledge-handoff-fixture.mjs';
import { frames, snapshot } from './web-answer-delivery-fixture.mjs';
import { finishedTrace, fixture } from './web-lifecycle-fixture.mjs';

const modelBase = 'https://task-admission.invalid';
export const endpoint = 'https://task-probe.invalid';
const draftMarker = '合成样本的复核安排';
const question = '请拟定合成样本的复核方案。';
export const step = (id, capability, dependsOn = [], inputs = []) =>
  ({ id, capability, dependsOn, inputs, goal: draftMarker, criterion: '记录可以复核' });

export async function seedMcp(pool, target = endpoint, overrides = {}) {
  const { rows: [server] } = await pool.query(`INSERT INTO mcp_servers(name,endpoint,enabled)
    VALUES ('Synthetic tools',$1,true) RETURNING id`, [target]);
  const catalog = ['sample_a', 'sample_b'].map(name => ({
    name, description: '读取合成数据。', annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }, ...overrides[name],
  }));
  const { rows: tools } = await pool.query(`INSERT INTO mcp_tools(server_id,remote_name,definition,fingerprint,state)
    SELECT $1,name,definition,fingerprint,'approved' FROM jsonb_to_recordset($2) AS d(name text,definition jsonb,fingerprint text)
    RETURNING id,remote_name`, [server.id, JSON.stringify(normalizeCatalog(catalog, {}))]);
  tools.sort((a, b) => a.remote_name.localeCompare(b.remote_name));
  await pool.query('INSERT INTO mcp_health(server_id) VALUES ($1)', [server.id]);
  return { catalog, serverId: server.id, toolIds: tools.map(tool => tool.id), toolNames: tools.map(tool => externalName(tool.id)) };
}

export async function openAdmissionWeb(t, protocol, { external = false } = {}) {
  let scenario, seeded, accountId, audits, firstOffers;
  const transport = t.mock.fn(() => { throw Error('Proposal attempted MCP transport'); });
  const f = await fixture(t, async (_dir, store, account) => {
    accountId = account;
    if (external) {
      seeded = await seedMcp(store.pool);
      store.mcp = mcpRuntime(store.pool, Buffer.alloc(32), { resolve: transport, send: transport });
    } else store.knowledge = { evidence: assert.fail, validateEvidence: assert.fail };
    store.model = () => ({ mode: 'model', agentPolicy: scenario?.policy });
    const pool = [{ id: 'admission', base: modelBase, protocol, model: 'scripted' }];
    store.answer = (reply, ...args) => responder({ reply }, { pool, knowledge: store.knowledge })(...args);
  }, { databaseAuth: true, foreignLogin: false });

  const fetchHttp = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (!url.startsWith(modelBase + '/')) return fetchHttp(url, options);
    const body = JSON.parse(options.body);
    const offered = (body.tools ?? []).map(tool => tool.function?.name ?? tool.name);
    firstOffers ??= offered;
    if (!offered.length) {
      audits++;
      assert.match(JSON.parse((body.input ?? body.messages).at(-1).content).draft, new RegExp(scenario.missing?.[0]?.label ?? draftMarker, 'u'));
      return packet(protocol, verdictText(), [], { stream: false });
    }
    const graph = { goal: draftMarker, steps: scenario.steps, missing: scenario.missing ?? [] };
    return packet(protocol, '', [{ name: taskPlanName, id: 'proposal', args: JSON.stringify(graph) }]);
  });

  const submit = async spec => {
    scenario = spec;
    firstOffers = undefined;
    audits = 0;
    const requestId = randomUUID();
    const response = await f.http('/api/chat', { progress: true, body: { lifecycle: 'durable', requestId, question }, signal: t.signal });
    const stream = frames(response);
    const { value: start } = await stream.next();
    assert.equal(start.type, 'start');
    const received = Array.fromAsync(stream);
    received.catch(() => {});
    return { requestId, threadId: start.threadId, received };
  };

  const read = async ({ requestId, threadId, received }, cookie) => {
    const frames = await received;
    const terminal = frames.at(-1);
    assert.ok(firstOffers?.includes(taskPlanName));
    for (const capability of seeded?.toolNames ?? [knowledgeToolName, 'calculate', 'get_current_time']) {
      assert.equal(firstOffers.includes(capability), !scenario.cooling, capability);
    }
    const path = '/api/chat/requests/' + requestId;
    const trace = await finishedTrace(f.pool, requestId);
    const { request } = await snapshot(f, path, cookie);
    const history = await snapshot(f, '/api/chat/history?lifecycle=durable&threadId=' + threadId, cookie);
    const { rows: turns } = await f.pool.query('SELECT reply FROM conversation_turns WHERE web_request_id=$1', [requestId]);
    assert.doesNotMatch(JSON.stringify(frames.slice(0, -1)), new RegExp(draftMarker, 'u'));
    assert.ok(frames.slice(0, -1).every(frame => !('taskPlan' in frame)));
    assert.equal(trace.events.filter(event => ['tool.request', 'tool.result', 'mcp.attempt'].includes(event.stage)).length, 0);
    assert.equal(transport.mock.callCount(), 0);
    return { terminal, request, history, turns, audits };
  };
  return { ...f, ...seeded, accountId, submit, read };
}

export function assertRejected({ terminal, request, history, turns, audits }, expectedAudits = 0) {
  assert.deepEqual([terminal.type, request.status, request.answer, terminal.taskPlan, audits],
    ['error', 'failed', null, undefined, expectedAudits]);
  assert.equal(history.requests.length, 1);
  assert.equal(history.requests[0].answer, null);
  assert.deepEqual(turns, []);
  assert.doesNotMatch(JSON.stringify([terminal, request, history]), new RegExp(draftMarker, 'u'));
}

export function assertDelivered({ terminal, request, history, turns, audits }) {
  assert.deepEqual([terminal.type, request.status, terminal.answer, audits], ['done', 'completed', request.answer, 1]);
  assert.equal(history.requests[0].answer, request.answer);
  assert.deepEqual(turns, [{ reply: request.answer }]);
  return terminal;
}
