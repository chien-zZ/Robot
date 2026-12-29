import { deliveryPacket } from './review-packets.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { responder } from '../reply.mjs';
import { traceDetail } from '../trace-query.mjs';
import { fixture } from './web-lifecycle-fixture.mjs';

const base = 'https://progress-model.invalid/v1';
const root = '/api/chat';
const privateReasoning = 'synthetic unshareable reasoning';
const input = () => ({ lifecycle: 'durable', requestId: randomUUID(), mode: 'model', question: '请计算 283*194' });
const resource = body => `${root}/requests/${body.requestId}`;
const finish = (finish_reason, delta) => ({ choices: [{ index: 0, finish_reason, delta }] });
const asEvent = item => `data: ${JSON.stringify(item)}\n\n`;

async function* events(response) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^application\/x-ndjson/u);
  let pending = '';
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    const lines = (pending + chunk).split('\n');
    pending = lines.pop();
    for (const line of lines) yield JSON.parse(line);
  }
  assert.equal(pending, '');
}

async function modelFixture(t, makeResponse) {
  const requests = [];
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url !== base + '/chat/completions') return fetch(url, options);
    const body = JSON.parse(options.body);
    requests.push(body);
    assert.equal(body.reasoning_effort, 'low');
    return makeResponse(body, options.signal);
  });
  const f = await fixture(t, (_directory, store) => {
    const pool = [{ id: 'hidden-candidate', base, model: 'hidden-model', reasoningEffort: 'low' }];
    store.answer = (reply, ...args) => responder({ reply }, { pool })(...args);
  });
  return { ...f, requests };
}

