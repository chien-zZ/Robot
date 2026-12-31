import assert from 'node:assert/strict';
import test from 'node:test';
import { describeAccess, readDenial } from '../mcp-outcome.mjs';
import { modelBudget } from '../model-budget.mjs';
import { reviewReply } from '../reply-review.mjs';
import { reviewSession } from '../review-session.mjs';
import { toolFailure, toolSuccess } from '../tool-result.mjs';
import { completionReview } from '../web-completion.mjs';
import { completionLedger } from '../web-completion-proof.mjs';
import { durableReview, fixture, packet } from './knowledge-handoff-fixture.mjs';
import { findings, verdictText } from './review-packets.mjs';

const session = () => reviewSession({ platform: 'web', sender: 'reader', id: 'query' }, 'window', modelBudget());
const lookup = (name, execute = assert.fail) => ({
  external: true, effect: 'read', taskRevision: 1, validate: () => true, execute,
  definition: { type: 'function', name, parameters: { type: 'object', properties: {} } },
});

for (const protocol of ['chat', 'responses']) {
  test(protocol + ' unused reads and disconnected services reach review without implying execution', async t => {
    const offers = [lookup('lookup')];
    const snapshots = new Map([['lookup', { server_id: 'other-service' }]]);
    const gaps = new Map([['private-service', 'expired']]);
    const mcp = () => ({ offers, describeAccess: () => describeAccess(offers, [], snapshots, gaps), assertDelivery() {}, close() {} });
    const answer = '本轮只能查询，未保存变更。请在原服务手动办理。';
    const model = fixture(t, protocol, undefined, (body, index) => {
      const wire = JSON.stringify(body);
      assert.doesNotMatch(wire, /private-service|other-service/u);
      assert.match(wire, /unlinked/u);
      if (!index) return packet(protocol, answer, [], { stream: Boolean(body.stream) });
      const input = JSON.parse(model.messages(body).at(-1).content);
      assert.deepEqual(input.receipts, []);
      assert.deepEqual(input.externalOutcome, { submitted: false, unlinked: ['expired'],
        reads: [{ tool: 'lookup', readOnly: true, status: 'offered' }] });
      return packet(protocol, verdictText(), [], { stream: false });
    });
    const job = durableReview(t, model.answer, { mcp });
    await job.ask('请记录设备已归还。');
    assert.equal(job.saved[0][1], answer);
    assert.equal(model.count(), 2);
  });

  for (const forged of [false, true]) test(protocol + ' mixed 401 and 403 with failed reference=' + forged, async t => {
    const calls = [];
    const offers = [401, 403].map(status => lookup('read_' + status, () => {
      calls.push(status);
      const result = toolFailure('read_' + status, 'MCP_AUTH', 'private-error');
      readDenial(result, true, status);
      return result;
    }));
    const reads = offers.map(offer => ({ tool: offer.definition.name, readOnly: true }));
    const mcp = () => ({ offers, describeAccess: () => ({ reads }), assertDelivery() {}, close() {} });
    const model = fixture(t, protocol, undefined, (body, index) => {
      const send = (text, tools) => packet(protocol, text, tools, { stream: Boolean(body.stream) });
      if (!index) return send('', reads.map(({ tool }) => ({ name: tool, id: tool, args: '{}' })));
      if (index === 1) return send('两处都查到了。');
      const input = JSON.parse(model.messages(body).at(-1).content);
      assert.deepEqual(input.receipts, []);
      assert.deepEqual(input.externalOutcome.reads.map(row => row.status).sort(), ['denied', 'expired']);
      assert.match(input.draft, /重新授权/u);
      assert.match(input.draft, /核对访问范围/u);
      assert.doesNotMatch(input.draft, /查到了|private-error/u);
      return send(verdictText('ALLOW', forged ? ['R1'] : []));
    });
    const job = durableReview(t, model.answer, { mcp });
    const run = job.ask('请分别查询两处库存。');
    if (forged) await assert.rejects(run, /审核服务暂时不可用/u);
    else await run;
    assert.equal(job.saved.length, Number(!forged));
    assert.deepEqual(calls.sort(), [401, 403]);
    assert.equal(model.count(), 3);
  });
}

