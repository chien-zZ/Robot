import assert from 'node:assert/strict';
import test from 'node:test';
import { timeToolName } from '../assistant-tools.mjs';
import { createModelTurn } from '../reply.mjs';
import { changeProposalName } from '../task-plan.mjs';
import { toolSuccess } from '../tool-result.mjs';
import { webCalendar } from '../web-calendar.mjs';
import { fixture, packet } from './knowledge-handoff-fixture.mjs';
import { empty, emitCall } from './web-completion-fixture.mjs';

const start = Date.parse('2031-02-12T15:59:30Z');
const fields = properties => ({ ...empty, properties, required: Object.keys(properties) });
const string = { type: 'string' };
const definition = (name, parameters = empty) => ({ type: 'function', name, parameters, description: name, strict: false });
const lookup = 'lookup_arc', target = 'read_beam', update = 'set_phase';
const goal = '请定位装置，核对编号，安排明天的检测。';

function checkpointFor(cards, writes) {
  const attempts = new Map();
  return {
    attempts,
    reserve: (id, identity) => attempts.set(id, { identity }),
    settle(id, receipt) {
      attempts.get(id).receipt = structuredClone(receipt);
      return true;
    },
    propose(step, offer, args, identity) {
      cards.push(structuredClone({ step, args, identity }));
    },
    reserveAction(step, offer, args, identity) {
      const consent = cards.at(-1);
      assert.deepEqual([step.id, args, identity], [consent.step.id, consent.args, consent.identity]);
      assert.equal(writes.length, cards.length - 1);
      assert.ok(!attempts.has(step.id));
      attempts.set(step.id, { identity: { ...identity, actionId: step.id } });
      return { id: step.id };
    },
  };
}

function scenario(t, protocol, mode) {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const noClock = ['noClock', 'readDate', 'omitted', 'count'].includes(mode);
  const question = noClock ? '今天核对，' + goal : mode === 'conditional' ? goal + '必须在十分钟内完成，超时取消。'
    : mode === 'minute' ? goal + '要求当前时间为 23:59。' : goal;
  const day = webCalendar(question).relativeDates.at(-1).date;
  const cards = [], writes = [], calls = [];
  const checkpoint = checkpointFor(cards, writes);
  const source = mode === 'count' ? { total: 2, rows: [{ item: 87 }, { item: 12 }] }
    : { next: 'A-91', trail: [{ item: 87 }, { item: 12 }] };
  const registrations = [
    { definition: definition(lookup), effect: 'read', taskRevision: 2, available: () => true,
      run() { calls.push(lookup); return toolSuccess(lookup, source); } },
    { definition: definition(target, fields({ ref: mode === 'count' ? { type: 'integer' } : string })),
      effect: 'read', taskRevision: 4, available: () => true,
      run() { calls.push(target); return toolSuccess(target, { serial: 'T-509', ...(mode === 'readDate' && { nextDay: day }) }); } },
    { definition: definition(update, fields({ beam: string, due: string, ...(['timestamp', 'minute'].includes(mode) && { sample: string }) })),
      effect: 'staged_write', taskRevision: 5, available: () => true, authorization: { resolve: assert.fail },
      run(args) { writes.push(args); return toolSuccess(update, { posted: args.due }); } },
  ];
  const remote = { definition: definition('remote_probe'), external: true, effect: 'read', taskRevision: 2, managesAttempts: true,
    validate: () => true, authorizeReuse() {}, execute(args, context) {
      context.onAdmission('dispatched');
      return toolSuccess('remote_probe', { timeZone: 'Asia/Shanghai', dateTime: new Date().toISOString() });
    } };
  let graph;
  const model = fixture(t, protocol, undefined, (body, index) => {
    const send = (text, tools = []) => packet(protocol, text, tools, { stream: Boolean(body.stream) });
    if (!index && noClock) return send('', [emitCall(lookup, {})]);
    if (!index) return send('', [emitCall(lookup, {}), emitCall(mode === 'remote' ? 'remote_probe' : timeToolName,
      mode === 'zone' ? { timeZone: 'UTC' } : {})]);
    if (index === 1) return send('', [emitCall(target, { ref: mode === 'count' ? 2 : mode === 'unlinked' ? 'A-00' : 'A-91' })]);
    const messages = model.messages(body);
    if (index === 2) {
      const records = messages.filter(item => item.role === 'tool' || item.type === 'function_call_output');
      const clock = JSON.parse(records[1].output ?? records[1].content);
      const args = { beam: 'T-509', due: day, ...(mode === 'timestamp' && { sample: clock.data.dateTime }) };
      if (mode === 'minute') args.sample = '23:59';
      const operations = [{ capability: update, sources: ['r1', 'r2', 'r3'], arguments: args }];
      if (noClock) operations[0].sources = ['r2'];
      if (mode === 'partial') operations.unshift({ capability: update, sources: ['r1', 'r3'], arguments: { ...args, due: '检测' } });
      return send('', [emitCall(changeProposalName, { operations })]);
    }
    if (index === 3) {
      const { completionScope } = JSON.parse(messages.at(-2).content);
      if (noClock) {
        assert.deepEqual(completionScope.observed.r1, source);
        assert.deepEqual(completionScope.queries.r2.origins.ref, { source: 'result', ref: 'r1', path: ['next'] });
        assert.equal(completionScope.calendarDays, undefined);
        return send(mode === 'readDate' ? 'EXECUTE' : 'EXECUTE_GROUNDED');
      }
      if (['remote', 'zone', 'timestamp', 'minute'].includes(mode)) {
        assert.equal(completionScope.calendarDays, undefined);
        return send('EXECUTE_GROUNDED');
      }
      assert.deepEqual(completionScope.calendarDays, { r2: { timeZone: 'Asia/Shanghai', currentDate: '2031-02-12' } });
      return send(mode === 'conditional' ? 'DENY' : mode === 'uncertain' ? 'EXECUTE_GROUNDED' : 'EXECUTE_DATE_ONLY');
    }
    return send('已安排检测。');
  });
  const run = (actionDecision = false) => {
    const turn = createModelTurn();
    const active = () => ({ graph, checkpoint, goal: question, inputs: {}, signal: turn.signal,
      deadline: actionDecision && mode === 'expired' ? performance.now() - 1 : turn.deadline });
    const tasks = { actions: true, pending: () => [], open(value) { graph = structuredClone(value); return active(); },
      adopt: () => ({ ...active(), approvedStep: cards.at(-1).step.id }) };
    return model.answer(actionDecision ? '已确认本次操作。' : question, [], undefined, { webSearch: true, tasks, actionDecision,
      calendar: webCalendar(question), signal: turn.signal, turn: {}, onTaskPlan() {}, localToolRegistrations: registrations,
      mcpTurn: { offers: [remote], validateProposal() {} } });
  };
  return { run, cards, writes, calls, source, checkpoint, day, get graph() { return graph; } };
}

