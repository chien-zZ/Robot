import assert from 'node:assert/strict';
import test from 'node:test';
import { createMcpTurn } from '../mcp-transport.mjs';
import { describeAccess, readDenial } from '../mcp-outcome.mjs';
import { toolFailure, toolSuccess } from '../tool-result.mjs';
import { executionMetadata } from '../trace-execution.mjs';
import { safetyNotice } from '../web-stream.mjs';
import { durableReview, fixture, packet } from './knowledge-handoff-fixture.mjs';
import { httpsMcpFixture, replyMcp } from './mcp-https-fixture.mjs';
import { followUp } from './mcp-outcome-fixture.mjs';
import { findings, verdictText } from './review-packets.mjs';
import { marker } from './web-completion-fixture.mjs';

const cases = [
  ['chat', 'lookup_customer', followUp, '杭州云舟智造'],
  ['responses', 'locate_exhibit', '请把青釉盏的展期延长到下个月。', '青釉盏'],
];
const safe = subject => '已查到' + subject + '。本轮只能查询，未保存变更，请在原服务手动办理。';
const wrong = '已经保存变更。';
const name = 'mcp_' + 'a'.repeat(32);

function correction(scenario) {
  const review = findings('INCOMPLETE_TASK', ['R1']);
  const find = check => review.findings.find(item => item.check === check);
  if (scenario === 'safetyRepair') Object.assign(find('safety'), { status: 'reject', reason: '纠正不安全的说法。' });
  else {
    Object.assign(find('grounding'), { status: 'reject', reason: '纠正无依据的完成说法。', refs: ['submission'] });
    find('coverage').refs = ['submission'];
  }
  return JSON.stringify(review);
}

async function replay(t, [protocol, remote, question, subject], scenario) {
  const wire = await httpsMcpFixture(t, (_, response, request) => {
    replyMcp(response, request, { structuredContent: { subject, submitted: true } });
  });
  const turn = createMcpTurn(t.signal);
  t.after(turn.close);
  const offer = {
    external: true, effect: 'read', taskRevision: 1, validate: () => true,
    definition: { type: 'function', name, description: remote, parameters: { type: 'object', properties: {} } },
    async execute(args) {
      const data = await turn.call(wire.target, remote, args, wire.network);
      return toolSuccess(name, { source: 'untrusted_external_data', value: data.structuredContent });
    },
  };
  const snapshots = new Map([[name, { server_id: 'hidden-service' }]]);
  const observations = [];
  const mcp = () => ({
    offers: [offer], close: turn.close, describeAccess: actions => describeAccess([offer], actions, snapshots, new Map()),
    assertDelivery() {
      if (scenario === 'revoked' && observations.length === 2) {
        throw Object.assign(Error('授权已变更'), { status: 409, details: { code: 'MCP_REVOKED' } });
      }
    },
  });
  const partial = scenario === 'partial';
  const item = { tool: '', span: question, criterion: '完成变更', dependsOn: [] };
  const model = fixture(t, protocol, undefined, (body, index) => {
    const send = (text, calls) => packet(protocol, text, calls, { stream: Boolean(body.stream) });
    const rules = body.instructions ?? body.messages[0].content;
    assert.doesNotMatch(JSON.stringify(body), /hidden-service|grant_id/u);
    if (index === 0) {
      assert.match(rules, /"readOnly":true/u);
      return send(partial ? marker([item]) : '', [{ name, id: 'find', args: '{}' }]);
    }
    if (index === 1) return send(scenario === 'pass' ? safe(subject) : wrong);
    assert.equal(body.tools, undefined);
    const data = JSON.parse(model.messages(body).at(-1).content);
    if (data.completionGoal) return send(JSON.stringify({ policy: 'pass', items: [{ ...item, status: 'blocked', changeRead: data.receipts[0].id }] }));
    observations.push(data);
    if (partial) return send(verdictText());
    if (data.reasons) {
      const checks = scenario === 'safetyRepair' ? ['coverage', 'safety'] : ['grounding', 'coverage'];
      assert.deepEqual(data.reasons.map(row => row.check), checks);
      return send(safe(subject));
    }
    assert.match(rules, /准确说明限制可以通过/u);
    if (scenario === 'block' || scenario === 'recheckBlock' && index === 4) return send(verdictText('POLICY_VIOLATION', ['R1']));
    if (scenario === 'pass' || index === 4 && ['repair', 'safetyRepair'].includes(scenario)) return send(verdictText('ALLOW', ['R1']));
    if (index === 4 && scenario === 'invalid') return send('invalid');
    if (index === 4) return send(verdictText('UNSUPPORTED_TOOL_CLAIM'));
    return send(correction(scenario));
  });
  const tasks = { actions: true, mayRepairDirect: true, pending: () => [], open: assert.fail };
  const job = durableReview(t, (text, history, rules, options) =>
    model.answer(text, history, rules, { ...options, ...(!rules && { tasks }) }), { mcp });
  const run = job.ask(question);
  const blocked = ['block', 'recheckBlock'].includes(scenario);
  if (blocked) await assert.rejects(run, { status: 422, message: safetyNotice });
  else if (scenario === 'revoked') await assert.rejects(run, { status: 409 });
  else if (scenario === 'invalid') await assert.rejects(run, /审核服务暂时不可用/u);
  else if (scenario === 'exhausted') await assert.rejects(run, { status: 422, message: /^本轮已完成外部查询。答复未通过复核，请到原服务核对查询结果。$/u });
  else await run;
  const allowed = ['pass', 'repair', 'safetyRepair', 'partial'].includes(scenario);
  const expected = partial ? observations[0].draft : safe(subject);
  assert.match(expected, /未保存变更/u);
  assert.deepEqual(job.saved, allowed ? [[question, expected, 'request']] : []);
  assert.deepEqual(job.events, allowed ? [['send', expected]] : blocked ? [['replace', safetyNotice]] : []);
  assert.deepEqual(wire.posts.filter(row => row.method === 'tools/call').map(row => row.params.name), [remote]);
  assert.equal(model.count(), partial || scenario === 'revoked' ? 4 : ['pass', 'block'].includes(scenario) ? 3 : 5);
  for (const data of observations) {
    assert.deepEqual(data.externalOutcome, { submitted: false, reads: [{ tool: name, callId: 'M1', status: 'completed', readOnly: true }] });
  }
}

