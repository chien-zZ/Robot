import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { installTracing, openTraceStore, record, traced } from '../agent-trace.mjs';
import { replyRuntime, responder } from '../reply.mjs';
import { reviewReply } from '../reply-review.mjs';

test('即使进程启用 LangSmith，Agent 模型和工具仍使用本地追踪', () => {
  const fixture = `
    import assert from 'node:assert/strict';
    import { getCurrentRunTree } from 'langsmith/traceable';
    import { runResponseAgent } from './response-agent.mjs';
    let round = 0;
    const reply = await runResponseAgent({
      messages: [{ role: 'user', content: 'fixture' }],
      generate: async () => {
        assert.notEqual(getCurrentRunTree(true)?.tracingEnabled, true);
        return round++ ? 'done' : [{ name: 'fixture_tool', id: 'one', args: {} }];
      },
      runTool: async () => {
        assert.notEqual(getCurrentRunTree(true)?.tracingEnabled, true);
        return { output: 'fixture result' };
      },
    });
    assert.equal(reply, 'done');
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', fixture], {
    cwd: new URL('../', import.meta.url),
    env: { ...process.env, LANGSMITH_TRACING: 'true', LANGSMITH_ENDPOINT: 'http://127.0.0.1:1' },
  });
});

test('追踪库写锁期间不清除会话或偏好，重试后删除采集正文', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'robot-trace-clear-'));
  const path = join(directory, 'trace.sqlite3');
  const store = openTraceStore(path);
  const stop = installTracing(() => store);
  const other = new DatabaseSync(path);
  const runtime = replyRuntime(':memory:');
  t.after(async () => {
    await runtime.close();
    other.close();
    stop();
    store.close();
    rmSync(directory, { recursive: true });
  });
  const config = { reply: { mode: 'model' }, qq: { friends: ['friend'] } };
  const handle = runtime.handler(config, async () => '收到', undefined, 'qq');
  const event = { platform: 'qq', account: 'bot', kind: 'friend', chat: 'friend', sender: 'friend' };
  const sent = [];
  const send = (id, text) => handle({ ...event, id, text }, reply => { sent.push(reply); });
  await send('1', '记住我的饮品：茶');
  await send('2', '周五见');
  const count = () => other.prepare('SELECT count(*) AS n FROM body').get().n;
  assert.ok(count() > 0);
  other.exec('BEGIN IMMEDIATE');
  try {
    await assert.rejects(runtime.clearMemory(event, async () => {}), { status: 503 });
    await send('3', '忘记我的饮品');
    assert.match(sent.at(-1), /偏好未遗忘/u);
    assert.notEqual(runtime.transcript(event).length, 0);
    assert.ok(count() > 0);
  } finally {
    other.exec('ROLLBACK');
  }
  await send('4', '查看我的偏好');
  assert.match(sent.at(-1), /饮品：茶/u);
  await send('5', '忘记我的饮品');
  assert.match(sent.at(-1), /已忘记/u);
  assert.equal(count(), 0);
  await runtime.clearMemory(event, async () => {});
  assert.deepEqual(runtime.transcript(event), []);
});

test('模型 HTTP、工具回传、审核和回执共享追踪，正文默认保存并按 TTL 清理', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'robot-trace-'));
  const path = join(directory, 'trace.sqlite3');
  let now = 1000;
  const store = openTraceStore(path, { now: () => now, ttl: 1000 });
  const reader = new DatabaseSync(path, { readOnly: true });
  const read = () => reader.prepare('SELECT event.*,body.content FROM event LEFT JOIN body USING(id) ORDER BY event.rowid').all()
    .map(row => ({ ...row, detail: JSON.parse(row.detail), content: row.content && JSON.parse(row.content) }));
  const stopTracing = installTracing(() => store);
  t.after(() => {
    stopTracing();
    reader.close();
    store.close();
    rmSync(directory, { recursive: true });
  });
  const config = { reply: { mode: 'model', systemPrompt: 'support' }, qq: { friends: ['friend'] } };
  const answer = responder(config, { LLM_BASE_URL: 'https://api.nbility.ai/v1', LLM_MODEL: 'sim', LLM_API_KEY: 'private-secret' });
  const request = { type: 'function_call', call_id: 'clock-1', name: 'get_current_time', arguments: '{}' };
  const unknown = { ...request, name: 'unavailable_tool' };
  let round = 0;
  let scenario = 'clock';
  const completed = (...output) => Response.json({ id: 'provider-1', status: 'completed', output });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const data = JSON.parse(options.body);
    if (url.endsWith('/responses')) {
      if (data.instructions?.includes('只返回一个判定词')) {
        const verdict = scenario === 'reminder' ? 'REJECTED' : 'ALLOW';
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
    const text = data.messages[0].content.includes('只返回一个判定词')
      ? scenario === 'reminder' ? 'REJECTED' : 'ALLOW'
      : 'fallback answer';
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: text } }] });
  });
  const runtime = replyRuntime(':memory:');
  t.after(() => runtime.close());
  const handle = runtime.handler(config, (text, current, ...args) => answer(text, ...args), reviewReply, 'qq-01');
  const event = { platform: 'qq', account: 'bot', kind: 'friend', chat: 'friend', sender: 'friend', id: '1', text: '现在几点？' };
  const sent = [];
  await handle(event, text => { sent.push(text); record('delivery', 'confirmed'); });
  assert.deepEqual(sent, ['answer']);
  const rows = read();
  const get = stage => rows.find(row => row.stage === stage);
  const model = rows.filter(row => row.stage === 'model.request');
  assert.equal(model.length, 3);
  assert.equal(rows.filter(row => row.stage === 'agent.before_model').length, 3);
  assert.equal(get('agent.wrap_tool_call').detail.tool, request.name);
  assert.match(model[0].content.instructions, /support/u);
  assert.deepEqual(get('tool.request').content, request);
  assert.equal(get('tool.result').content.ok, true);
  assert.deepEqual(get('tool.destination').content, model[1].content.input.at(-1));
  assert.equal(get('tool.destination').detail.nextAttempt, model[1].detail.attempt);
  assert.equal(model[2].detail.purpose, 'audit');
  assert.equal(get('delivery').status, 'confirmed');
  assert.equal(new Set(rows.map(row => row.trace_id)).size, 1);
  assert.doesNotMatch(JSON.stringify(rows), /private-secret/u);
  await traced('qq', 'qq-01', null, () => record('reply', 'ready', {}, 'next request'));
  assert.equal(read().filter(row => row.stage === 'reply').at(-1).content, 'next request');
  now += 1001;
  store.purge();
  assert.equal(read().find(row => row.stage === 'tool.result').body_status, 'expired');
  assert.equal(reader.prepare('SELECT count(*) AS n FROM body').get().n, 0);

  await verifyDestinations(read, handle, event, next => { scenario = next; });
});

async function verifyDestinations(read, handle, event, select) {
  select('unknown');
  await handle({ ...event, id: '2' }, () => {});
  assert.ok(read().some(row => row.stage === 'tool.admission' && row.status === 'invalid_call_or_tool'));
  select('reminder');
  await handle({ ...event, id: '3', text: '2099-11-25 12:00 提醒我取件' }, text => assert.equal(text, '这次没能完成查询，请稍后再试。'));
  assert.ok(read().some(row => row.stage === 'tool.destination' && row.status === 'pending_commit'));
  assert.ok(read().some(row => row.stage === 'reminder' && row.status === 'audit_cancelled'));
  assert.ok(read().some(row => row.stage === 'reply' && row.status === 'fallback'));
  select('fallback');
  await handle({ ...event, id: '4', text: '你好' }, text => assert.equal(text, 'fallback answer'));
  assert.ok(read().some(row => row.stage === 'model.route' && row.status === 'chat_fallback'));
  select('list');
  await handle({ ...event, id: '5', text: '我的提醒' }, text => assert.match(text, /没有待发送/u));
  const list = read().filter(row => row.detail.callId === 'list-1');
  assert.ok(list.some(row => row.stage === 'tool.destination' && row.status === 'direct_reply'));
  assert.ok(list.every(row => row.status !== 'model_input'));
}
