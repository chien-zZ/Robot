import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { completionFixture, completionProvider } from './web-completion-fixture.mjs';
import { groundedProgram } from './web-completion-grounded-fixture.mjs';
import { transferCases } from './f3c-mixed-fixture.mjs';
import { passages, seedPassage } from './knowledge-handoff-fixture.mjs';
import { frames, root, snapshot } from './web-answer-delivery-fixture.mjs';
import { finishedTrace, fixture } from './web-lifecycle-fixture.mjs';

const domains = [
  { subjects: ['Reed-A', 'Reed-B'], domain: '音轨长度', values: [734, 582] },
  { subjects: ['Seed-N', 'Seed-P'], domain: '种子批量', values: [208, 963] },
];

async function openHttp(t, protocol) {
  let current, requestId, active, stop, cancellation;
  const answer = completionProvider(t, protocol, () => current, async signal => {
    const { request } = await snapshot(f, `${root}/requests/${requestId}`);
    assert.deepEqual([request.status, request.answer], ['running', null]);
    if (stop) {
      cancellation = f.http(`${root}/requests/${requestId}/stop`, { method: 'POST' });
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    }
  });
  const f = await fixture(t, async (_directory, store) => {
    active = store;
    store.model = () => ({ mode: 'model', ...(current.budget && { agentPolicy: { generationRequests: current.budget } }) });
    store.answer = answer;
  }, { databaseAuth: true, foreignLogin: false });
  return async spec => {
    stop = spec.stop;
    cancellation = undefined;
    current = completionFixture(protocol, spec);
    active.localToolRegistrations = current.registrations;
    requestId = randomUUID();
    const body = { lifecycle: 'durable', requestId, question: current.goal };
    const response = await f.http(root, { body, progress: true });
    const stream = await Array.fromAsync(frames(response));
    if (cancellation) assert.equal((await (await cancellation).json()).request.status, 'cancelled');
    const { request } = await snapshot(f, `${root}/requests/${requestId}`);
    const { rows } = await f.pool.query('SELECT reply FROM conversation_turns WHERE web_request_id=$1', [requestId]);
    const trace = await finishedTrace(f.pool, requestId);
    assert.deepEqual(current.writes, []);
    assert.equal(stream[0].type, 'start');
    assert.ok(stream.slice(1, -1).every(frame => ['progress', 'replace'].includes(frame.type)));
    const terminal = stream.at(-1);
    assert.ok(!JSON.stringify(stream.slice(0, -1)).includes(current.quotes[0]));
    if (terminal.type === 'done') assert.deepEqual(rows, [{ reply: terminal.answer }]);
    else assert.deepEqual([terminal.type, request.answer, rows], ['error', null, []]);
    const { events } = trace;
    const completion = events.filter(event => event.stage === 'task.completion');
    assert.ok(completion.every(event => event.bodyStatus === 'not_captured'));
    assert.ok(!JSON.stringify(completion).includes(current.goal));
    return { ...current, terminal, events, trace, stream, request, completion };
  };
}

function assertBoth(result) {
  assert.deepEqual([result.terminal.type, result.request.answer], ['done', result.final]);
  assert.deepEqual(result.dispatches.toSorted(), result.names.slice(0, 2).map((name, i) => [name, result.args[i]]).toSorted());
  assert.deepEqual(result.completion.map(event => event.status), ['verified', 'missing', 'verified', 'verified']);
  assert.equal(result.modelCalls.filter(purpose => purpose === 'repair').length, 1);
  assert.equal(result.stream.filter(frame => frame.type === 'done').length, 1);
  assert.ok(result.stream.some(frame => frame.type === 'progress' && frame.step.status === 'completed'));
}