test('only a change tied to the actual read-only receipt receives unsaved guidance', async t => {
  const independentReview = session();
  const goal = '核对库存，登记盘点，汇总数量';
  const ledger = completionLedger(goal);
  const offers = new Map(['stock', 'warehouse'].map(name => [name, lookup(name)]));
  independentReview.externalAccess = { reads: [{ tool: 'stock', readOnly: true }, { tool: 'warehouse', readOnly: false }] };
  ledger.add(offers.get('stock'), {}, toolSuccess('stock', { count: 7 }));
  ledger.add(offers.get('warehouse'), {}, toolSuccess('warehouse', { count: 5 }));
  const inventory = goal.split('，').map((span, i) => ({ span, criterion: span, tool: '', dependsOn: i === 2 ? [0] : [] }));
  const [read, other] = ledger.rows;
  for (const [changeRead, limited] of [[undefined, false], ['forged', false], [other.id, false], [read.id, true]]) {
    const review = completionReview({}, { offered: offers }, { signal: t.signal, independentReview }, { goal, ledger, inventory });
    const items = inventory.map((item, i) => ({ ...item, status: 'blocked', changeRead: [undefined, changeRead, read.id][i] }));
    const report = await review.recover('待核对。', { policy: 'pass', items });
    assert.equal(report.includes('未保存变更'), limited);
    assert.match(report, /前置条件未满足「核对库存」/u);
    assert.match(report, /前置条件未满足「汇总数量」/u);
  }
});

function observed(independentReview) {
  independentReview.externalAccess = { reads: [{ tool: 'lookup', readOnly: true }] };
  const callId = independentReview.bindMcp('lookup', {});
  return [{ tool: 'lookup', callId, result: toolSuccess('lookup', { label: '青瓷' }) }];
}

for (const linked of [false, true]) test('independent checklist recovery survives incidental access information, linked=' + linked, async t => {
  const independentReview = session();
  independentReview.externalAccess = { reads: [], unlinked: ['required'] };
  const mcpEvidence = linked ? observed(independentReview) : [];
  const refs = linked ? ['R1'] : [];
  const rejected = findings('INCOMPLETE_TASK', refs);
  Object.assign(rejected.findings.find(row => row.check === 'grounding'), { status: 'reject', reason: '品类有误。' });
  const answer = '品类为青瓷。还需要核对展期。';
  const completion = { material: () => ({ inventory: [] }), recover: t.mock.fn(() => answer) };
  const result = await reviewReply({ question: '核对品类和展期', draft: '白瓷。', rules: '核对事实。', independentReview, mcpEvidence, completion,
    complete(raw, rules, purpose) {
      assert.ok(JSON.parse(raw).externalOutcome);
      assert.ok(['audit', 'reaudit'].includes(purpose));
      return purpose === 'audit' ? JSON.stringify(rejected) : verdictText('ALLOW', refs);
    } });
  assert.equal(result.text, answer);
  assert.equal(completion.recover.mock.callCount(), 1);
});

test('exhausted ordinary lookup never invents an unsaved operation', async () => {
  const independentReview = session();
  const result = await reviewReply({ question: '查询展品类别', draft: '白瓷。', rules: '核对事实。', independentReview,
    mcpEvidence: observed(independentReview), complete: (_, rules, purpose) =>
      purpose === 'rewrite' ? '类别不明。' : verdictText('UNSUPPORTED_TOOL_CLAIM', ['R1']) });
  assert.equal(result.fallback, 'facts');
  assert.match(independentReview.rejectedRepairNotice, /查询结果/u);
  assert.doesNotMatch(independentReview.rejectedRepairNotice, /保存|变更|提交|办理/u);
});