for (const protocol of ['chat', 'responses']) {
  for (const mode of ['omitted', 'noClock', 'readDate']) {
    test(protocol + ' enforces the omitted selection and original day mapping for ' + mode, async t => {
      const f = scenario(t, protocol, mode);
      await f.run();
      assert.deepEqual(f.graph.observed, ['r1', 'r2']);
      assert.deepEqual(f.graph.plan.steps.find(step => step.id === 'r2').dependsOn, ['r1']);
      if (mode === 'omitted') f.source.next = 'A-92';
      else t.mock.timers.tick(31000);
      await assert.rejects(f.run(true), { status: 409, details: { code: 'WEB_ACTION_STALE' } });
      assert.deepEqual(f.writes, []);
    });
  }

  test(protocol + ' approval preserves reviewed local date and refreshes both linked records', async t => {
    const f = scenario(t, protocol, 'date');
    await f.run();
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.cards[0].args, { beam: 'T-509', due: f.day });
    t.mock.timers.tick(15000);
    assert.equal(await f.run(true), '已安排检测。');
    assert.deepEqual(f.writes, [f.cards[0].args]);
    assert.deepEqual(f.calls, [lookup, target, lookup, target]);
  });

  for (const mode of ['midnight', 'remote', 'timestamp', 'minute', 'zone', 'zoneChanged', 'history', 'identity', 'revision', 'expired']) {
    test(protocol + ' rejects a stale approval for ' + mode, async t => {
      const f = scenario(t, protocol, mode);
      await f.run();
      assert.equal(f.cards.length, 1);
      t.mock.timers.tick(mode === 'midnight' ? 31000 : 5000);
      if (mode === 'history') f.source.trail[0].item++;
      if (mode === 'identity') f.checkpoint.attempts.get('r2').identity.input = 'changed';
      if (mode === 'zoneChanged') f.graph.calendarDays.r2.timeZone = 'UTC';
      if (mode === 'revision') f.graph.revisions.r2 = 'changed';
      await assert.rejects(f.run(true), { status: 409, details: { code: 'WEB_ACTION_STALE' } });
      assert.deepEqual(f.writes, []);
    });
  }

  for (const mode of ['conditional', 'uncertain', 'unlinked', 'count']) test(protocol + ' refuses ' + mode + ' evidence', async t => {
    const f = scenario(t, protocol, mode);
    await assert.rejects(f.run(), { status: 422 });
    assert.deepEqual([f.cards, f.writes], [[], []]);
  });

  test(protocol + ' a later stale approval preserves the prior confirmed effect', async t => {
    const f = scenario(t, protocol, 'partial');
    await f.run();
    await f.run(true);
    assert.equal(f.cards.length, 2);
    t.mock.timers.tick(31000);
    await assert.rejects(f.run(true), { status: 409, message: /未撤销先前已完成的操作/u });
    assert.deepEqual(f.writes, [f.cards[0].args]);
  });
}
