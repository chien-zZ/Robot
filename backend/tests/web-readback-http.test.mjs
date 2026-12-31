import { deliveryPacket } from './review-packets.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { changeProposalName, taskPlanName } from '../task-plan.mjs';
import { packet } from './knowledge-handoff-fixture.mjs';
import { adminFixture } from './mcp-admin-fixture.mjs';
import { frames } from './web-answer-delivery-fixture.mjs';
import { emitCall } from './web-completion-fixture.mjs';
import { upstream, connect, endpoint, decide } from './web-task-changes-http.test.mjs';

const base = 'https://configured.invalid';
const fields = { unit: { type: 'string' }, tone: { type: 'string' } };

function plan(service, goal) {
  return { mode: 'execute', goal, missing: [], steps: [
    { id: 'source', goal: '核实装置', inputs: [], dependsOn: [], criterion: '取得编号', capability: service.lookup, arguments: {} },
    { id: 'edit', goal: '调整色调', inputs: [], dependsOn: ['source'], criterion: '核对操作', capability: service.change,
      arguments: { unit: { source: 'result', ref: 'source', path: ['unit'] }, tone: { source: 'literal', value: 'amber' } } },
  ] };
}

function model(t, protocol, goal, services, scenario) {
  const http = globalThis.fetch;
  const phases = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (!String(url).startsWith(base + '/')) return http(url, options);
    const body = JSON.parse(options.body);
    const messages = body.messages ?? body.input;
    const names = (body.tools ?? []).map(tool => (tool.function ?? tool).name);
    const send = (text, calls) => packet(protocol, text, calls, { stream: Boolean(body.stream) });
    assert.doesNotMatch(options.body, /personal-|service-only/u);
    if (names.includes(taskPlanName)) {
      if (scenario === 'multiple') return send('', services.map(service => emitCall(service.lookup, {})));
      return send('', [emitCall(taskPlanName, plan(services[0], goal))]);
    }
    if (names.includes(changeProposalName)) {
      const reads = messages.filter(item => item.role === 'tool' || item.type === 'function_call_output')
        .map(item => JSON.parse(item.output ?? item.content));
      const operations = services.map(service => ({ capability: service.change, arguments: service.args,
        sources: [reads.find(item => item.tool === service.lookup).evidenceId] }));
      return send('', [emitCall(changeProposalName, { operations })]);
    }
    const data = JSON.parse(messages.at(-1).content);
    if (data.executionRequest) return send('EXECUTE');
    if (data.completionGoal) return send(JSON.stringify({ policy: 'pass', items: data.inventory.map(item => ({ ...item, status: 'unknown' })) }));
    if (data.reasons) return send('未核实的附加主张');
    if (data.draft) return send(deliveryPacket(data, data.taskExecution ? 'UNSUPPORTED_TOOL_CLAIM' : 'ALLOW'));
    if (data.taskExecution) return send('未核实的附加主张');
    assert.equal(data.goal, goal);
    assert.equal(body.tools, undefined);
    const service = services.find(item => item.change === data.write.name);
    assert.deepEqual(data.args, service.args);
    phases.push(data.phase);
    if (data.phase === 'select') {
      assert.deepEqual(data.before.map(item => item.data), [{ unit: service.args.unit, tone: 'clear' }]);
      assert.deepEqual(data.reads.map(item => item.name), [service.lookup]);
      if (scenario === 'unknown') return send('{}');
      return send(JSON.stringify({ read: 0, args: {}, subject: data.args.unit, test: ['tone'], expect: 'amber' }));
    }
    assert.equal(data.phase, 'assess');
    assert.equal(data.before, undefined);
    assert.equal(data.returned, undefined);
    assert.deepEqual(data.fresh, service.result);
    if (scenario === 'revoked') assert.equal((await service.revoke()).status, 200);
    const value = data.fresh.tone;
    const state = value === 'queued' ? 'pending' : value === 'rejected' ? 'failed' : 'satisfied';
    return send(JSON.stringify({ state, witness: 'tone', ...(state === 'pending' && { again: true }) }));
  });
  return phases;
}