function toolAnswer(body, correct = false) {
  const used = body.messages.some(message => message.role === 'tool');
  const delta = used ? { content: '计算结果是 54902。' }
    : { tool_calls: [{ index: 0, id: 'private-provider-call-id', type: 'function', function: { name: 'calculate', arguments: '{"expression":"283*194"}' } }] };
  if (correct && !used) {
    delta.tool_calls[0].index = 1;
    delta.tool_calls.unshift({ index: 0, id: 'invalid-calculation', type: 'function', function: { name: 'calculate', arguments: '{}' } });
  }
  const usage = { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14, prompt_tokens_details: { cached_tokens: 6 } };
  const frames = [finish(null, delta), finish(used ? 'stop' : 'tool_calls', {}), { choices: [], reasoning_effort: 'low', usage }];
  return new Response(frames.map(asEvent).join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
}

test('reviewed local tool step resumes and survives history while admin trace confirms effort', { timeout: 12000 }, async t => {
  const releaseAudit = Promise.withResolvers();
  t.after(releaseAudit.resolve);
  const f = await modelFixture(t, async body => {
    if (body.stream) return toolAnswer(body, true);
    await releaseAudit.promise;
    return Response.json({ reasoning_effort: 'low', choices: [
      { message: { content: deliveryPacket(JSON.parse(body.messages.at(-1).content)), reasoning_content: privateReasoning } }] });
  });
  const body = input(), path = resource(body);
  const controller = new AbortController();
  const first = events(await f.http(root, { body, progress: true, signal: controller.signal }));
  const { value: start } = await first.next();
  const observed = [];
  for await (const frame of first) {
    assert.notEqual(frame.type, 'delta');
    if (frame.type === 'progress') observed.push(frame.step);
    if (frame.step?.kind === 'review') break;
  }
  controller.abort();
  const live = (await (await f.http(path)).json()).request;
  assert.equal(live.answer, null);
  const tool = live.progress.steps.find(step => step.kind === 'local_tool' && step.status === 'completed');
  assert.deepEqual([tool.status, tool.displayHint, tool.displayLabel], ['completed', 'math', '计算数值']);
  assert.equal(live.progress.steps.find(step => step.kind === 'review').status, 'running');
  const resumed = events(await f.http(path + '/resume', { progress: true }));
  assert.equal((await resumed.next()).value.type, 'start');
  const restored = [];
  for (let i = 0; i < live.progress.steps.length; i++) restored.push((await resumed.next()).value.step);
  assert.deepEqual(restored, live.progress.steps);
  releaseAudit.resolve();
  const rest = await Array.fromAsync(resumed);
  assert.deepEqual(rest.map(frame => frame.type), ['progress', 'done']);
  assert.equal(rest.at(-1).answer, '计算结果是 54902。');
  const history = await (await f.http(`${root}/history?lifecycle=durable&threadId=${start.threadId}`)).json();
  const saved = history.requests[0];
  assert.deepEqual(saved.progress.steps.map(step => step.id), [...new Set(observed.map(step => step.id))]);
  const failed = saved.progress.steps.filter(step => step.status === 'failed');
  assert.deepEqual(failed.map(step => [step.displayHint, step.failureReason, step.failureLabel]), [['math', 'invalid_arguments', '参数无效']]);
  assert.ok(saved.progress.steps.every(step => step.durationMs >= 0));
  assert.equal(f.requests.length, 3);
  assert.equal(f.requests.filter(body => body.messages.some(message => message.role === 'tool')).length, 1);
  const { rows: [{ id }] } = await f.pool.query("SELECT id FROM trace WHERE platform='web'");
  const trace = await traceDetail(f.pool, id);
  assert.deepEqual(trace.execution.attempts.map(item => [item.stage, item.reportedEffort]), [
    ['generation', 'low'], ['generation', 'low'], ['review', 'low'],
  ]);
  assert.deepEqual(trace.execution.stages.generation.total_tokens, { total: 28, measured: 2 });
  assert.ok(trace.events.some(event => event.stage === 'web.progress' && event.detail.stepId === saved.progress.steps[1].id));
  assert.ok(!(await f.pool.query('SELECT content FROM body')).rows.some(row => JSON.stringify(row).includes(privateReasoning)));
  assert.doesNotMatch(JSON.stringify([observed, restored, saved.progress, rest.filter(frame => frame.type === 'progress')]),
    /283\*194|private-provider-call-id|invalid-calculation|hidden-model|hidden-candidate|ALLOW|synthetic unshareable reasoning/u);
});

test('a stopped attempt stays cancelled and a retry starts with new step IDs', { timeout: 12000 }, async t => {
  let waiting = true;
  const f = await modelFixture(t, async (body, signal) => {
    signal.throwIfAborted();
    if (waiting) return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    if (body.stream) return new Response(asEvent(finish('stop', { content: '已恢复' })) + 'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } });
    return Response.json({ choices: [{ message: { content: deliveryPacket(JSON.parse(body.messages.at(-1).content)) } }] });
  });
  const body = input(), path = resource(body);
  const initial = events(await f.http(root, { body, progress: true }));
  assert.equal((await initial.next()).value.type, 'start');
  assert.equal((await initial.next()).value.step.status, 'running');
  const stopped = (await (await f.http(path + '/stop', { method: 'POST' })).json()).request;
  assert.equal(stopped.status, 'cancelled');
  assert.deepEqual(stopped.progress.steps.map(step => [step.id, step.status]), [['1.1', 'cancelled']]);
  assert.equal((await Array.fromAsync(initial)).at(-1).type, 'error');
  waiting = false;
  const retried = await Array.fromAsync(events(await f.http(path + '/retry', { method: 'POST', progress: true })));
  assert.ok(retried.some(frame => frame.step?.id === '2.1' && frame.step.status === 'running'));
  assert.ok(retried.every(frame => !frame.step || frame.attempt === 2 && frame.step.id.startsWith('2.')));
  assert.equal(retried.at(-1).answer, '已恢复');
  const saved = (await (await f.http(path)).json()).request;
  assert.equal(saved.progress.attempt, 2);
  assert.ok(saved.progress.steps.every(step => step.status === 'completed'));
});

test('an unpersisted step outcome is interrupted on the live stream and in history even when the answer succeeds',
  { timeout: 12000 }, async t => {
    const f = await modelFixture(t, async body => body.stream ? toolAnswer(body)
      : Response.json({ choices: [{ message: { content: deliveryPacket(JSON.parse(body.messages.at(-1).content)) } }] }));
    const requests = f.fleet.web.threads.requests;
    const save = requests.saveProgress;
    t.mock.method(requests, 'saveProgress', async (account, request, steps) => {
      if (steps.some(step => step.kind === 'review' && step.status === 'completed')) throw Error('synthetic progress write failure');
      return save(account, request, steps);
    });
    const body = input();
    const frames = await Array.fromAsync(events(await f.http(root, { body, progress: true })));
    const review = frames.filter(frame => frame.step?.kind === 'review').map(frame => frame.step);
    assert.deepEqual(review.map(step => [step.status, step.durationMs]), [['running', null], ['interrupted', null]]);
    assert.equal(frames.at(-2).step.id, review[0].id);
    assert.deepEqual(frames.at(-1), { type: 'done', answer: '计算结果是 54902。' });
    const { request } = await (await f.http(resource(body))).json();
    const history = await (await f.http(`${root}/history?lifecycle=durable&threadId=${frames[0].threadId}`)).json();
    assert.equal(request.status, 'completed');
    assert.deepEqual(request.progress.steps.find(step => step.id === review[0].id), review.at(-1));
    assert.deepEqual(history.requests[0].progress, request.progress);
  });
