import assert from 'node:assert/strict';
import test from 'node:test';
import { ConsoleStore } from '../console-store.mjs';
import { finishedTrace, fixture } from './web-lifecycle-fixture.mjs';
import { frames, root, snapshot, terminalFrames } from './web-answer-delivery-fixture.mjs';

test('durable Web uses the saved switch, keeps exact history and deduplicates across changes', async t => {
  const f = await fixture(t, undefined, { autoFinish: true });
  const settings = new ConsoleStore(f.pool, Buffer.alloc(32));
  f.store.model = () => settings.model();
  const save = async deliveryReviewEnabled => {
    const { revision, text } = await settings.model();
    await settings.configure({ revision, text, mode: 'model', deliveryReviewEnabled, base: 'http://127.0.0.1', model: 'local' }, true);
  };
  await save(false);
  const body = { requestId: crypto.randomUUID(), lifecycle: 'durable', question: '请打个招呼。' };
  const stream = frames(await f.http(root, { body, progress: true }));
  const { value: { threadId } } = await stream.next();
  const answer = '待审核正文';
  assert.deepEqual(await terminalFrames(stream), [{ type: 'done', answer }]);
  const { execution } = await finishedTrace(f.pool, body.requestId);
  assert.deepEqual(execution.attempts.map(row => row.purpose), ['answer']);
  assert.deepEqual(execution.review.audit, { skipped: 1 });
  await save(true);
  assert.equal((await (await f.http(root, { body })).json()).request.answer, answer);
  assert.equal(f.calls(), 1);
  const history = await snapshot(f, root + '/history?threadId=' + threadId);
  assert.deepEqual(history.history, [{ question: body.question, reply: answer }]);
  const next = { ...body, requestId: crypto.randomUUID() };
  await (await f.http(root, { body: next })).text();
  const trace = await finishedTrace(f.pool, next.requestId);
  assert.deepEqual(trace.execution.attempts.map(row => row.purpose), ['answer', 'audit']);
});
