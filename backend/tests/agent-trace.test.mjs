import { withDeliveryReview, deliveryPacket, verdictText } from './review-packets.mjs';
import { applicationPool } from './application-postgres.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { installTracing, openTraceStore, record, traced, traceScope } from '../agent-trace.mjs';
import { replyRuntime, responder } from '../reply.mjs';
import { reviewReply } from '../reply-review.mjs';

test('即使进程启用 LangSmith，Agent 模型和工具仍使用本地追踪', () => {
  const fixture = `
    import assert from 'node:assert/strict';
    import { getCurrentRunTree } from 'langsmith/traceable';
    import { runResponseAgent } from './response-agent.mjs';
    let round = 0;
    let executed = false;
    const tool = { name: 'fixture_tool', id: 'one', async execute() {
      assert.notEqual(getCurrentRunTree(true)?.tracingEnabled, true);
      executed = true;
      return { output: 'fixture result' };
    } };
    const reply = await runResponseAgent({
      messages: [{ role: 'user', content: 'fixture' }],
      generate: async () => {
        assert.notEqual(getCurrentRunTree(true)?.tracingEnabled, true);
        return round++ ? 'done' : [tool];
      },
    });
    assert.equal(reply, 'done');
    assert.equal(executed, true);
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', fixture], {
    cwd: new URL('../', import.meta.url),
    env: { ...process.env, LANGSMITH_TRACING: 'true', LANGSMITH_ENDPOINT: 'http://127.0.0.1:1' },
  });
});

test('追踪库拒绝清理时不清除会话或偏好，重试后删除采集正文', async t => {
  const pool = await applicationPool(t);
  const store = openTraceStore(pool);
  const stop = await installTracing(() => store);
  const runtime = replyRuntime(pool);
  t.after(async () => { await runtime.close(); stop(); });
  const config = { reply: { mode: 'model' } };
  const handle = runtime.handler(config, withDeliveryReview(async () => '收到'));
  const event = { platform: 'web', account: 'web-chat', kind: 'friend', chat: 'friend', sender: 'friend' };
  const sent = [];
  const send = (id, text) => handle({ ...event, id, text }, reply => { sent.push(reply); });
  await send('1', '记住我的饮品：茶');
  await send('2', '周五见');
  const scope = traceScope(JSON.stringify([event.platform, event.account, event.kind, event.chat]));
  await traced('web', 'web-chat', scope, () => record('reply', 'ready', {}, 'synthetic body'));
  const count = async () => (await pool.query('SELECT count(*)::int AS n FROM body')).rows[0].n;
  assert.ok(await count() > 0);
  await pool.query('ALTER TABLE trace ADD CONSTRAINT synthetic_failure CHECK (revoked=false) NOT VALID');
  await assert.rejects(runtime.clearMemory(event, async () => {}), { status: 503 });
  await assert.rejects(send('3', '忘记我的饮品'), { status: 503 });
  assert.notEqual((await runtime.transcript(event)).length, 0);
  assert.ok(await count() > 0);
  await pool.query('ALTER TABLE trace DROP CONSTRAINT synthetic_failure');
  await send('4', '查看我的偏好');
  assert.match(sent.at(-1), /饮品：茶/u);
  await send('5', '忘记我的饮品');
  assert.match(sent.at(-1), /已忘记/u);
  assert.equal(await count(), 0);
  await runtime.clearMemory(event, async () => {});
  assert.deepEqual(await runtime.transcript(event), []);
});

test('模型 HTTP、工具回传、审核和回执共享追踪，审核正文不采集，其他正文按 TTL 清理', async t => {
  const pool = await applicationPool(t);
  let now = 1000;
  const store = openTraceStore(pool, { now: () => now, ttl: 1000 });
  const read = async () => (await pool.query('SELECT event.*,body.content FROM event LEFT JOIN body USING(id) ORDER BY event.seq')).rows
    .map(row => ({ ...row, detail: JSON.parse(row.detail), content: row.content && JSON.parse(row.content) }));
  t.after(await installTracing(() => store));
  const config = { reply: { mode: 'model', systemPrompt: 'support' } };
  const answer = responder(config, { LLM_BASE_URL: 'https://api.nbility.ai/v1', LLM_MODEL: 'sim', LLM_API_KEY: 'private-secret' });
  const request = { type: 'function_call', call_id: 'clock-1', name: 'get_current_time', arguments: '{}' };
  const unknown = { ...request, name: 'unavailable_tool' };
  let round = 0;
  let scenario = 'clock';
  const completed = (...output) => Response.json({ id: 'provider-1', status: 'completed', output });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const data = JSON.parse(options.body);
    if (url.endsWith('/responses')) {
      if (data.instructions?.startsWith('独立审核')) {
        const verdict = scenario === 'reminder' ? verdictText('POLICY_VIOLATION') : deliveryPacket(JSON.parse(data.input.at(-1).content));
        return completed({ type: 'message', content: [{ type: 'output_text', text: verdict }] });
      }
      if (scenario === 'fallback') return Response.json({}, { status: 404 });
      if (scenario === 'unknown') return completed(unknown);
      if (scenario === 'list') {
        return completed({ type: 'function_call', call_id: 'list-1', name: 'list_reminders', arguments: '{}' });
      }
      if (scenario === 'reminder') {
        return completed({ type: 'function_call', call_id: 'reminder-1', name: 'create_reminder',
          arguments: JSON.stringify({ dueAt: '2099-11-25T12:00:00+08:00', text: 'pick up' }) });
      }
      if (++round === 1) {
        return completed(request);
      }
      assert.equal(data.input.at(-1).call_id, request.call_id);
      return completed({ type: 'message', content: [{ type: 'output_text', text: 'answer' }] });
    }
    const text = data.messages[0].content.startsWith('独立审核')
      ? verdictText()
      : 'fallback answer';
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: text } }] });
  });
  const runtime = replyRuntime(pool);
  t.after(() => runtime.close());
  const handle = runtime.handler(config, (text, current, ...args) => answer(text, ...args), reviewReply, 'web-chat');
  const event = { platform: 'web', account: 'web-chat', kind: 'friend', chat: 'friend', sender: 'friend', id: '1', text: '现在几点？' };
  const sent = [];
  await handle(event, text => { sent.push(text); record('delivery', 'confirmed'); });
  assert.deepEqual(sent, ['answer']);
  const rows = await read();
  const get = stage => rows.find(row => row.stage === stage);
  const model = rows.filter(row => row.stage === 'model.request');
  assert.equal(model.length, 3);
  assert.equal(rows.filter(row => row.stage === 'agent.before_model').length, 3);
  assert.equal(get('agent.wrap_tool_call').detail.tool, request.name);
  assert.ok(model.every(row => row.content === null));
  assert.equal(get('tool.request').content, null);
  assert.equal(get('tool.result').content, null);
  assert.equal(get('tool.destination').content, null);
  assert.equal(get('tool.destination').detail.nextAttempt, model[1].detail.attempt);
  assert.equal(model[2].detail.purpose, 'audit');
  assert.equal(get('delivery').status, 'confirmed');
  assert.equal(new Set(rows.map(row => row.trace_id)).size, 1);
  assert.doesNotMatch(JSON.stringify(rows), /private-secret/u);
  await traced('web', 'web-chat', null, () => record('reply', 'ready', {}, 'next request'));
  assert.equal((await read()).filter(row => row.stage === 'reply').at(-1).content, 'next request');
  now += 1001;
  await store.purge();
  assert.equal((await read()).filter(row => row.stage === 'reply').at(-1).body_status, 'expired');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM body')).rows[0].n, 0);

  await verifyDestinations(read, handle, event, next => { scenario = next; });
});

async function verifyDestinations(read, handle, event, select) {
  select('unknown');
  await handle({ ...event, id: '2' }, () => {});
  assert.ok((await read()).some(row => row.stage === 'tool.admission' && row.status === 'invalid_call_or_tool'));
  select('reminder');
  await assert.rejects(handle({ ...event, id: '3', text: '2099-11-25 12:00 提醒我取件' }, assert.fail), { status: 422 });
  assert.ok((await read()).some(row => row.stage === 'tool.destination' && row.status === 'pending_commit'));
  assert.ok((await read()).some(row => row.stage === 'review.result' && row.status === 'reject'));
  select('fallback');
  await handle({ ...event, id: '4', text: '你好' }, text => assert.equal(text, 'fallback answer'));
  assert.ok((await read()).some(row => row.stage === 'model.route' && row.status === 'chat_fallback'));
  select('list');
  await handle({ ...event, id: '5', text: '我的提醒' }, text => assert.match(text, /没有待发送/u));
  const list = (await read()).filter(row => row.detail.callId === 'list-1');
  assert.ok(list.some(row => row.stage === 'tool.destination' && row.status === 'direct_reply'));
  assert.ok(list.every(row => row.status !== 'model_input'));
}
