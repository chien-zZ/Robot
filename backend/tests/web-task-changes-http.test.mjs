import { deliveryPacket } from './review-packets.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { changeProposalName, taskPlanName } from '../task-plan.mjs';
import { packet } from './knowledge-handoff-fixture.mjs';
import { adminFixture } from './mcp-admin-fixture.mjs';
import { afterReservation } from './mcp-oauth-approval.mjs';
import { frames } from './web-answer-delivery-fixture.mjs';
import { emitCall, empty } from './web-completion-fixture.mjs';

const base = 'https://read-first.invalid';
const endpoint = action => '/api/chat/requests/' + action.requestId + '/action';
const decide = (action, decision = 'approve') => ({ actionId: action.id, expectedVersion: action.version, eventId: randomUUID(), decision });
const schema = properties => ({ ...empty, properties, required: Object.keys(properties) });
const examples = [
  { name: 'Iris', read: 'scan_prism', write: 'shift_lens', request: '把镜头调到 47', result: { ray: 'UV-63', epoch: 5 },
    args: { lens: 'UV-63', angle: 47 }, receipt: '已调整 47', fields: { lens: { type: 'string' }, angle: { type: 'integer' } } },
  { name: 'Atlas', read: 'find_port', write: 'arm_gate', request: '启用北门', result: { aisle: 671, stamp: 'x2' },
    args: { port: 671, active: true }, receipt: '已启用 671', fields: { port: { type: 'integer' }, active: { type: 'boolean' } } },
];
const question = '请核实后' + examples.map(example => example.request).join('，并') + '。';

