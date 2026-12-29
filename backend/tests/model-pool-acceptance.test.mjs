import { applicationPool } from './application-postgres.mjs';
import { legacyAccountAuth, accountFixture, loginCookie } from './account-fixtures.mjs';
import { modelConnections } from './model-connection-fixture.mjs';
import { verdictText } from './review-packets.mjs';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, unlinkSync, rmdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { installTracing, openTraceStore } from '../agent-trace.mjs';
import { chatServer, consoleServer } from '../console-api.mjs';
import { makeFleet } from '../console-fleet.mjs';
import { ConsoleStore } from '../console-store.mjs';
import { poolCooldown, resetPoolCooldown } from '../model-pool.mjs';
import { replyRuntime, responder } from '../reply.mjs';
import { reviewReply } from '../reply-review.mjs';
import { replyFallback } from '../search-review.mjs';
import { traceDetail } from '../trace-query.mjs';
import { safetyNotice } from '../web-stream.mjs';

const options = { timeout: 10000 };

test.afterEach(resetPoolCooldown);
const fakeKeys = ['acceptance-key-primary', 'acceptance-key-backup'];
const reply = { mode: 'model', text: '固定', systemPrompt: '助手' };
const completed = text => ({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }] });
const chunk = (delta, finish_reason) => ({ choices: [{ index: 0, delta, finish_reason }] });

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

function json(res, payload, status = 200, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(payload));
}

function chat(res, content) {
  json(res, { choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }] });
}

