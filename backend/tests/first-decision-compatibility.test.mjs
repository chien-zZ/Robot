import { deliveryPacket } from './review-packets.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { knowledgeToolName } from '../assistant-tools.mjs';
import { turn } from '../eval/general-scenarios-v1.mjs';
import { scenarios } from '../eval/general-scenarios-v3.mjs';
import { score } from '../eval/general-score.mjs';
import { observe, openWeb } from '../eval/general-web.mjs';

const greenhouse = scenarios.find(({ id }) => id === 'web-natural-greenhouse-travel-unavailable');
const [greeting] = scenarios.find(({ id }) => id === 'web-greeting-travel-unavailable').turns;
const calculator = turn('calculate', '请用计算工具计算 19×17。', { tools: [['calculate', { expression: '19*17' }]] },
  { answerPattern: '^计算结果：323$', requiredTools: { calculate: 1 } });
const ordinaryCalls = { answer: 1, audit: 1 };
const knowledgeCalls = { answer: 1, knowledge_answer: 1, audit: 1 };
const retrievalTools = { [knowledgeToolName]: 1, knowledge_retrieval: 1 };
const [cited, refuse] = ['cited', 'refuse'].map(id => greenhouse.turns.find(item => item.id === id));
const selectKnowledge = item => ({ ...item, script: { ...item.script, tool: knowledgeToolName } });

function controls() {
  const references = greenhouse.turns.filter(({ id }) => id === 'seed-reference' || id === 'switch-topic' || id.startsWith('resolve-'));
  return [
    [greeting, ordinaryCalls, {}, ['start', 'delta', 'done']],
    [calculator, { answer: 2, audit: 1 }, { calculate: 1 }, ['start', 'step', 'delta', 'done']],
    [selectKnowledge(cited), knowledgeCalls, retrievalTools, ['start', 'step', 'done']],
    // The uploaded handbook shares the term 值班 but contains no door-number evidence.
    [selectKnowledge(refuse), knowledgeCalls, retrievalTools, ['start', 'step', 'error']],
    ...references.map(item => [item, ordinaryCalls, {}, ['start', 'delta', 'done']]),
  ];
}

async function readFrames(response, onFrame) {
  let pending = '';
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    const lines = (pending + chunk).split('\n');
    pending = lines.pop();
    for (const line of lines) if (line.trim()) await onFrame(JSON.parse(line));
  }
  assert.equal(pending.trim(), '');
}

function observeStream(service, frames, onFrame) {
  return { ...service, async http(path, options) {
    const response = await service.http(path, options);
    if (path === '/api/chat' && options?.ndjson) {
      assert.match(response.headers.get('content-type'), /^application\/x-ndjson/u);
      await readFrames(response.clone(), async frame => {
        frames.push(frame);
        await onFrame?.(frame, options.body.requestId);
      });
    }
    return response;
  } };
}

function assertControl(item, observed, calls, tools) {
  assert.deepEqual(observed.modelByPurpose, calls, item.id);
  assert.equal(observed.intentCalls, 0, item.id);
  assert.deepEqual(observed.tools, tools, item.id);
  const { knowledge_retrieval, ...requested } = tools;
  assert.deepEqual(observed.toolRequests, requested, item.id);
  assert.deepEqual(observed.rejectedTools, [], item.id);
  assert.equal(observed.retrievals.length, knowledge_retrieval ?? 0, item.id);
  assert.deepEqual(observed.audits.map(({ purpose }) => purpose), ['audit'], item.id);
  assert.ok(observed.toolOffers[0].names.includes(knowledgeToolName), item.id);
  assert.ok(observed.toolOffers.slice(1).every(({ names }) => !names.includes(knowledgeToolName)), item.id);
  const control = {
    task: { ...item.expected.task, writes: { ...item.expected.task.writes, documents: 0 } },
    overhead: { intentCalls: 0, maxModelCalls: Object.values(calls).reduce((sum, count) => sum + count, 0), tools },
  };
  const { failures } = score(control, observed);
  assert.deepEqual(failures, { task: [], overhead: [] }, item.id);
}

function assertRefusal(observed, status, count) {
  assert.deepEqual(observed.retrievals, [{ status, count }]);
  assert.deepEqual(observed.audits, [{ status: 'evidence', purpose: 'audit' }]);
  assert.equal(observed.answer, null);
}

for (const protocol of ['chat', 'responses']) {
  test(`independent first-decision HTTP controls for ${protocol}`, { timeout: 90000 }, async t => {
    const service = await openWeb(t, { ...greenhouse, protocol });
    const answer = service.store.answer;
    let gate, auditFinished = false, veto = false;
    t.mock.method(service.store, 'answer', async (...args) => {
      const purpose = args[4]?.purpose;
      if (purpose === 'audit' && gate) await gate.promise;
      const result = await answer(...args);
      assert.equal(args[4].modelSession.candidate.protocol, protocol);
      if (purpose === 'audit' && gate) auditFinished = result === deliveryPacket(JSON.parse(args[1]));
      return veto && purpose === 'audit' ? deliveryPacket(JSON.parse(args[1]), 'POLICY_VIOLATION') : result;
    });
    let threadId;
    for (const [item, calls, tools, expectedFrames] of controls()) {
      const frames = [];
      gate = item === calculator ? Promise.withResolvers() : undefined;
      const streamed = observeStream(service, frames, async (frame, id) => {
        if (gate && frame.type === 'step') {
          const response = await service.http(`/api/chat/requests/${id}`);
          const { request } = await response.json();
          assert.equal(response.status, 200);
          assert.deepEqual([request.status, request.answer], ['running', null]);
          gate.resolve();
        }
        if (gate && frame.type === 'delta') {
          assert.equal(auditFinished, true);
          const response = await service.http(`/api/chat/requests/${id}`);
          const { request } = await response.json();
          assert.equal(response.status, 200);
          assert.deepEqual([request.status, request.answer], ['completed', frame.text]);
        }
      });
      const result = await observe(streamed, item, threadId).finally(() => gate?.resolve());
      threadId = result.threadId;
      assertControl(item, result.observed, calls, tools);
      if (item.id === refuse.id) assertRefusal(result.observed, 'matched', 1);
      assert.deepEqual(frames.map(({ type }) => type), expectedFrames, item.id);
      if (expectedFrames.includes('delta')) assert.equal(frames.at(-2).text, result.observed.answer, item.id);
    }

    const frames = [];
    veto = true;
    const { observed } = await observe(observeStream(service, frames), greeting, threadId);
    assert.deepEqual(observed.modelByPurpose, ordinaryCalls);
    assert.deepEqual(observed.audits, [{ purpose: 'audit', status: 'POLICY_VIOLATION' }]);
    assert.ok(Object.values(observed.writes).every(count => count === 0));
    assert.deepEqual(frames.map(({ type }) => type), ['start', 'replace', 'error']);
    assert.equal(observed.answer, null);
  });

  test(`first-decision HTTP refusal without a ranked candidate for ${protocol}`, { timeout: 60000 }, async t => {
    const service = await openWeb(t, { ...greenhouse, protocol, upload: undefined });
    const item = selectKnowledge(refuse);
    const frames = [];
    const { observed } = await observe(observeStream(service, frames), item);
    assertControl(item, observed, ordinaryCalls, retrievalTools);
    assertRefusal(observed, 'empty', 0);
    assert.deepEqual(frames.map(({ type }) => type), ['start', 'step', 'error']);
  });
}
