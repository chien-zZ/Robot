import { deliveryPacket } from './review-packets.mjs';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { taskLeaseMs } from '../web-task-owner.mjs';
import { taskContinuationName, taskPlanName } from '../task-plan.mjs';
import { scoreRecovery } from '../eval/e5-recovery-score.mjs';
import { accountFixture, adminLogin, loginCookie } from './account-fixtures.mjs';
import { applicationPool } from './application-postgres.mjs';
import { packet } from './knowledge-handoff-fixture.mjs';
import { frames } from './web-answer-delivery-fixture.mjs';
import { recoveryPhase } from './eval-e5-recovery-observation.mjs';

const childPath = fileURLToPath(new URL('./web-task-resume-process.mjs', import.meta.url));
export const goal = '请测量样本、核对测量并报告结果。';
const unrelated = '换个话题，问候一下。';
export const supply = '继续测量任务，样本号是 17。';
export const resume = '请继续原来的测量任务。';
const cancel = '取消刚才的核对任务。';
const supplementPlan = '样本号是 19，请只补核对方案。';
const handbook = '请执行值班手册条款核对任务。';
const handbookResume = '继续刚才的值班手册核对任务。';
const missing = [{ id: 'sample', label: '样本编号' }];
const references = new Map([[supply, '测量'], [resume, '测量'], [cancel, '核对'],
  [supplementPlan, '核对方案'], [handbookResume, '值班手册'], ['请继续。', '']]);

function graph(intent = 'execute') {
  return { goal, ...(intent === 'execute' && { mode: intent }), missing, steps: [
    { id: 'measure', goal: '测量样本', capability: 'measure_sample', dependsOn: [],
      inputs: intent === 'execute' ? [] : [{ source: 'missing', ref: 'sample' }], criterion: '返回测量值',
      ...(intent === 'execute' && { arguments: { sample: { source: 'missing', ref: 'sample' } } }) },
    { id: 'check', goal: '核对测量', capability: 'confirm_sample', dependsOn: ['measure'],
      inputs: [], criterion: '返回核对值',
      ...(intent === 'execute' && { arguments: { sample: { source: 'result', ref: 'measure', path: ['sample'] } } }) },
  ] };
}

function handbookGraph() {
  return { mode: 'execute', goal: handbook, missing: [], steps: [{
    id: 'manual', goal: '检索手册条款', capability: 'consult_knowledge', dependsOn: [],
    inputs: [], arguments: {}, criterion: '取得手册原文',
  }] };
}