async function upstream(t, sample) {
  const state = { ...structuredClone(sample), reads: 0, writes: [] };
  const outputSchema = schema(Object.fromEntries(Object.entries(sample.result).map(([key, value]) => [key, { type: typeof value }])));
  const tools = [
    { name: sample.read, inputSchema: sample.inputSchema ?? empty, outputSchema, annotations: { readOnlyHint: true } },
    { name: sample.write, inputSchema: schema(sample.fields), annotations: { readOnlyHint: false, destructiveHint: false } },
  ];
  if (sample.enhanced) {
    const helpers = { preview: 'inspect_delta', receipt: 'find_dispatch' };
    tools[1]._meta = { 'lab.example/action': helpers };
    tools.push({ name: helpers.preview, inputSchema: tools[1].inputSchema, annotations: { readOnlyHint: true } },
      { name: helpers.receipt, inputSchema: schema({ operationId: { type: 'string' } }), annotations: { readOnlyHint: true } });
  }
  const server = createServer(async (req, res) => {
    const body = Buffer.concat(await Array.fromAsync(req)).toString();
    res.setHeader('content-type', 'application/json');
    if (req.url === '/mcp/token') {
      if (new URLSearchParams(body).has('refresh_token')) state.renewed = true;
      return res.end(JSON.stringify({ token_type: 'Bearer', access_token: 'personal-' + sample.name, refresh_token: 'local-refresh', expires_in: 120 }));
    }
    const { id, method, params } = JSON.parse(body);
    const respond = result => res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    if (method === 'initialize') return respond({ protocolVersion: '2025-11-25' });
    if (method === 'notifications/initialized') return res.writeHead(202).end();
    if (method === 'tools/list') return respond({ tools });
    assert.equal(req.headers.authorization, 'Bearer personal-' + sample.name);
    if (params.name === sample.read) {
      state.reads++;
      if (sample.selector) assert.deepEqual(params.arguments, sample.selector);
      state.onRead?.();
      return respond({ structuredContent: state.result });
    }
    if (sample.enhanced && params.name === 'inspect_delta') {
      return respond({ structuredContent: { target: '甲区', impact: '更新设置', version: String(state.result.epoch) } });
    }
    assert.equal(params.name, sample.write);
    state.writes.push(params.arguments);
    if (state.onWrite) return respond({ structuredContent: state.onWrite() });
    if (sample.enhanced) {
      const operationId = params._meta['lab.example/operationId'];
      state.result = { ...state.result, epoch: state.result.epoch + 1, tilt: params.arguments.angle };
      if (state.mode === 'link') state.result.crossing = 'elsewhere';
      if (state.mode === 'target') state.result.ray = 'UV-64';
      if (state.mode === 'partial') return respond({ structuredContent: { operationId, status: 'completed', updated: { epoch: state.result.epoch } } });
      if (state.mode.startsWith('flat')) {
        const receipt = { operationId, status: 'completed', ...state.result, description: 'Calibration recorded' };
        if (state.mode === 'flat-conflict') receipt.tilt++;
        if (state.mode === 'flat-missing') delete receipt.extra;
        return respond({ structuredContent: receipt });
      }
      return respond({ structuredContent: { operationId, status: 'completed', updated: state.result } });
    }
    if (state.pending) return respond({ structuredContent: { status: 'pending', completed: false, sequence: state.writes.length } });
    state.result = { ...state.result, changed: true };
    return respond({ structuredContent: { confirmation: sample.receipt, tokenNumber: randomUUID(), sequence: state.writes.length } });
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return Object.assign(state, { endpoint: 'http://127.0.0.1:' + server.address().port + '/mcp' });
}

async function connect(web, service) {
  const config = { name: service.name, endpoint: service.endpoint, auth: { mode: 'bearer', secret: 'service-only' } };
  if (service.oauth) config.oauth = { clientId: 'fixture', authorizationEndpoint: service.endpoint + '/authorize',
    tokenEndpoint: service.endpoint + '/token', redirectUri: web.origin + '/api/me/mcp/oauth/callback' };
  const draft = await web.call('/test', config);
  const selections = draft.tools.map(({ name, fingerprint }) => ({ name, fingerprint, personal: true,
    ...name === service.write ? { access: 'write', risk: 'R1' } : { access: 'read' } }));
  const { server } = await web.call('/save', { ...config, selections, draftId: draft.draftId });
  const path = '/' + server.id;
  const enabled = await web.call(path + '/status', { revision: server.revision, enabled: true });
  const { tools } = await web.call(path + '/tools');
  service.lookup = tools.find(tool => tool.name === service.read).modelName;
  service.change = tools.find(tool => tool.name === service.write).modelName;
  const grant = (action, fields) => web.post('/api/me/mcp' + path + '/' + action,
    { accountId: web.userId, revision: enabled.server.revision, ...fields }, web.user);
  if (service.oauth) {
    const start = await (await grant('oauth')).json();
    const state = new URL(start.authorizationUrl).searchParams.get('state');
    const response = await fetch(web.origin + '/api/me/mcp/oauth/finish?code=fixture&state=' + state,
      { redirect: 'manual', headers: { cookie: web.user } });
    assert.equal(response.headers.get('location'), '/?mcp=connected&mcpReturn=' + start.returnId);
    service.expire = () => web.pool.query('UPDATE mcp_grants SET access_expires_at=now() WHERE server_id=$1', [server.id]);
  } else assert.equal((await grant('connect', { secret: 'personal-' + service.name })).status, 200);
  service.revoke = () => grant('revoke');
}

function provider(t, protocol, services, rejectSummary) {
  const http = globalThis.fetch;
  const checks = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (!String(url).startsWith(base + '/')) return http(url, options);
    const body = JSON.parse(options.body);
    const messages = body.messages ?? body.input;
    const names = (body.tools ?? []).map(tool => (tool.function ?? tool).name);
    const send = (text, calls) => packet(protocol, text, calls, { stream: Boolean(body.stream) });
    assert.ok(services.every(service => !names.includes(service.change)));
    assert.doesNotMatch(options.body, /personal-Iris|personal-Atlas|service-only/u);
    if (names.includes(taskPlanName)) return send('', [emitCall(services[0].lookup, {})]);
    if (names.includes(changeProposalName)) {
      const outputs = messages.filter(item => item.role === 'tool' || item.type === 'function_call_output')
        .map(item => JSON.parse(item.output ?? item.content));
      if (outputs.length === 1) return send('', [emitCall(services[1].lookup, services[1].selector ?? {})]);
      const operations = services.map(service => ({ capability: service.change, arguments: service.args, request: service.request,
        sources: [outputs.find(output => output.tool === service.lookup).evidenceId] }));
      if (services[1].direct) operations[1].sources.push(...operations[0].sources);
      return send('', [emitCall(changeProposalName, { operations })]);
    }
    const data = JSON.parse(messages.at(-1).content);
    if (data.phase === 'select') return send('{}');
    if (data.executionRequest) {
      assert.equal(data.executionRequest, question);
      return send('EXECUTE');
    }
    if (data.completionGoal) {
      checks.push(data.completionGoal);
      if (rejectSummary === 'malformed coverage') return send('{"policy":"pass","items":');
      if (services[0].enhanced) return send(JSON.stringify({ policy: 'pass', items: data.inventory.map(item => ({ ...item, status: 'unknown' })) }));
      const items = data.inventory.map((item, index) => {
        const proof = data.receipts.find(row => row.step === item.step);
        assert.equal(proof.settledAction, true);
        assert.equal(proof.data.sequence, 1);
        const scope = index ? { statusOnly: true, path: [], quote: services[1].receipt } : { path: ['confirmation'], quote: proof.data.confirmation };
        return { ...item, proof: proof.id, args: proof.args, status: 'verified', ...scope };
      });
      return send(JSON.stringify({ policy: 'pass', items }));
    }
    if (data.reasons) {
      assert.equal(data.reasons[0].reason, '请删除回执没有证明的结论。');
      return send('未核实的附加主张');
    }
    if (data.draft) {
      if (services[0].enhanced && data.completionScope) return send(deliveryPacket(data, 'UNSUPPORTED_TOOL_CLAIM'));
      // Malformed generation coverage cannot be rescued by the delivery verdict.
      if (rejectSummary === 'malformed coverage') return send(deliveryPacket(data));
      if (rejectSummary && rejectSummary !== 'pending' && data.taskExecution) {
        return send(rejectSummary === 'UNSUPPORTED_TOOL_CLAIM' ? deliveryPacket(data, rejectSummary) : rejectSummary);
      }
      return send(deliveryPacket(data));
    }
    assert.deepEqual(data.taskExecution.map(step => step.status), Array(4).fill('completed'));
    return send(rejectSummary && rejectSummary !== 'pending' ? '未核实的附加主张' : services.map(service => service.receipt).join('，'));
  });
  return checks;
}