function openSse(res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  return data => res.write(`data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
}

async function upstream(t, id, protocol, serve) {
  const requests = [];
  const faults = [];
  const origin = await listen(t, createServer(async (req, res) => {
    try {
      let raw = '';
      for await (const part of req.setEncoding('utf8')) raw += part;
      const body = JSON.parse(raw);
      requests.push(body);
      assert.equal(req.method, 'POST');
      assert.equal(req.url, protocol === 'chat' ? '/v1/chat/completions' : '/v1/responses');
      assert.equal(body.model, `model-${id}`);
      assert.equal(req.headers.authorization, `Bearer ${fakeKeys[id === 'primary' ? 0 : 1]}`);
      await serve(body, res);
    } catch (error) {
      faults.push(error);
      res.destroy();
    }
  }));
  t.after(() => { t.after(() => assert.deepEqual(faults, [])); });
  return { requests, candidate: {
    id, label: id, base: `${origin}/v1`, model: `model-${id}`, protocol, webSearch: false,
    apiKey: fakeKeys[id === 'primary' ? 0 : 1], enabled: true,
  } };
}

async function traces(t) {
  const db = await applicationPool(t);
  t.after(await installTracing(() => openTraceStore(db)));
  return db;
}

async function assertSwitch(db, reason, protocol, purposes) {
  const { rows: ids } = await db.query('SELECT id FROM trace');
  assert.equal(ids.length, 1);
  const { events } = await traceDetail(db, ids[0].id);
  const { rows: modelRequests } = await db.query("SELECT detail FROM event WHERE stage='model.request' ORDER BY seq");
  const requests = modelRequests.map(event => JSON.parse(event.detail));
  const { rows: stored } = await db.query('SELECT content FROM body');
  const bodies = stored.map(row => row.content).join('\n');
  const switches = events.filter(event => event.stage === 'model.failover' && event.status === 'switched');
  assert.equal(switches.length, 2);
  const { fromCandidateId, candidateId, reason: recordedReason, protocol: recordedProtocol } = switches[0].detail;
  assert.deepEqual([fromCandidateId, candidateId, recordedReason, recordedProtocol], ['primary', 'backup', reason, protocol]);
  assert.equal(requests[0].candidateId, 'primary');
  assert.equal(requests[0].purpose, purposes[0]);
  assert.deepEqual(requests.filter(row => row.candidateId === 'primary').map(row => row.role), ['generation', 'review']);
  assert.deepEqual(requests.filter(row => row.candidateId === 'backup').map(item => [item.candidateId, item.protocol, item.purpose]),
    purposes.map(purpose => ['backup', protocol, purpose]));
  for (const key of fakeKeys) {
    assert.equal(JSON.stringify([events, requests]).includes(key), false);
    assert.equal(bodies.includes(key), false);
  }
  if (bodies) assert.match(bodies, /\[redacted\]/u);
}

async function botTurn(t, pool, platform, text, settings = reply, knowledge) {
  const cfg = { reply: settings, [platform]: { friends: ['friend'] } };
  const answer = responder(cfg, { pool, knowledge });
  const runtime = replyRuntime(await applicationPool(t));
  const handle = runtime.handler(cfg, (text, _cfg, ...args) => answer(text, ...args), reviewReply);
  const sent = [];
  try {
    await handle({ platform, account: 'bot', kind: 'friend', chat: 'friend', sender: 'friend', id: 'turn', text },
      text => sent.push(text));
    return sent;
  } finally {
    await runtime.close();
  }
}

function post(origin, path, body, headers = {}) {
  return fetch(origin + path, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
}

async function webTurn(t, pool, question, connections = modelConnections()) {
  const answer = responder({ reply }, { pool });
  const store = { pool: await applicationPool(t), model: () => reply,
    answer: connections.observe((_settings, ...args) => answer(...args)) };
  const dir = mkdtempSync(join(tmpdir(), 'robot-pool-web-'));
  const fleet = makeFleet([], dir, store);
  t.after(async () => {
    await fleet.close();
    rmdirSync(dir);
  });
  const origin = await listen(t, chatServer({ store, channel: fleet.web, auth: await legacyAccountAuth(store.pool) }));
  const response = await post(origin, '/api/chat', { question }, { Accept: 'application/x-ndjson', Cookie: await loginCookie(origin) });
  assert.equal(response.status, 200);
  const frames = [];
  let pending = '';
  for await (const part of response.body.pipeThrough(new TextDecoderStream())) {
    pending += part;
    const lines = pending.split('\n');
    pending = lines.pop();
    for (const line of lines) frames.push(JSON.parse(line));
  }
  assert.equal(pending, '');
  return frames;
}

const modelError = { error: { message: `上游故障 ${fakeKeys.join(' ')}` } };
for (const [status, headers, reason, cooldownMs, platform] of [
  [503, {}, 'http_503', 60000, 'qq'],
  [429, { 'Retry-After': '12' }, 'http_429', 12000, 'wechat'],
  [401, {}, 'http_401', 300000, 'qq'],
  [200, {}, 'upstream_error_payload', 60000, 'wechat'],
]) {
  test(`${platform} 起手 ${reason} 后整轮锁定备选并脱敏`, options, async t => {
    const path = await traces(t);
    const a = await upstream(t, 'primary', 'responses', (_, res) => json(res, modelError, status, headers));
    const answerText = `备选正文 ${fakeKeys.join(' ')}`;
    const b = await upstream(t, 'backup', 'chat', (body, res) => {
      const system = body.messages[0].content;
      if (system.startsWith('判断当前发言人')) return chat(res, '<think>内部</think>\n```json\n{"op":"none"}\n```');
      if (system.startsWith('独立审核')) return chat(res, verdictText());
      if (system.startsWith('你负责发送前审核')) return chat(res, '<think>内部</think>ALLOW。');
      chat(res, [{ type: 'thinking', text: '隐藏' }, { type: 'text', text: answerText }]);
    });
    const started = Date.now();
    assert.deepEqual(await botTurn(t, [{ ...a.candidate, reasoningEffort: 'low' }, { ...b.candidate, reasoningEffort: 'high' }],
      platform, '以后帮我推荐一下午饭？'), [answerText]);
    assert.deepEqual([a.requests.length, b.requests.length], [2, 3]);
    assert.equal(a.requests[0].reasoning.effort, 'low');
    assert.ok(b.requests.every(body => body.reasoning_effort === 'high'));
    const expiry = poolCooldown.until(a.candidate);
    assert.ok(expiry >= started + cooldownMs && expiry <= Date.now() + cooldownMs);
    await assertSwitch(path, reason, 'chat', ['preference', 'answer', 'audit']);
  });
}

test('网页注释帧不满足 TTFT，Responses 备选输出并完成审核', options, async t => {
  const path = await traces(t);
  let sentComments = 0;
  const a = await upstream(t, 'primary', 'chat', (_, res) => {
    openSse(res);
    const heartbeat = setInterval(() => { res.write(': keep-alive\n\n'); sentComments++; }, 20);
    res.once('close', () => clearInterval(heartbeat));
  });
  a.candidate.ttftTimeoutMs = 600;
  const text = `网页备选正文 ${fakeKeys.join(' ')}`;
  const b = await upstream(t, 'backup', 'responses', (body, res) => {
    if (!body.stream) return json(res, completed(verdictText()));
    const send = openSse(res);
    send({ type: 'response.output_item.added', output_index: 0, item: { type: 'message' } });
    send({ type: 'response.output_text.delta', output_index: 0, delta: text });
    send({ type: 'response.completed', response: completed(text) });
    res.end();
  });
  const frames = await webTurn(t, [a.candidate, b.candidate], '你好');
  assert.ok(sentComments > 1);
  assert.deepEqual([a.requests.length, b.requests.length], [2, 2]);
  assert.deepEqual(frames.map(frame => frame.type), ['start', 'done']);
  assert.equal(frames.at(-1).answer, text);
  await assertSwitch(path, 'timeout', 'responses', ['answer', 'audit']);
});

test('知识库起手切换后在备选完成带引用回答与审核', options, async t => {
  const question = '审批期限';
  const excerpt = '审批期限为三天';
  const documentId = 'a'.repeat(32);
  const reference = { document_id: documentId, ordinal: 1, fingerprint: 'b'.repeat(64) };
  const a = await upstream(t, 'primary', 'responses', (_, res) => json(res, modelError, 503));
  const b = await upstream(t, 'backup', 'chat', (body, res) => {
    const system = body.messages[0].content;
    const material = JSON.parse(body.messages.at(-1).content);
    assert.equal(material.question, question);
    assert.deepEqual(material.evidence.map(({ id, excerpt }) => [id, excerpt]), [['S1', excerpt]]);
    if (system.startsWith('审核草稿')) {
      assert.equal(material.draft, `${excerpt} [S1]。 ${fakeKeys[1]}`);
      return chat(res, JSON.stringify({
        policy: 'PASS', evidence: 'SUPPORTED', issue: '', sourceIds: ['S1'], needsSearch: false, query: '',
        requirements: [{ fact: '审批期限', status: 'SUPPORTED', answer: `${excerpt} [S1]`, proof: [{ id: 'S1', quote: excerpt }] }],
      }));
    }
    chat(res, `${excerpt} [S1]。 ${fakeKeys[1]}`);
  });
  const path = await traces(t);
  let validated = 0;
  const knowledge = {
    async evidence(query, scope) {
      assert.deepEqual([query, scope], [question, question]);
      return {
        citations: [{ text: excerpt, filename: '规则.txt', ordinal: 1, url: `/v1/documents/${documentId}/chunks/1` }],
        references: [reference],
      };
    },
    async validateEvidence(references, scope) {
      assert.deepEqual(references, [reference]);
      assert.equal(scope, question);
      validated++;
      return true;
    },
  };
  const [text] = await botTurn(t, [a.candidate, b.candidate], 'qq', question, { ...reply, mode: 'knowledge' }, knowledge);
  assert.match(text, /审批期限为三天.*\[1\][\s\S]+规则\.txt/u);
  assert.deepEqual([a.requests.length, b.requests.length], [2, 2]);
  assert.equal(validated, a.requests.length + b.requests.length + 1);
  await assertSwitch(path, 'http_503', 'chat', ['knowledge_answer', 'audit']);
});

for (const outcome of ['drop', 'bad audit', 'audit refusal', 'content_filter']) {
  test(`网页接通后 ${outcome} 使用原有失败处理`, options, async t => {
    const connections = modelConnections();
    const a = await upstream(t, 'primary', 'chat', async (body, res) => {
      if (!body.stream) return chat(res, outcome === 'bad audit' ? '{"verdict":' : verdictText('POLICY_VIOLATION'));
      const send = openSse(res);
      if (outcome === 'content_filter') send(chunk({}, 'content_filter'));
      else send(chunk({ content: '待审核草稿' }));
      if (outcome === 'drop') {
        await connections.next();
        return res.destroy();
      }
      send(chunk({}, 'stop'));
      send('[DONE]');
      res.end();
    });
    const b = await upstream(t, 'backup', 'responses', (_, res) => json(res, completed('意外切换')));
    const frames = await webTurn(t, [a.candidate, b.candidate], '你好', connections);
    assert.deepEqual([a.requests.length, b.requests.length], [outcome.includes('audit') ? 2 : 1, 0]);
    assert.equal(frames.at(-1).type, 'error');
    assert.doesNotMatch(JSON.stringify(frames), /待审核草稿/u);
    assert.ok(frames.every(frame => !['delta', 'correction', 'done'].includes(frame.type)));
    if (outcome === 'content_filter' || outcome === 'audit refusal') {
      assert.equal(frames.find(frame => frame.type === 'replace')?.text, safetyNotice);
      assert.equal(frames.at(-1).message, safetyNotice);
    } else {
      assert.match(frames.at(-1).message, /暂时无法回答.*重试/u);
    }
  });
}

test('Responses 503 切换至 Chat 流式取时，审核通过且隐藏思考', options, async t => {
  const a = await upstream(t, 'primary', 'responses', (_, res) => json(res, modelError, 503));
  let time;
  const b = await upstream(t, 'backup', 'chat', (body, res) => {
    if (!body.stream) return chat(res, verdictText('ALLOW', ['R1']));
    const send = openSse(res);
    const tool = body.messages.find(message => message.role === 'tool');
    if (tool) {
      assert.equal(tool.tool_call_id, 'clock-call');
      const result = JSON.parse(tool.content);
      assert.equal(result.ok, true);
      time = result.data.dateTime;
      assert.match(time, /\d{2}:\d{2}:\d{2}/u);
      send(chunk({ reasoning_content: '隐藏推理', content: '<th' }));
      send(chunk({ content: 'ink>隐藏思考</think>现在是 ' }));
      send(chunk({ content: time }, 'length'));
    } else {
      assert.ok(body.tools.some(tool => tool.function?.name === 'get_current_time'));
      send(chunk({ tool_calls: [{ index: 0, id: 'clock-call', type: 'function',
        function: { name: 'get_current_time', arguments: '{"time' } }] }));
      send(chunk({ tool_calls: [{ index: 0, function: { arguments: 'Zone":"Asia/Shanghai"}' } }] }, 'tool_calls'));
      send('[DONE]');
    }
    res.end();
  });
  const frames = await webTurn(t, [a.candidate, b.candidate], '现在几点？');
  assert.deepEqual([a.requests.length, b.requests.length], [2, 3]);
  assert.deepEqual(frames.map(frame => frame.type), ['start', 'step', 'done']);
  assert.equal(frames.at(-1).answer, `现在是 ${time}`);
  assert.doesNotMatch(JSON.stringify(frames), /<\/?think>|隐藏/u);
});

test('全冷却时优先尝试最早到期候选，仍失败则使用标准兜底', options, async t => {
  const order = [];
  const a = await upstream(t, 'primary', 'chat', (_, res) => { order.push('primary'); json(res, modelError, 401); });
  const b = await upstream(t, 'backup', 'responses', (_, res) => { order.push('backup'); json(res, modelError, 429, { 'Retry-After': '12' }); });
  const pool = [a.candidate, b.candidate];
  assert.deepEqual(await botTurn(t, pool, 'qq', '你好'), [replyFallback.service]);
  assert.deepEqual(order, ['primary', 'backup']);
  assert.ok(poolCooldown.until(a.candidate) > poolCooldown.until(b.candidate) && poolCooldown.until(b.candidate) > Date.now());
  assert.deepEqual(await botTurn(t, pool, 'qq', '你好'), [replyFallback.service]);
  assert.deepEqual(order, ['primary', 'backup', 'backup', 'primary']);
});

async function consoleStore(t) {
  return new ConsoleStore(await applicationPool(t), randomBytes(32));
}

async function modelConsole(t, store) {
  const origin = await listen(t, consoleServer({ fleet: { ids: ['test-slot'] }, store, auth: accountFixture().auth }));
  const Cookie = await loginCookie(origin);
  return (path, data) => data === undefined
    ? fetch(origin + path, { headers: { Cookie }, signal: AbortSignal.timeout(8000) })
    : post(origin, path, data, { Cookie });
}

async function checkError(response, status, expected, secrets = fakeKeys) {
  const body = await response.text();
  assert.equal(response.status, status);
  for (const secret of secrets) assert.ok(!body.includes(secret), 'HTTP error exposed a secret');
  assert.deepEqual(JSON.parse(body), expected);
}

const candidateValidation = [
  [{ id: 'invalid id' }, 'id', '候选模型编号格式无效'],
  [{ base: 'invalid-address' }, 'base', '请输入完整的模型基础地址'],
  [{ base: 'http://127.0.0.1/?key=' + fakeKeys[1] }, 'base', '模型地址应为 HTTP 或 HTTPS 基础路径'],
  [{ model: '' }, 'model', '请输入有效的模型名称'],
  [{ label: 1 }, 'label', '候选模型名称需要填写文本'],
  [{ label: '字'.repeat(61) }, 'label', '候选模型备注最多 60 字'],
  [{ protocol: 'unknown' }, 'protocol', '协议仅支持 chat 或 responses'],
  [{ reasoningEffort: 'unknown' }, 'reasoningEffort', '请选择有效的推理强度'],
  [{ reasoningEffort: null }, 'reasoningEffort', '请选择有效的推理强度'],
  [{ ttftTimeoutMs: true }, 'ttftTimeoutMs', '首字超时需为 3000–120000 毫秒的整数'],
  [{ ttftTimeoutMs: 2999 }, 'ttftTimeoutMs', '首字超时需为 3000–120000 毫秒的整数'],
  [{ apiKey: { value: fakeKeys[1] } }, 'apiKey', 'API Key 需要填写文本'],
  [{ apiKey: fakeKeys[1] + '\ninvalid' }, 'apiKey', 'API Key 格式无效'],
];

test('模型设置 422 返回原文及结构化字段，拒绝时不泄露密钥或修改设置', options, async t => {
  const store = await consoleStore(t);
  const request = await modelConsole(t, store);
  const before = await store.model();
  const { revision } = before;
  const first = { id: 'primary', base: 'http://127.0.0.1:1/v1', model: 'demo', apiKey: fakeKeys[0] };
  const second = { ...first, id: 'backup', apiKey: fakeKeys[1] };
  const save = data => request('/api/model/save', { ...reply, revision, pool: [first, second], ...data });
  const probe = data => request('/api/model/test', { revision, ...data });

  const generalValidation = [
    [{ mode: 'unknown' }, 'mode', '请选择回复模式'],
    [{ text: '' }, 'text', '固定回复需为 1–1500 字'],
    [{ systemPrompt: '字'.repeat(2001) }, 'systemPrompt', '系统提示词需要填写有效文本，最多 2000 字'],
    [{ pool: Array(11).fill(first) }, 'pool', '最多支持配置 10 个候选模型'],
    [{ pool: [{ ...first, enabled: false }] }, 'pool', '请至少启用一个候选模型'],
  ];
  for (const [input, field, message] of generalValidation) {
    await checkError(await save(input), 422, { message, field });
  }
  await checkError(await probe({ systemPrompt: false, candidate: second }), 422, {
    message: '系统提示词需要填写有效文本，最多 2000 字', field: 'systemPrompt',
  });
  await checkError(await probe({ pool: [first, second], candidateId: 'missing' }), 422, {
    message: '未找到要测试的候选模型', field: 'pool',
  });
  await checkError(await save({ pool: [first, second, second] }), 422, {
    message: '候选模型编号重复', field: 'id', candidateIndex: 2, candidateId: 'backup',
  });
  await checkError(await save({ pool: [first, null] }), 422, {
    message: '候选模型格式无效', field: 'pool', candidateIndex: 1,
  });
  await checkError(await probe({ candidate: [second] }), 422, {
    message: '候选模型格式无效', field: 'pool', candidateIndex: 0,
  });
  for (const [input, field, message] of candidateValidation) {
    const candidate = { ...second, ...input };
    const pool = [first, candidate];
    const expected = { message, field, candidateIndex: 1, ...(field === 'id' ? {} : { candidateId: 'backup' }) };
    await checkError(await save({ pool }), 422, expected);
    await checkError(await probe({ pool, candidateId: candidate.id }), 422, expected);
    await checkError(await probe({ candidate }), 422, { ...expected, candidateIndex: 0 });
  }
  for (const id of [undefined, 123]) {
    await checkError(await save({ pool: [first, { ...second, id, model: '' }] }), 422, {
      message: '请输入有效的模型名称', field: 'model', candidateIndex: 1,
    });
  }
  const legacyModelError = { message: '请输入有效的模型名称', field: 'model', candidateIndex: 0 };
  await checkError(await save({ ...first, pool: undefined, model: '' }), 422, legacyModelError);
  await checkError(await probe({ ...first, model: '' }), 422, legacyModelError);
  await checkError(await request('/api/bots/test-slot/toggle', { enabled: 'true', apiKey: fakeKeys[0] }), 422, {
    message: '请选择开启或关闭',
  });
  await checkError(await request('/api/bots/test-slot/clear-memory', { apiKey: fakeKeys[1] }), 422, {
    message: '请确认清理记忆',
  });
  assert.deepEqual(await store.model(), before);
});

test('管理 API 离线添加候选并重排，改址和测试失败不写库，公开响应不含密钥', options, async t => {
  const store = await consoleStore(t);
  const a = await upstream(t, 'primary', 'responses', (_, res) => res.destroy());
  const b = await upstream(t, 'backup', 'chat', (_, res) => chat(res, 'OK'));
  const request = await modelConsole(t, store);
  const save = (revision, pool) => request('/api/model/save', { ...reply, revision, pool });
  assert.equal((await save(0, [a.candidate])).status, 200);
  const initial = await store.model();
  poolCooldown.markFailure(a.candidate, { status: 401, reason: 'http_401' });
  const primary = { ...a.candidate, apiKey: '', reasoningEffort: 'provider_default' };
  const backup = { ...b.candidate, reasoningEffort: 'low' };
  const saved = await save(1, [backup, primary]);
  assert.equal(saved.status, 200);
  assert.deepEqual([a.requests.length, b.requests.length], [0, 0]);
  assert.equal(poolCooldown.until(a.candidate), 0);
  const stored = await store.model();
  assert.equal(stored.revision, 2);
  assert.deepEqual(stored.pool.map(item => item.id), ['backup', 'primary']);
  assert.deepEqual(stored.pool.map(item => item.reasoningEffort), ['low', 'provider_default']);
  const ciphertexts = stored.pool.map(item => item.secret);
  assert.ok(ciphertexts.every(value => value && fakeKeys.every(key => !value.includes(key))));
  assert.equal(ciphertexts[1], initial.pool[0].secret);
  assert.equal(new Set(ciphertexts).size, 2);
  const moved = { ...primary, base: b.candidate.base };
  const keyError = { message: '更换基础地址后请重新输入 API Key', field: 'apiKey', candidateId: 'primary' };
  const hidden = [...fakeKeys, ...ciphertexts];
  await checkError(await save(2, [b.candidate, moved]), 422, { ...keyError, candidateIndex: 1 }, hidden);
  await checkError(await request('/api/model/test', { revision: 2, candidate: moved }), 422, {
    ...keyError, candidateIndex: 0,
  }, hidden);
  assert.deepEqual(await store.model(), stored);
  assert.deepEqual([a.requests.length, b.requests.length], [0, 0]);
  await checkError(await request('/api/model/test', { revision: 2, candidate: primary }), 502, {
    message: '模型连接测试失败，请检查地址、模型名称、协议和 API Key',
  }, hidden);
  assert.deepEqual(await store.model(), stored);
  assert.deepEqual([a.requests.length, b.requests.length], [1, 0]);
  const healthy = await request('/api/model/test', { revision: 2, candidate: { ...backup, apiKey: '' } });
  assert.equal(healthy.status, 200);
  const probe = await healthy.json();
  assert.equal(probe.candidateId, 'backup');
  assert.equal(probe.execution.reasoningStatus, 'unconfirmed');
  assert.equal(b.requests[0].reasoning_effort, 'low');
  assert.equal(Object.hasOwn(a.requests[0], 'reasoning'), false);
  assert.deepEqual([a.requests.length, b.requests.length], [1, 1]);
  assert.deepEqual(await store.model(), stored);
  const get = await request('/api/model');
  assert.equal(get.status, 200);
  for (const model of [await saved.json(), await get.json(), store.publicModel(stored)]) {
    assert.deepEqual(model.pool.map(item => [item.id, item.hasKey]), [['backup', true], ['primary', true]]);
    assert.doesNotMatch(JSON.stringify(model), /"(?:secret|apiKey)"/u);
    for (const value of [...fakeKeys, ...ciphertexts]) assert.equal(JSON.stringify(model).includes(value), false);
  }
});