export async function modelServer(t, protocol, getTask, { complete = false, pauseSynthesis = false } = {}) {
  const calls = [], modelCalls = [], syntheses = [];
  const entered = Promise.withResolvers(), handbookSynthesis = Promise.withResolvers(), releaseHandbook = Promise.withResolvers();
  const sampleSynthesis = Promise.withResolvers(), releaseSample = Promise.withResolvers();
  let evidenceReads = 0, staleEvidence = false;
  const server = createServer(async (req, res) => {
    try {
      if (req.url === '/evidence') {
        evidenceReads++;
        return res.end('值班手册登记容量为 34。');
      }
      if (req.url === '/validate') return res.end(JSON.stringify(!staleEvidence));
      const data = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
      if (req.url === '/tool') {
        calls.push(data);
        if (data.name === 'confirm_sample' && !complete) {
          entered.resolve();
          return;
        }
        res.end(JSON.stringify({ sample: data.sample, value: 34, ...(data.name === 'confirm_sample' && { confirmed: true }) }));
        return;
      }
      assert.equal(req.url, protocol === 'chat' ? '/chat/completions' : '/responses');
      const input = (data.messages ?? data.input).at(-1).content;
      const tools = (data.tools ?? []).map(item => (item.function ?? item).name);
      modelCalls.push({ input, tools });
      let response;
      const decision = (name, payload) => packet(protocol, '', [{ name, id: 'decision', args: JSON.stringify(payload) }]);
      if (tools.length && input.includes(handbook)) {
        assert.ok(tools.includes('consult_knowledge'));
        response = decision(taskPlanName, handbookGraph());
      } else if (tools.length && (input.includes(goal) || input.includes('请先规划核对方案'))) {
        response = decision(taskPlanName, graph(input.includes(goal) ? 'execute' : 'plan'));
      } else if (tools.includes(taskContinuationName) && references.has(input)) {
        response = decision(taskContinuationName, input === '请继续。' ? { id: '', action: 'clarify', reference: '', values: [] }
          : { id: await getTask(input), action: input === cancel ? 'cancel' : 'resume', reference: references.get(input),
            values: input.includes(supply) ? [{ slot: 'sample', source: '17', value: 17 }]
              : input.includes(supplementPlan) ? [{ slot: 'sample', source: '19', value: 19 }] : [] });
      } else if (tools.length) response = packet(protocol, '你好。', []);
      else {
        const material = JSON.parse(input);
        if (material.executionRequest) response = packet(protocol, 'EXECUTE', [], { stream: false });
        else if (material.draft) response = packet(protocol, deliveryPacket(material), [], { stream: false });
        else if (material.originalTask === handbook) {
          handbookSynthesis.resolve();
          await releaseHandbook.promise;
          response = packet(protocol, '值班手册登记容量为 34。[S1]', [], { stream: false });
        } else {
          syntheses.push({ ...material, path: req.url });
          const [measure, check] = material.taskExecution;
          assert.equal(measure.status, 'completed');
          assert.equal(check.status, complete ? 'completed' : 'blocked');
          if (pauseSynthesis && syntheses.length === 1) {
            sampleSynthesis.resolve();
            await releaseSample.promise;
          }
          const answer = complete
            ? `样本 ${measure.data.sample} 的测量值为 ${measure.data.value}，核对值为 ${check.data.value}，${check.data.confirmed ? '核对通过' : '核对失败'}。`
            : `样本测量值为 ${measure.data.value}。核对结果未确认。`;
          response = packet(protocol, answer, [], { stream: false });
        }
      }
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      t.diagnostic(error.stack);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { releaseHandbook.resolve(); releaseSample.resolve(); server.closeAllConnections(); server.close(); });
  return { base: `http://127.0.0.1:${server.address().port}`, calls, modelCalls, syntheses, entered: entered.promise,
    sampleSynthesis: sampleSynthesis.promise,
    handbookSynthesis: handbookSynthesis.promise, releaseHandbook: releaseHandbook.resolve,
    evidenceReads: () => evidenceReads, invalidate: () => { staleEvidence = true; } };
}

export async function testAccount(pool) {
  const admin = accountFixture().users.get('admin@example.test');
  await pool.query(`INSERT INTO console_accounts(id,email,role,password_hash) VALUES ($1,$2,'admin',$3)`,
    [admin.id, admin.email, admin.password_hash]);
  return admin.id;
}

export async function launch(t, pool, protocol, modelBase, login = adminLogin, { pauseAfterFirstReceipt = false, recovery, timeoutMs } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'echo-task-http-'));
  const options = { directory, protocol, database: pool.options.database, modelBase, pauseAfterFirstReceipt, recovery, timeoutMs };
  const server = fork(childPath, [JSON.stringify(options)],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(server, 'exit');
  const kill = async () => {
    if (server.exitCode === null && server.signalCode === null) server.kill('SIGKILL');
    await exited;
  };
  t.after(async () => { await kill(); await rmdir(directory); });
  const origin = await Promise.race([once(server, 'message').then(([origin]) => origin),
    exited.then(result => assert.fail(`Backend stopped before listening: ${result}`))]);
  const firstReceipt = pauseAfterFirstReceipt ? once(server, 'message').then(([message]) => message) : undefined;
  const cookie = await loginCookie(origin, login);
  const request = (path, body, stream = false) => fetch(origin + path, {
    method: body ? 'POST' : 'GET', signal: t.signal,
    headers: { origin, cookie, 'content-type': 'application/json',
      ...(stream && { accept: 'application/x-ndjson; progress=1' }) }, body: body && JSON.stringify(body),
  });
  return { pid: server.pid, firstReceipt, kill, request, send: (question, threadId, requestId = randomUUID()) =>
    request('/api/chat', { question, threadId, requestId, lifecycle: 'durable' }, true) };
}

export async function consume(connection, question, threadId, requestId) {
  const events = await Array.fromAsync(frames(await connection.send(question, threadId, requestId)));
  assert.equal(events.at(-1)?.type, 'done', JSON.stringify(events));
  return { thread: events[0].threadId, request: events[0].id, answer: events.at(-1).answer };
}

async function compete(connections, thread, model) {
  const events = connections.map(() => randomUUID());
  const responses = await Promise.all(connections.map((connection, index) => connection.send(supply, thread, events[index])));
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
  const winner = responses.findIndex(response => response.ok);
  const stream = Array.fromAsync(frames(responses[winner]));
  stream.catch(() => {});
  await Promise.race([model.entered, stream.then(result => assert.fail(JSON.stringify(result)))]);
  return { owner: connections[winner], observer: connections[1 - winner], event: events[winner], stream };
}

export async function assertInterrupted(connection, resource, thread) {
  for (const path of [resource, resource + '/resume']) {
    const { request, thread: snapshot, retryable } = await (await connection.request(path)).json();
    assert.deepEqual([request.status, snapshot.status, retryable], ['interrupted', 'interrupted', false]);
    assert.match(request.error, /发送新消息继续/u);
  }
  const history = await (await connection.request('/api/chat/history?lifecycle=durable&threadId=' + thread)).json();
  const entry = history.requests.find(item => resource.endsWith(item.id));
  assert.deepEqual([entry.status, entry.retryable, entry.answer], ['interrupted', false, null]);
  const threads = await (await connection.request('/api/chat/threads?lifecycle=durable')).json();
  assert.equal(threads.threads.find(item => item.id === thread).status, 'interrupted');
}

async function assertOutOfScope(t, pool, protocol, model, connection, thread) {
  const email = 'task-other@example.test';
  await pool.query(`INSERT INTO console_accounts(id,email,role,password_hash)
    SELECT $1,$2,'user',password_hash FROM console_accounts WHERE email=$3`, [randomUUID(), email, adminLogin.email]);
  const foreign = await launch(t, pool, protocol, model.base, { ...adminLogin, email });
  assert.equal((await foreign.send(supply, thread)).status, 404);
  for (const client of [foreign, connection]) {
    const previous = model.modelCalls.length;
    assert.equal((await consume(client, supply)).answer, '你好。');
    const calls = model.modelCalls.slice(previous);
    assert.equal(calls.length, 2);
    assert.ok(calls.every(call => !call.tools.includes(taskContinuationName)));
  }
}

export function registerUnresolvedRecovery(protocol, observe = () => {}) {
  test(`${protocol} restores scoped input and execution across process replacement`, { timeout: 50000 }, async t => {
    const pool = await applicationPool(t);
    await testAccount(pool);
    const getTasks = async () => (await pool.query('SELECT * FROM web_tasks ORDER BY origin_id')).rows;
    const model = await modelServer(t, protocol, async question => {
      const intent = question.includes(cancel) || question.includes(supplementPlan) ? 'plan' : 'execute';
      return (await getTasks()).find(task => task.intent === intent &&
        (task.state === 'paused' || (task.state === 'running' && task.expires_at <= new Date()))).id;
    });
    const first = await launch(t, pool, protocol, model.base);
    const opened = await consume(first, goal);
    assert.match(opened.answer, /样本编号/u);
    const { thread } = opened;
    assert.equal((await getTasks())[0].state, 'paused');
    assert.deepEqual(model.calls, []);
    await first.kill();

    const second = await launch(t, pool, protocol, model.base);
    await assertOutOfScope(t, pool, protocol, model, second, thread);
    await consume(second, '请先规划核对方案。', thread);
    const before = await getTasks();
    assert.equal((await consume(second, unrelated, thread)).answer, '你好。');
    assert.match((await consume(second, '请继续。', thread)).answer, /请说明/u);
    assert.deepEqual(await getTasks(), before);
    assert.match((await consume(second, supplementPlan, thread)).answer, /任务建议（尚未执行）.*19/su);
    assert.deepEqual(model.calls, []);
    await consume(second, '请先规划核对方案。', thread);
    const contender = await launch(t, pool, protocol, model.base);
    assert.equal((await contender.request('/api/chat/threads', {})).status, 200);
    const { owner, observer: third, event, stream } = await compete([second, contender], thread, model);
    const resource = '/api/chat/requests/' + event;
    const live = await (await third.request(resource)).json();
    assert.equal(live.request.status, 'running');
    assert.equal((await third.send(resume, thread)).status, 409);
    await owner.kill();
    await stream.catch(() => {});

    await delay(taskLeaseMs + 50, undefined, { signal: t.signal });
    const expired = await getTasks();
    await assertInterrupted(third, resource, thread);
    assert.equal((await pool.query('SELECT status FROM web_requests WHERE id=$1', [event])).rows[0].status, 'running');
    assert.deepEqual(await getTasks(), expired);
    const beforeUnrelated = model.modelCalls.length;
    assert.equal((await consume(third, unrelated, thread)).answer, '你好。');
    assert.equal(model.modelCalls.length - beforeUnrelated, 2);
    assert.deepEqual(await getTasks(), expired);
    const checkpoint = await recoveryPhase(pool, model, third, opened);
    const beforeRecovery = { tools: model.calls.length, provider: model.modelCalls.length, started: performance.now() };
    const recovered = await consume(third, resume, thread);
    const recovery = { repeatedToolCalls: model.calls.length - beforeRecovery.tools,
      providerCalls: model.modelCalls.length - beforeRecovery.provider, elapsedMs: Math.round(performance.now() - beforeRecovery.started) };
    assert.equal(recovery.repeatedToolCalls, 0);
    assert.match(recovered.answer, /测量值为 34.*核对结果未确认/u);
    assert.deepEqual(model.calls, [{ name: 'measure_sample', sample: 17 }, { name: 'confirm_sample', sample: 17 }]);
    const { request, retryable } = await (await third.request(resource)).json();
    assert.deepEqual([request.status, retryable], ['interrupted', false]);
    assert.equal((await third.request(resource + '/retry', {})).status, 409);
    assert.equal((await third.send(supply, thread, event)).headers.get('content-type').includes('json'), true);
    assert.equal((await third.send('改写事件', thread, event)).status, 409);
    assert.match((await consume(third, cancel, thread)).answer, /已取消/u);
    const tasks = await getTasks();
    assert.deepEqual(tasks.filter(task => task.intent === 'plan').map(task => task.state).sort(), ['cancelled', 'closed']);
    assert.deepEqual(tasks.find(task => task.intent === 'execute').inputs.sample, { value: 17, source: '17', requestId: event });
    assert.equal(tasks.find(task => task.intent === 'execute').state, 'closed');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM web_task_attempts WHERE receipt IS NULL')).rows[0].n, 1);
    const observed = { protocol, kind: 'unresolved', ...recovery, opened, supplyId: event, final: recovered, before: checkpoint,
      after: await recoveryPhase(pool, model, third, opened), pids: [owner.pid, third.pid] };
    const score = scoreRecovery(observed);
    t.diagnostic('E5_RECOVERY_V1 ' + JSON.stringify({ protocol, ...recovery, ...score }));
    observe(t, observed, score);
    assert.deepEqual(score.failures, []);
  });
}

for (const protocol of import.meta.main ? ['chat', 'responses'] : []) {
  registerUnresolvedRecovery(protocol);
  test(`${protocol} rejects revoked sessions, invalidated knowledge and exhausted task budgets`, { timeout: 50000 }, async t => {
    const pool = await applicationPool(t);
    const account = await testAccount(pool);
    const model = await modelServer(t, protocol, async question => (await pool.query('SELECT id FROM web_tasks WHERE goal=$1',
      [question.includes(handbookResume) ? handbook : goal])).rows[0].id);
    const first = await launch(t, pool, protocol, model.base);
    const original = randomUUID();
    const active = await first.send(handbook, undefined, original);
    const stream = frames(active);
    const { value: start } = await stream.next();
    const receiving = Array.fromAsync(stream);
    receiving.catch(() => {});
    await Promise.race([model.handbookSynthesis, receiving.then(result => assert.fail(JSON.stringify(result)))]);
    assert.equal(model.evidenceReads(), 1);
    const { threadId } = start;
    const second = await launch(t, pool, protocol, model.base);
    await pool.query('UPDATE console_accounts SET credential_version=credential_version+1 WHERE id=$1', [account]);
    assert.equal((await second.send(handbookResume, threadId)).status, 401);
    model.releaseHandbook();
    const revoked = await receiving;
    assert.ok(revoked.every(frame => frame.type !== 'done' && !JSON.stringify(frame).includes('容量为 34')));
    assert.equal((await pool.query('SELECT status FROM web_requests WHERE id=$1', [original])).rows[0].status, 'failed');
    await first.kill();
    model.invalidate();
    const third = await launch(t, pool, protocol, model.base);
    const stale = await consume(third, handbookResume, threadId);
    assert.match(stale.answer, /未能完成/u);
    assert.doesNotMatch(stale.answer, /34|资料来源/u);
    assert.equal(model.evidenceReads(), 1);
    const paused = await consume(third, goal);
    await pool.query(`UPDATE web_tasks SET budget=jsonb_set(budget,'{model,generated}',budget->'model'->'limit')
      WHERE origin_id=$1`, [paused.request]);
    const exhausted = async () => (await pool.query('SELECT version,state,budget FROM web_tasks WHERE origin_id=$1', [paused.request])).rows[0];
    const unchanged = await exhausted();
    for (let retry = 0; retry < 2; retry++) {
      const before = model.modelCalls.length;
      const blocked = await Array.fromAsync(frames(await third.send(supply, paused.thread)));
      assert.match(blocked.at(-1)?.message, /额度已用完/u);
      assert.equal(model.modelCalls.length - before, 1);
      assert.deepEqual(await exhausted(), unchanged);
    }
    assert.deepEqual(model.calls, []);
  });

  test(`${protocol} stops an active task from a different Web process`, { timeout: 30000 }, async t => {
    const pool = await applicationPool(t);
    await testAccount(pool);
    const model = await modelServer(t, protocol, async () => (await pool.query('SELECT id FROM web_tasks')).rows[0].id);
    const [owner, observer] = await Promise.all([launch(t, pool, protocol, model.base), launch(t, pool, protocol, model.base)]);
    const paused = await consume(owner, goal);
    const event = randomUUID();
    const received = Array.fromAsync(frames(await owner.send(supply, paused.thread, event)));
    received.catch(() => {});
    await Promise.race([model.entered, received.then(result => assert.fail(JSON.stringify(result)))]);
    const path = '/api/chat/requests/' + event;
    const stopped = await (await observer.request(path + '/stop', {})).json();
    assert.deepEqual([stopped.request.status, stopped.request.answer, stopped.retryable], ['cancelled', null, false]);
    const events = await received;
    assert.ok(events.every(frame => frame.type !== 'done'));
    assert.equal((await pool.query('SELECT state FROM web_tasks')).rows[0].state, 'cancelled');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM web_task_attempts')).rows[0].n, 2);
    assert.deepEqual(model.calls, [{ name: 'measure_sample', sample: 17 }, { name: 'confirm_sample', sample: 17 }]);
  });
}