for (const protocol of ['chat', 'responses']) {
  test(`${protocol} authenticated completion repairs direct and planned omissions`, { timeout: 90000 }, async t => {
    const submit = await openHttp(t, protocol);
    await t.test('direct: repairs one undispatched read', async () => {
      const result = await submit(domains[0]);
      assertBoth(result);
      assert.equal(result.events.filter(event => event.stage === 'task.repair' && event.status === 'started').length, 1);
    });
    await t.test('planned: repairs the body from receipts without rerunning the graph', async () => {
      const result = await submit({ ...domains[1], planned: true });
      assertBoth(result);
      assert.equal(result.events.filter(event => event.stage === 'task.step' && event.status === 'completed').length, 2);
      assert.ok(!result.events.some(event => event.stage === 'task.repair' && event.status === 'started'));
    });
    await t.test('uncertain operation and model ALLOW preserve only verified work', async () => {
      const result = await submit({ ...domains[0], blocked: true });
      assert.equal(result.dispatches.length, 2);
      assert.ok(!result.modelCalls.includes('repair'));
      assert.ok(result.request.answer.includes(result.quotes[0]));
      assert.ok(!result.request.answer.includes(result.quotes[1]));
      assert.match(result.request.answer, /暂无法核实/u);
    });
    await t.test('scope, budgets and no progress bound repair', async () => {
      const budget = await submit({ ...domains[1], budget: 4 });
      assert.deepEqual(budget.modelCalls, ['first', 'draft', 'verify', 'audit']);
      assert.equal(budget.dispatches.length, 1);
      const empty = await submit({ ...domains[1], noProgress: true });
      assert.equal(empty.modelCalls.filter(purpose => purpose === 'repair').length, 1);
      assert.equal(empty.modelCalls.filter(purpose => purpose === 'verify').length, 1);
      assert.match(empty.request.answer, /尚未交付/u);
      const fake = await submit({ ...domains[0], budget: 4, badProof: true });
      assert.equal(fake.completion[0].status, 'unknown');
      assert.ok(!fake.request.answer.includes(fake.quotes[0]));
    });
    await t.test('veto and plan-only do not run completion repair', async () => {
      const denied = await submit({ ...domains[1], veto: true });
      assert.equal(denied.terminal.type, 'error');
      assert.deepEqual(denied.modelCalls, ['first', 'draft', 'verify']);
      assert.equal(denied.dispatches.length, 1);
      const plan = await submit({ ...domains[0], planned: true, planOnly: true });
      assert.equal(plan.terminal.type, 'done');
      assert.deepEqual(plan.dispatches, []);
      assert.deepEqual(plan.modelCalls, ['first', 'audit']);
    });
  });

  test(`${protocol} authenticated completion preserves pending and cancelled work`, { timeout: 90000 }, async t => {
    const submit = await openHttp(t, protocol);
    await t.test('input and authorization gaps remain visible without repair', async () => {
      for (const [lost, message] of [['awaiting_input', '需要补充信息'], ['awaiting_authorization', '需要授权']]) {
        const result = await submit({ ...domains[0], lost });
        assert.equal(result.dispatches.length, 1);
        assert.deepEqual(result.completion.map(event => event.status), ['verified', lost]);
        assert.ok(result.request.answer.includes(message));
      }
    });
    await t.test('cancellation during independent checking prevents repair and persistence', async () => {
      const stopped = await submit({ ...domains[1], stop: true });
      assert.equal(stopped.request.status, 'cancelled');
      assert.equal(stopped.dispatches.length, 1);
      assert.deepEqual(stopped.modelCalls, ['first', 'draft', 'verify']);
    });
  });

  test(`${protocol} authenticated review recovers unmarked and newly discovered gaps`, { timeout: 90000 }, async t => {
    const submit = await openHttp(t, protocol);
    for (const scenario of [{ planned: true, bare: true, plainAudit: true }, { discovered: true }, { markerFree: true }]) {
      assertBoth(await submit({ ...domains[0], ...scenario }));
    }
    const dropped = await submit({ ...domains[1], discovered: true, dropped: true });
    assert.ok(dropped.quotes.every(quote => dropped.request.answer.includes(quote)));
    assert.match(dropped.request.answer, /暂无法核实「说明测量适用的日期」/u);
    const vetoed = await submit({ ...domains[1], markerFree: true, auditVeto: true });
    assert.equal(vetoed.terminal.type, 'error');
    assert.deepEqual(vetoed.modelCalls, ['first', 'draft', 'verify', 'repair_intent', 'repair', 'verify', 'audit']);
    assert.equal(vetoed.dispatches.length, 2);
    const write = await submit({ ...domains[1], markerFree: true, suggestWrite: true });
    assert.equal(write.dispatches.length, 1);
    assert.ok(write.request.answer.includes(write.quotes[0]));
    assert.match(write.request.answer, /尚未交付/u);
    const planOnly = await submit({ ...domains[1], planOnly: true });
    assert.deepEqual(planOnly.dispatches, [[planOnly.names[0], planOnly.args[0]]]);
    assert.deepEqual(planOnly.modelCalls, ['first', 'draft', 'verify', 'repair_intent', 'audit']);
  });

  test(`${protocol} authenticated 3C omission retains source and calculation proof`, { timeout: 90000 }, async t => {
    let current, live, revoke, id;
    const spec = transferCases.derived;
    const knowledge = { evidence: async () => stored, validateEvidence: async () => live };
    const answer = completionProvider(t, protocol, () => current, async () => {
      const { request } = await snapshot(f, `${root}/requests/${id}`);
      assert.deepEqual([request.status, request.answer], ['running', null]);
      if (revoke) live = false;
    }, knowledge);
    const f = await fixture(t, async (_directory, store) => { Object.assign(store, { answer, knowledge }); },
      { databaseAuth: true, foreignLogin: false });
    const stored = await seedPassage(f.pool, passages([spec.quote]));
    for (const name of ['mixed repair', 'source changes before repair', 'marker-free repair', 'whole handoff omitted']) await t.test(name, async () => {
      const changed = name === 'source changes before repair', skipped = name === 'whole handoff omitted';
      const markerFree = skipped || name === 'marker-free repair';
      current = groundedProgram(protocol, { skipped, markerFree });
      live = true;
      revoke = changed;
      id = randomUUID();
      const response = await f.http(root, { progress: true, body: { lifecycle: 'durable', requestId: id, question: spec.question } });
      const stream = await Array.fromAsync(frames(response));
      const { request } = await snapshot(f, `${root}/requests/${id}`);
      const { rows } = await f.pool.query('SELECT reply FROM conversation_turns WHERE web_request_id=$1', [id]);
      const { events } = await finishedTrace(f.pool, id);
      assert.ok(!JSON.stringify(stream.slice(0, -1)).includes(spec.quote));
      if (changed) {
        assert.deepEqual([stream.at(-1).type, request.answer, rows], ['error', null, []]);
        assert.deepEqual(current.calls, ['initial', 'grounded_draft', 'verify']);
        assert.ok(!events.some(event => event.stage === 'tool.result' && event.tool === 'calculate'));
      } else if (skipped) {
        assert.equal(stream.at(-1).type, 'done');
        assert.deepEqual(current.calls, ['initial', 'incomplete_audit', 'audit']);
        assert.doesNotMatch(request.answer, /已处理|126\.50/u);
        assert.match(request.answer, /尚未交付/u);
        assert.ok(!events.some(event => event.stage === 'tool.result'));
      } else {
        assert.equal(stream.at(-1).type, 'done');
        assert.deepEqual(rows, [{ reply: request.answer }]);
        assert.match(request.answer, /126\.50/u);
        assert.match(request.answer, /资料来源/u);
        assert.equal(events.filter(event => event.stage === 'tool.result' && event.tool === 'calculate' && event.status === 'ok').length, 1);
      }
    });
  });
}