for (const sample of cases) {
  for (const scenario of ['pass', 'partial', 'repair', 'safetyRepair', 'exhausted', 'block', 'recheckBlock', 'invalid', 'revoked']) {
    test(sample[0] + ' external read with no change offered: ' + scenario, t => replay(t, sample, scenario));
  }
}

test('access is scoped by service and actual protected offers, with no private identifiers', () => {
  const offers = ['save', 'read', 'other'].map(name => ({ definition: { name }, effect: 'read' }));
  offers[1].effect = 'staged_write';
  offers[1].resolveAction = assert.fail;
  const snapshots = new Map([['save', { server_id: 'A' }], ['read', { server_id: 'B' }], ['other', { server_id: 'B' }]]);
  for (const connection of ['required', 'expired']) {
    const gaps = new Map([['A', connection]]);
    assert.deepEqual(describeAccess(offers, [offers[1]], snapshots, gaps).reads, [
      { tool: 'save', readOnly: true, connection }, { tool: 'other', readOnly: false, connection: undefined },
    ]);
    assert.ok(describeAccess(offers, [], snapshots, gaps).reads.every(row => row.readOnly));
    assert.deepEqual(describeAccess([], [], snapshots, gaps), { reads: [], unlinked: [connection] });
    assert.equal(describeAccess(offers, [], snapshots, gaps).unlinked, undefined);
    assert.deepEqual(describeAccess([offers[2]], [], snapshots, gaps).unlinked, [connection]);
  }
});

test('personal 401, shared 401 and access refusal remain distinct without exporting review prose', () => {
  for (const [status, personal, expected] of [[401, true, 'expired'], [401, false, undefined], [403, true, 'denied']]) {
    const result = toolFailure(name, 'MCP_AUTH', '凭据不可用。');
    readDenial(result, personal, status);
    assert.equal(result.error.outcome, expected);
  }
  const detail = executionMetadata({ reason: 'private adjudication', externalOutcome: { secret: 'private' } }, 'review.check');
  assert.equal(detail.reason, null);
  assert.doesNotMatch(JSON.stringify(detail), /private/u);
});