async function linkedRefresh(t, protocol, mode) {
  const a = await upstream(t, { ...examples[0], enhanced: true,
    result: { ray: 'UV-63', epoch: 5, crossing: 'door-E', tilt: 18, extra: 'unchanged' },
    args: { ...examples[0].args, previous: 5 }, fields: { ...examples[0].fields, previous: { type: 'integer' } } });
  const b = await upstream(t, { ...examples[1], inputSchema: schema({ entry: { type: 'string' } }), selector: { entry: 'door-E' } });
  const previous = process.env.ROBOT_MCP_TRUSTED_ENDPOINTS;
  a.oauth = mode.startsWith('rotate');
  process.env.ROBOT_MCP_TRUSTED_ENDPOINTS = JSON.stringify([a.endpoint, b.endpoint, a.endpoint + '/token', a.endpoint + '/authorize']);
  t.after(() => {
    if (previous === undefined) delete process.env.ROBOT_MCP_TRUSTED_ENDPOINTS;
    else process.env.ROBOT_MCP_TRUSTED_ENDPOINTS = previous;
  });
  const web = await adminFixture(t, undefined, { id: 'synthetic', base, protocol, model: 'scripted' });
  for (const service of [a, b]) await connect(web, service);
  provider(t, protocol, [a, b]);
  const send = async (path, body) => {
    const response = await web.request(path, { method: 'POST', cookie: web.user, headers: { accept: 'application/x-ndjson; progress=1' }, body });
    return (await Array.fromAsync(frames(response))).at(-1);
  };
  a.mode = mode;
  b.direct = mode === 'direct';
  const valid = mode === 'valid' || mode === 'flat' || mode === 'rotate';
  const first = await send('/api/chat', { lifecycle: 'durable', mode: 'model', requestId: randomUUID(), question });
  const progress = await send(endpoint(first.action), decide(first.action));
  assert.equal(progress.type, 'done', JSON.stringify(progress));
  assert.deepEqual(progress.action.arguments, b.args);
  if (mode === 'drift') a.result.extra = 'unrelated';
  if (mode === 'downstream') b.result.stamp = 'new';
  const approval = decide(progress.action);
  if (a.oauth) afterReservation(t, web, progress.action, async () => {
    await a.expire();
    if (mode === 'rotate-graph') await web.pool.query(`UPDATE web_tasks SET graph=graph || '{"changed":true}'`);
    if (mode === 'rotate-proof') await web.pool.query(`UPDATE web_task_attempts SET receipt=receipt-'snapshot' WHERE identity->>'capability'=$1`, [a.lookup]);
  });
  const done = await send(endpoint(progress.action), approval);
  if (a.oauth) assert.equal(a.renewed, true);
  assert.equal(done.type, valid ? 'done' : 'error', JSON.stringify(done));
  if (valid) {
    assert.match(done.answer, /第 1 项.*回执已确认/u);
    assert.doesNotMatch(done.answer, /Calibration recorded/u);
    assert.equal((await web.post(endpoint(progress.action), approval, web.user)).status, 409);
  } else if (mode.startsWith('flat')) assert.equal(done.code, 'WEB_ACTION_STALE');
  assert.deepEqual(a.writes, [a.args]);
  assert.deepEqual(b.writes, valid ? [b.args] : []);
}

// The suite schedules files in isolated workers. Keep fetch and endpoint
// overrides serial within each worker and give every case its own fixture.
export function registerLinkedRefresh(modes) {
  for (const protocol of ['chat', 'responses']) for (const mode of modes) {
    test(protocol + ' authenticated linked refresh keeps both original approvals and never replays ' + mode, t => linkedRefresh(t, protocol, mode));
  }
}

