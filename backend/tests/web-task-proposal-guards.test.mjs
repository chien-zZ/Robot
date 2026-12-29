import assert from 'node:assert/strict';
import test from 'node:test';
import { createModelTurn } from '../reply.mjs';
import { changeProposalName } from '../task-plan.mjs';
import { toolSuccess } from '../tool-result.mjs';
import { continueTask } from '../web-task-continuation.mjs';
import { fixture, packet } from './knowledge-handoff-fixture.mjs';
import { emitCall, empty } from './web-completion-fixture.mjs';

const goal = '先核对两个来源，再分别提交选中的两条记录。';
const input = { ...empty, properties: { key: { type: 'string' } }, required: ['key'] };
const define = (name, parameters) => ({ type: 'function', name, parameters, description: name, strict: false });

test('interrupted observed tasks cannot re-enter execution even with stale pending data', async () => {
  const graph = { observed: ['r1'], plan: { missing: [] } };
  const task = { id: 'old', version: 1, inputs: {}, goal, graph };
  const command = { id: task.id, reference: '继续', action: 'resume', values: [] };
  for (const state of ['running', 'paused']) {
    const options = { onTaskPlan() {}, tasks: { claim: assert.fail } };
    const text = await continueTask({ arguments: JSON.stringify(command) }, options, [{ ...task, state }], '继续', assert.fail, assert.fail);
    assert.match(text, /重新发起/u);
  }
});

function scenario(t, protocol) {
  const calls = [], writes = [], cards = [], attempts = new Map();
  const records = [{ pointer: 'S-101' }, { tag: 'K-102' }, { route: 'K-103' }, { unrelated: 800 }];
  const tools = records.map((row, i) => ({
    definition: define('lookup_' + i, i === 1 ? input : empty), taskRevision: 1, effect: 'read', available: () => true,
    run() {
      calls.push(i);
      return toolSuccess('lookup_' + i, row);
    },
  }));
  tools.push({ definition: define('publish', input), taskRevision: 1, effect: 'staged_write', available: () => true,
    authorization: { resolve: assert.fail }, run(args) {
      writes.push(args.key);
      if (writes.length === 1) records[0].pointer = 'updated';
      return toolSuccess('publish', args);
    } });
  const checkpoint = { attempts, reserve: (id, identity) => attempts.set(id, { identity }),
    settle(id, receipt) { attempts.get(id).receipt = structuredClone(receipt); return true; },
    propose(step, offer, args, identity) { cards.push({ step, args, identity }); },
    reserveAction(step, offer, args, identity) {
      assert.deepEqual({ step, args, identity }, cards.at(-1));
      assert.ok(!attempts.has(step.id));
      attempts.set(step.id, { identity: { ...identity, actionId: step.id } });
      return { id: step.id };
    } };
  let graph;
  const model = fixture(t, protocol, undefined, (body, index) => {
    const send = (text, calls) => packet(protocol, text, calls, { stream: Boolean(body.stream) });
    if (!index) return send('', [0, 2, 3].map(i => emitCall('lookup_' + i, {})));
    if (index === 1) return send('', [emitCall('lookup_1', { key: 'S-101' })]);
    if (index === 2) return send('', [emitCall(changeProposalName, { operations: [
      { capability: 'publish', sources: ['r4'], arguments: { key: 'K-102' } },
      { capability: 'publish', sources: ['r2'], arguments: { key: 'K-103' } },
    ] })]);
    if (index === 3) {
      const { completionScope } = JSON.parse(model.messages(body).at(-2).content);
      assert.equal(completionScope.queries.r1.retained, true);
      assert.equal(completionScope.queries.r3.retained, false);
      assert.deepEqual(completionScope.observed.r3, records[3]);
      return send('EXECUTE');
    }
    return send('两次提交均已收到回执。');
  });
  const run = () => {
    const turn = createModelTurn();
    const active = () => ({ graph, checkpoint, goal, inputs: {}, signal: turn.signal, deadline: turn.deadline });
    const tasks = { actions: true, pending: () => [], open(value) { graph = structuredClone(value); return active(); },
      adopt: () => ({ ...active(), approvedStep: cards.at(-1).step.id }) };
    return model.answer(goal, [], undefined, { webSearch: true, tasks, actionDecision: Boolean(graph), signal: turn.signal,
      turn: {}, onTaskPlan() {}, localToolRegistrations: tools });
  };
  return { run, calls, writes, cards, attempts };
}

for (const protocol of ['chat', 'responses']) test(protocol + ' selection refresh stays local to the approved operation', async t => {
  const f = scenario(t, protocol);
  await f.run();
  assert.deepEqual(f.cards.map(card => card.args.key), ['K-102']);
  assert.deepEqual([...f.attempts.keys()].sort(), ['r1', 'r2', 'r4']);
  assert.deepEqual(f.writes, []);
  f.calls.length = 0;
  await f.run();
  assert.deepEqual(f.calls, [0, 1]);
  assert.deepEqual(f.writes, ['K-102']);
  assert.deepEqual(f.cards.map(card => card.args.key), ['K-102', 'K-103']);
  f.calls.length = 0;
  await f.run();
  assert.deepEqual(f.calls, [2]);
  assert.deepEqual(f.writes, ['K-102', 'K-103']);
});
