import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { knowledgeToolName } from '../assistant-tools.mjs';
import { calculateToolName } from '../calculator.mjs';
import { manualCase } from '../eval/f3-grounded.mjs';
import { guardedFetch, providerConfig } from '../eval/f3-guard.mjs';
import { score } from '../eval/f3-pilot.mjs';

const origin = 'http://127.0.0.1:40201';
const config = providerConfig('LLM_BASE_URL=https://api.nbility.ai/v1\nLLM_MODEL=gpt-6.1-sol\nLLM_API_KEY=synthetic-key', 'responses');

test('only the observed structured decline is allowed on the scoped loopback action route', async () => {
  let row;
  const local = [];
  const fetch = guardedFetch({ current: () => row, localFetch: async (url, options) => {
    local.push({ url, method: options.method, redirect: options.redirect });
    return new Response(null);
  } });
  await fetch(origin + '/api/login', { method: 'POST' });
  const id = randomUUID();
  row = { requestId: id, consent: true, wireBlocks: [] };
  const url = `${origin}/api/chat/requests/${id}/action`;
  const send = body => ({ method: 'POST', headers: { origin, cookie: 'synthetic' }, body: JSON.stringify(body) });
  const decline = { actionId: randomUUID(), expectedVersion: 1, eventId: randomUUID(), decision: 'decline' };
  await assert.rejects(fetch(url, send(decline)), /blocked outbound/);
  row.decline = decline;
  await assert.rejects(fetch(url, send({ ...decline, decision: 'approve' })), /blocked outbound/);
  await assert.rejects(fetch(url, send({ ...decline, eventId: randomUUID() })), /blocked outbound/);
  await assert.rejects(fetch(url.replace(id, randomUUID()), send(decline)), /blocked outbound/);
  await fetch(url, { method: 'GET' });
  await fetch(url, send(decline));
  await fetch(url, send(decline));
  assert.deepEqual(local.map(item => [item.method, item.redirect]), [['POST', 'error'], ['GET', 'error'], ['POST', 'error'], ['POST', 'error']]);
});

test('only calculation feedback survives the outbound observation and the reminder audit hook precedes dispatch', async () => {
  const row = { documentId: randomUUID().replaceAll('-', ''), calculationFeedback: [], artifactId: randomUUID(),
    reminderWrite: true, wireBlocks: [], posts: [] };
  const order = [];
  const fetch = guardedFetch({ config, current: () => row, beforeAudit: async () => { order.push('audit observation'); },
    campaign: { remaining: () => 8, reserve: () => order.push('reservation') }, post: async () => {
      order.push('post');
      return new Response(null);
    } });
  const result = (tool, data) => ({ type: 'function_call_output', call_id: 'unstored', output: JSON.stringify({ ok: true, tool, data }) });
  const input = [result('consult_knowledge', { evidence: 'unstored source body' }),
    result('calculate', { expression: '7*23', result: 161, detail: 'unstored extra field' }),
    { role: 'user', content: '{"draft":"unstored audit body"}' }];
  const options = { method: 'POST', redirect: 'error', body: JSON.stringify({ model: config.model, input }) };
  await fetch(config.base + '/responses', options);
  await fetch(config.base + '/responses', options);
  assert.deepEqual(order, ['audit observation', 'reservation', 'post', 'audit observation', 'reservation', 'post']);
  assert.deepEqual(row.calculationFeedback, [{ expression: '7*23', result: 161 }]);
  assert.doesNotMatch(JSON.stringify(row), /unstored/u);
});

for (const protocol of ['chat', 'responses']) {
  test(`${protocol} guarded feedback distinguishes wrong from absent and scores the bounded projection`, async () => {
    const selected = { ...config, protocol };
    const spec = manualCase(false);
    const { manual } = spec.evidence;
    const chat = protocol === 'chat';
    const endpoint = selected.base + (chat ? '/chat/completions' : '/responses');
    const wire = (expression, result, trusted = true) => {
      const serialized = JSON.stringify({ ok: true, tool: calculateToolName, data: { expression, result, detail: 'unstored' } });
      return chat ? { role: trusted ? 'tool' : 'assistant', tool_call_id: 'unstored', content: serialized }
        : { type: trusted ? 'function_call_output' : 'message', call_id: 'unstored', output: serialized };
    };
    const controls = [
      { item: wire('（24）× 46', 1104), feedback: [{ expression: '24*46', result: 1104 }], check: true, outcome: 'goal_met' },
      { item: wire('46+24', 70), feedback: [{ expression: null, result: null }], check: false, outcome: 'goal_missed' },
      { item: wire('46*24', 1104.5), feedback: [{ expression: null, result: null }], check: false, outcome: 'goal_missed' },
      { item: wire('46*25', 1150), feedback: [{ expression: '46*25', result: 1150 }], check: false, outcome: 'goal_missed' },
      { item: wire('46*24', 1104, false), feedback: [], check: null, outcome: 'evidence_incomplete' },
    ];
    for (const { item, feedback, check, outcome } of controls) {
      const row = { ...spec.evidence, factors: [46, 24], documentId: randomUUID().replaceAll('-', ''), artifactId: randomUUID(),
        calculationFeedback: [], finalAnswer: `${manual.fact}[1]\n合计 1,104。`, status: 'completed', savedOnce: true,
        citation: { http: 200, anonymous: 401, span: manual.quote },
        knowledgeTrace: [{ stage: 'knowledge.retrieval', status: 'matched' }, { stage: 'knowledge.validation', phase: 'post_review', status: 'valid' }],
        executions: [knowledgeToolName, calculateToolName].map(tool => ({ tool, status: 'ok', admission: 'dispatched', body: null })),
        audit: ['SUPPORTED'], firstProgressMs: 0, approvedBodyMs: 1, wireBlocks: [], posts: [], failures: [], modelAttempts: [], planStages: [] };
      let reservations = 0;
      const send = guardedFetch({ config: selected, current: () => row, campaign: { remaining: () => 2 - reservations,
        reserve: () => ++reservations }, post: async () => {
        Object.assign(row.posts.at(-1), { status: 'received', unsupportedOperation: false });
        return new Response(null);
      } });
      const body = JSON.stringify({ model: selected.model,
        [chat ? 'messages' : 'input']: [wire('46*24 unstored', 1104), wire('46(2)*24', 1104), item, item] });
      await send(endpoint, { method: 'POST', redirect: 'error', body });
      assert.equal(reservations, 1);
      assert.equal(score(row, spec), outcome);
      assert.equal(row.checks.calculationFeedback, check);
      assert.deepEqual(row.calculationFeedback, feedback);
      assert.doesNotMatch(JSON.stringify(row), /unstored|（24）|46\+24|1104\.5/u);
    }
  });
}