function registerChangeScenario(protocol, rejectSummary) {
  const title = rejectSummary ? ' stores only a verified receipt after ' + rejectSummary
    : ' authenticated Web binds two live MCP sources and obtains separate decisions';
  test(protocol + title, async t => {
    const services = await Promise.all(examples.map(sample => upstream(t, sample)));
    const previous = process.env.ROBOT_MCP_TRUSTED_ENDPOINTS;
    process.env.ROBOT_MCP_TRUSTED_ENDPOINTS = JSON.stringify(services.map(service => service.endpoint));
    t.after(() => {
      if (previous === undefined) delete process.env.ROBOT_MCP_TRUSTED_ENDPOINTS;
      else process.env.ROBOT_MCP_TRUSTED_ENDPOINTS = previous;
    });
    const web = await adminFixture(t, undefined, { id: 'synthetic', base, protocol, model: 'scripted' });
    for (const service of services) await connect(web, service);
    const checks = provider(t, protocol, services, rejectSummary);
    const send = async (path, body) => {
      const response = await web.request(path, { method: 'POST', cookie: web.user, headers: { accept: 'application/x-ndjson; progress=1' }, body });
      return (await Array.fromAsync(frames(response))).at(-1);
    };
    const references = /确认单 [A-R]{8}-\d+/gu;
    let firstReference;
    const start = async () => {
      const result = await send('/api/chat', { lifecycle: 'durable', mode: 'model', requestId: randomUUID(), question });
      assert.equal(result.type, 'done', JSON.stringify(result));
      [firstReference] = result.answer.match(references);
      assert.deepEqual(result.action.arguments, services[0].args);
      return result.action;
    };
    const writes = () => services.map(service => service.writes);
    const reads = () => services.map(service => service.reads);
    const [a, b] = services;
    const decline = await start();
    assert.equal((await web.post(endpoint(decline), decide(decline, 'decline'), web.user)).status, 200);
    const stale = await start();
    a.result.epoch++;
    assert.equal((await send(endpoint(stale), decide(stale))).type, 'error');
    assert.deepEqual(writes(), [[], []]);
    const first = await start();
    assert.equal((await web.post(endpoint(first), decide(first), web.admin)).status, 404);
    assert.deepEqual(reads(), [4, 3]);
    const progress = await send(endpoint(first), decide(first));
    const second = progress.action;
    const [prior, current] = progress.answer.match(references);
    assert.equal(prior, firstReference);
    assert.notEqual(prior, current);
    assert.match(progress.answer, /第 1 项.*尚无可核实的完成回执/u);
    assert.match(progress.answer, /第 2 项尚未执行/u);
    assert.doesNotMatch(progress.answer, /UV-63|671|已调整|已启用|mcp_/u);
    assert.deepEqual(second.arguments, b.args);
    assert.deepEqual(writes(), [[a.args], []]);
    assert.equal((await web.post(endpoint(first), decide(first), web.user)).status, 409);
    b.pending = rejectSummary === 'pending';
    const decision = decide(second);
    const done = await send(endpoint(second), decision);
    assert.equal(done.type, 'done', JSON.stringify(done));
    assert.deepEqual(done.answer.match(references), [prior, current]);
    assert.deepEqual(checks, [question]);
    assert.match(done.answer, /工具调用.*收到响应.*2 项操作.*实际处理结果未能核实.*操作记录.*避免重复提交/u);
    assert.match(done.answer, /第 1 项.*Iris.*shift_lens.*确认的 2 项参数.*尚无可核实的完成回执/u);
    assert.match(done.answer, /第 2 项.*Atlas.*arm_gate.*确认的 2 项参数.*尚无可核实的完成回执/u);
    assert.doesNotMatch(done.answer, /未核实的附加主张|INVALID AUDIT OUTPUT|UNSUPPORTED_TOOL_CLAIM|UV-63|671|mcp_|全部完成|重试|已调整|已启用/u);
    if (b.pending) assert.equal(b.result.changed, undefined);
    const path = '/api/chat/requests/' + decision.eventId;
    const { request } = await (await web.request(path, { cookie: web.user })).json();
    assert.deepEqual([request.status, request.answer], ['completed', done.answer]);
    assert.equal((await web.post(endpoint(second), decision, web.user)).status, 409);
    assert.deepEqual(reads(), [5, 4]);
    assert.deepEqual(writes(), [[a.args], [b.args]]);
    for (const [i, service] of services.entries()) service.result = structuredClone(examples[i].result);
    const revoked = await start();
    assert.equal((await b.revoke()).status, 200);
    assert.equal((await web.post(endpoint(revoked), decide(revoked), web.user)).status, 409);
    assert.deepEqual(writes(), [[a.args], [b.args]]);
  });
}

export function registerTaskChanges(protocol) {
  for (const scenario of [false, 'UNSUPPORTED_TOOL_CLAIM', 'INVALID AUDIT OUTPUT', 'malformed coverage', 'pending']) {
    registerChangeScenario(protocol, scenario);
  }
}

export { upstream, connect, endpoint, decide };

if (import.meta.main) registerTaskChanges('chat');
