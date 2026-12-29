import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { responder } from '../reply.mjs';
import { cases, scenario } from './f3b-bindings-fixture.mjs';
import { frames, snapshot } from './web-answer-delivery-fixture.mjs';
import { finishedTrace, fixture } from './web-lifecycle-fixture.mjs';

const base = 'https://f3b-scripted.invalid';

async function checkCases(t, protocol, kinds) {
  let spec;
  const pending = await fixture(t, (_directory, store) => {
    const answer = responder({ reply: { mode: 'model' } }, { pool: [{ id: 'f3b', protocol, base, model: 'synthetic' }] });
    store.answer = (_reply, text, history, rules, options) =>
      answer(text, history, rules, { ...options, localToolRegistrations: spec.registrations });
  }, { databaseAuth: true, foreignLogin: false });
  const localFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (new URL(url).origin === pending.origin) return localFetch(url, options);
    assert.equal(url, base + (protocol === 'chat' ? '/chat/completions' : '/responses'));
    return spec.respond(JSON.parse(options.body));
  });
  for (const kind of kinds) {
    spec = scenario(kind, protocol);
    const requestId = randomUUID();
    const stream = await pending.http('/api/chat', { progress: true, body: { lifecycle: 'durable', requestId, question: spec.question } });
    assert.equal(stream.status, 200, kind);
    const events = await Array.fromAsync(frames(stream));
    const terminal = events.at(-1);
    assert.equal(terminal.type, spec.delivered ? 'done' : 'error', kind);
    assert.deepEqual(spec.stages, spec.expectedStages, kind);
    assert.equal(spec.effects.length, spec.expectedEffects, kind);
    assert.doesNotMatch(JSON.stringify(events.slice(0, -1)), /实测合计 4311|任务建议（尚未执行）/u);
    const { request } = await snapshot(pending, '/api/chat/requests/' + requestId);
    assert.equal(request.answer, spec.delivered ? terminal.answer : null);
    const { requests } = await snapshot(pending, `/api/chat/history?lifecycle=durable&threadId=${request.threadId}`);
    assert.deepEqual(requests.map(item => item.answer), [request.answer], kind);
    if (kind === 'preview') {
      assert.deepEqual(terminal.taskPlan.steps, spec.graph.steps);
      assert.doesNotMatch(terminal.answer, /779|3532|4311/u);
    } else if (spec.delivered) assert.equal(terminal.answer, '实测合计 4311。');
    const trace = await finishedTrace(pending.pool, requestId);
    const dispatched = trace.events.filter(event => event.stage === 'task.step' && event.status === 'completed');
    assert.equal(dispatched.length, spec.expectedEffects, kind);
    const { rows } = await pending.pool.query(`SELECT a.receipt->'result' AS result FROM web_tasks t
      LEFT JOIN web_task_attempts a ON a.task_id=t.id WHERE t.origin_id=$1 ORDER BY a.step_id`, [requestId]);
    assert.equal(rows.length, spec.expectedEffects, kind);
    assert.deepEqual(rows.map(row => row.result.data), spec.effects.map(item => item.output), kind);
  }
  const { rows: [writes] } = await pending.pool.query(`SELECT (SELECT count(*)::int FROM private_reminders) AS reminders,
    (SELECT count(*)::int FROM mcp_calls) AS external`);
  assert.deepEqual(writes, { reminders: 0, external: 0 });
}

// Each fixture has its own Web server. The admission guard allows ten sends per minute from the loopback address.
const groups = Map.groupBy(cases, (_kind, index) => Math.floor(index / 10));
for (const protocol of ['chat', 'responses']) {
  for (const [index, kinds] of groups) {
    test(`${protocol} authenticated Web stores only reviewed binding outcomes (${index + 1})`, { timeout: 30000 },
      t => checkCases(t, protocol, kinds));
  }
}