async function fixture(t, protocol, scenario) {
  const services = [];
  for (const unit of scenario === 'multiple' ? ['U-71', 'U-92'] : ['U-71']) {
    const service = await upstream(t, { name: unit, read: 'inspect_unit', write: 'change_tone', fields,
      result: { unit, tone: 'clear' }, args: { unit, tone: 'amber' } });
    if (scenario === 'lossySource') service.result.tone = 'cl\u200bear';
    service.onWrite = () => {
      service.result.tone = ['transition', 'one'].includes(scenario) ? 'queued' : unit === 'U-92' ? 'rejected' : 'amber';
      if (scenario === 'lossyWrite') return { accepted: true, reference: 'A-\u200b71' };
      if (scenario === 'lossySuccess') service.result.tone = 'amb\u200ber';
      if (scenario === 'lossyFailure') service.result.tone = 'reje\u200bcted';
      return { accepted: true };
    };
    service.onRead = () => {
      if (service.reads === 4) service.result.tone = 'amber';
    };
    services.push(service);
  }
  const previous = process.env.ROBOT_MCP_TRUSTED_ENDPOINTS;
  process.env.ROBOT_MCP_TRUSTED_ENDPOINTS = JSON.stringify(services.map(service => service.endpoint));
  t.after(() => {
    if (previous === undefined) delete process.env.ROBOT_MCP_TRUSTED_ENDPOINTS;
    else process.env.ROBOT_MCP_TRUSTED_ENDPOINTS = previous;
  });
  const web = await adminFixture(t, undefined, { id: 'synthetic', base, protocol, model: 'scripted' });
  for (const service of services) await connect(web, service);
  const question = '请核实装置 ' + services.map(service => service.args.unit).join(' 和 ') + '，并将色调调到 amber。';
  const phases = model(t, protocol, question, services, scenario);
  const send = async (path, body) => {
    const response = await web.request(path, { method: 'POST', cookie: web.user, headers: { accept: 'application/x-ndjson; progress=1' }, body });
    return (await Array.fromAsync(frames(response))).at(-1);
  };
  const first = await send('/api/chat', { lifecycle: 'durable', mode: 'model', requestId: randomUUID(), question });
  assert.equal(first.type, 'done', JSON.stringify(first));
  assert.deepEqual(phases, []);
  if (['zero', 'one'].includes(scenario)) {
    const { revision, mode, text } = await web.store.model();
    await web.store.configure({ revision, mode, text, agentPolicy: { toolBatches: scenario === 'zero' ? 2 : 3 } }, true);
  }
  return { web, services, phases, send, action: first.action };
}

const limited = ['lossySource', 'lossyWrite', 'lossySuccess', 'lossyFailure', 'zero', 'one', 'unknown'];
for (const protocol of ['chat', 'responses']) for (const scenario of limited) {
  test(protocol + ' approved operation with limited proof ' + scenario, async t => {
    const { web, services: [service], phases, send, action } = await fixture(t, protocol, scenario);
    const decision = decide(action);
    const done = await send(endpoint(action), decision);
    assert.equal(done.type, 'done', JSON.stringify(done));
    const lossyQuery = ['lossySuccess', 'lossyFailure'].includes(scenario);
    assert.deepEqual(phases, scenario === 'one' ? ['select', 'assess'] : lossyQuery || scenario === 'unknown' ? ['select'] : []);
    assert.equal(service.reads, lossyQuery || scenario === 'one' ? 3 : 2);
    assert.deepEqual(service.writes, [service.args]);
    const status = scenario === 'one' ? /复查时仍在处理中/gu :
      lossyQuery || scenario === 'zero' ? /暂时无法查询处理结果/gu : /尚无可核实的完成回执/gu;
    assert.equal(done.answer.match(status)?.length, 1, done.answer);
    assert.doesNotMatch(done.answer, /观察到符合要求|处理失败|未核实的附加主张|amber|rejected|queued/u);
    const path = '/api/chat/history?lifecycle=durable&threadId=' + action.threadId;
    const history = await (await web.request(path, { cookie: web.user })).json();
    assert.equal(history.requests.find(item => item.id === decision.eventId).answer, done.answer);
  });
}

for (const protocol of ['chat', 'responses']) for (const scenario of ['transition', 'multiple', 'revoked']) {
  test(protocol + ' authenticated approval readback ' + scenario, async t => {
    const { web, services, phases, send, action } = await fixture(t, protocol, scenario);
    let current = action;
    for (const [index, service] of services.entries()) {
      assert.deepEqual(current.arguments, service.args);
      assert.deepEqual(service.writes, []);
      const decision = decide(current);
      const done = await send(endpoint(current), decision);
      assert.deepEqual(service.writes, [service.args]);
      assert.equal(service.reads, scenario === 'transition' ? 4 : 3);
      assert.equal(service.result.tone, index ? 'rejected' : 'amber');
      assert.equal((await web.post(endpoint(current), decision, web.user)).status, 409);
      if (scenario === 'revoked') {
        assert.equal(done.type, 'error');
        assert.equal(done.answer, undefined);
        return;
      }
      assert.equal(done.type, 'done', JSON.stringify(done));
      assert.match(done.answer, /第 1 项.*已观察到符合要求的状态.*无法据此确定/u);
      if (index) assert.match(done.answer, /第 2 项.*处理失败/u);
      if (index + 1 < services.length) assert.match(done.answer, /第 2 项尚未执行/u);
      assert.doesNotMatch(done.answer, /仍在处理中|回执已确认|未核实的附加主张|amber|rejected|queued/u);
      const path = '/api/chat/history?lifecycle=durable&threadId=' + action.threadId;
      const history = await (await web.request(path, { cookie: web.user })).json();
      assert.equal(history.requests.find(item => item.id === decision.eventId).answer, done.answer);
      current = done.action;
    }
    assert.deepEqual(phases, scenario === 'transition' ? ['select', 'assess', 'assess'] : ['select', 'assess', 'select', 'assess']);
    assert.deepEqual(services.map(item => item.writes), services.map(item => [item.args]));
    const { rows } = await web.pool.query("SELECT receipt FROM web_task_attempts WHERE step_id LIKE '%:verify:%' ORDER BY version,step_id");
    assert.deepEqual(rows.map(row => row.receipt.state), scenario === 'transition' ? [undefined, 'satisfied'] : ['satisfied', 'failed']);
    assert.doesNotMatch(JSON.stringify(rows), /U-71|U-92|amber|rejected|queued/u);
  });
}
