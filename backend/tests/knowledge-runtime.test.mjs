import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { knowledgeToolName } from '../assistant-tools.mjs';
import { knowledgeWorkers } from '../knowledge-workers.mjs';
import { knowledgePython, knowledgeRuntime } from '../knowledge-runtime.mjs';
import { applicationPool } from './application-postgres.mjs';
import { durableReview, fixture as modelFixture, packet } from './knowledge-handoff-fixture.mjs';

const childProgram = String.raw`
  import { writeSync } from 'node:fs';
  function send(metadata, body = Buffer.alloc(0)) {
    const header = Buffer.from(JSON.stringify(metadata)), sizes = Buffer.alloc(8);
    sizes.writeUInt32BE(header.length);
    sizes.writeUInt32BE(body.length, 4);
    process.stdout.write(sizes.subarray(0, 3));
    process.stdout.write(Buffer.concat([sizes.subarray(3), header, body]));
  }
  let pending = Buffer.alloc(0);
  process.stdin.on('data', chunk => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 8) {
      const end = 8 + pending.readUInt32BE(), size = end + pending.readUInt32BE(4);
      if (pending.length < size) break;
      const request = JSON.parse(pending.subarray(8, end)), body = pending.subarray(end, size);
      pending = pending.subarray(size);
      if (request.cleanup) writeSync(2, 'owner\n');
      else if (request.path === '/hang') writeSync(2, 'active\n');
      else if (request.path === '/upload') { writeSync(2, 'committed\n'); process.exit(1); }
      else if (request.path === '/truncated') { writeSync(1, Buffer.from([0, 0, 0])); process.exit(1); }
      else if (request.path === '/oversized') writeSync(1, Buffer.from('000000080fffffff', 'hex'));
      else if (request.path.startsWith('/v1/evidence/')) {
        const reply = JSON.parse(process.argv[2])[request.path.split('/').at(-1)];
        if (reply.hang) writeSync(2, 'evidence-active\n');
        else send({ id: request.id, status: reply.status, headers: {} }, Buffer.from(reply.body));
      }
      else send({ id: request.id, status: 200, headers: request.headers }, body);
    }
  });
  if (process.argv[1] !== 'stall') send({ ready: true });
`;

function fixture(t, mode) {
  const children = [];
  const events = new EventEmitter();
  const workers = knowledgeWorkers(() => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', childProgram, mode ?? 'ready'], { windowsHide: true });
    if (mode === 'eof') child.stdout = child.stdout.pipe(new PassThrough());
    createInterface({ input: child.stderr }).on('line', marker => child.emit('marker:' + marker));
    children.push(child);
    events.emit('launch', child);
    return child;
  }, 6, mode === 'stall' ? 300 : 10000);
  t.after(() => workers.close());
  return { workers, children, events };
}

const signal = () => AbortSignal.timeout(12000);
const call = (workers, path, body = '', headers = {}, abort = signal()) => workers.invoke({ path, headers }, body, abort);

test('prewarm and readiness timeout are bounded; a missing executable rejects', async t => {
  const { workers } = fixture(t, 'stall');
  await assert.rejects(workers.prewarm(), /readiness timed out/);
  const missing = knowledgeWorkers(() => spawn('nonexistent-knowledge-python-test', [], { windowsHide: true }), 1);
  t.after(() => missing.close());
  await assert.rejects(missing.prewarm(), { code: 'ENOENT' });
});

test('six concurrent calls isolate payloads and cancellation, then transfer cleanup ownership', { timeout: 10000 }, async t => {
  const { workers, children } = fixture(t);
  const abort = new AbortController();
  const first = call(workers, '/hang', '', {}, abort.signal);
  const firstExit = once(children[0], 'close');
  await Promise.all([once(children[0], 'marker:owner'), once(children[0], 'marker:active')]);
  const calls = Array.from({ length: 5 }, (_, index) => {
    const body = Buffer.from([0, 255, index, 10]);
    const headers = { 'x-kb-principal': 'caller-' + index };
    return call(workers, '/echo', body, headers).then(reply => {
      assert.deepEqual(reply.body, body);
      assert.deepEqual(reply.headers, headers);
    });
  });
  const promoted = Promise.any(children.slice(1).map(child => once(child, 'marker:owner')));
  await assert.rejects(call(workers, '/echo'), /unavailable/);
  abort.abort();
  await assert.rejects(first, { name: 'AbortError' });
  await firstExit;
  await Promise.all(calls);
  await promoted;
  assert.equal((await call(workers, '/echo', 'later')).body.toString(), 'later');
});

test('an idle cleanup owner gets one automatic replacement after a crash', { timeout: 6000 }, async t => {
  const { workers, children, events } = fixture(t);
  const warmup = workers.prewarm();
  await Promise.all([warmup, once(children[0], 'marker:owner')]);
  const replacement = once(events, 'launch').then(async ([child]) => {
    await once(child, 'marker:owner');
    return child;
  });
  children[0].kill();
  const owner = await replacement;
  const closed = once(owner, 'close');
  owner.kill();
  await closed;
  await delay(1200);
  assert.equal(children.length, 2);
});

test('shutdown cancels a pending idle owner replacement', { timeout: 6000 }, async t => {
  const { workers, children } = fixture(t);
  await workers.prewarm();
  const closed = once(children[0], 'close');
  children[0].kill();
  await closed;
  await workers.close();
  await delay(1200);
  assert.equal(children.length, 1);
});

test('stdout EOF retires a live child with a truncated response', { timeout: 5000 }, async t => {
  const { workers, children } = fixture(t, 'eof');
  await workers.prewarm();
  const child = children[0];
  const closed = once(child, 'close');
  const failed = assert.rejects(call(workers, '/hang', '', {}, new AbortController().signal), /stdout ended/);
  await once(child, 'marker:active');
  // End the protocol stream after the length prefix while the child is still working.
  child.stdout.end(Buffer.from('0000000800000000', 'hex'));
  await failed;
  const [exitCode, exitSignal] = await closed;
  assert.equal(exitCode, null);
  assert.equal(exitSignal, 'SIGKILL');
});

test('frames and interrupted uploads fail without replay, and shutdown reaps the replacements', async t => {
  const { workers, children } = fixture(t);
  await workers.prewarm();
  for (const path of ['/truncated', '/oversized', '/upload']) {
    const child = children.at(-1);
    const closed = once(child, 'close');
    await assert.rejects(call(workers, path), /Knowledge worker (exited|stdout ended)|Invalid knowledge frame/);
    await closed;
    assert.equal(children.at(-1), child);
    assert.equal((await call(workers, '/echo', 'fresh')).body.toString(), 'fresh');
  }
  await workers.close();
  assert.equal(children.length, 4);
  assert.ok(children.every(child => child.exitCode !== null || child.signalCode !== null));
});

const evidenceQuestion = '值班手册怎么规定托盘清洗？';
const evidenceReference = { document_id: 'a'.repeat(32), ordinal: 1, fingerprint: 'b'.repeat(64) };
const rankedReply = { status: 200, body: JSON.stringify({ references: [evidenceReference], citations: [{
  filename: '手册.md', ordinal: 1, url: `/v1/documents/${evidenceReference.document_id}/chunks/1`, text: '托盘在西侧水槽清洗。',
}] }) };

function framedRuntime(t, replies) {
  const active = Promise.withResolvers();
  const runtime = knowledgeRuntime({ connection: {}, travelDemo: false,
    launch() {
      const child = spawn(process.execPath, ['--input-type=module', '-e', childProgram, 'ready', JSON.stringify(replies)], { windowsHide: true });
      createInterface({ input: child.stderr }).on('line', marker => { if (marker === 'evidence-active') active.resolve(); });
      return child;
    },
  });
  t.after(() => runtime.close());
  return { runtime, active: active.promise };
}

function consultThroughWorker(t, replies, signal) {
  const { runtime, active } = framedRuntime(t, replies);
  const model = modelFixture(t, 'chat', runtime, (_, index) => {
    assert.equal(index, 0, 'private evidence reached a second model request');
    return packet('chat', '未经审核的草稿。', [{ id: 'knowledge', name: knowledgeToolName, args: '{}' }]);
  });
  const job = durableReview(t, model.answer, { signal });
  return { ...job, active, model };
}

for (const phase of ['ranked', 'validate']) {
  for (const [status, expected, message] of [
    [401, 401, /没有知识库读取权限/u], [403, 403, /没有知识库读取权限/u],
    [404, 422, /未找到依据/u], [409, 422, /未找到依据/u], [503, 503, /知识库暂时不可用/u],
  ]) {
    test(`worker evidence ${phase} safely maps HTTP ${status} without publication`, async t => {
      const job = consultThroughWorker(t, { ranked: rankedReply, [phase]: { status, body: 'private-worker-message' } });
      await assert.rejects(job.ask(evidenceQuestion), error => {
        assert.doesNotMatch(String(error), /private-worker-message/u);
        return error.status === expected && message.test(error.message);
      });
      assert.equal(job.model.count(), 1);
      assert.deepEqual(job.saved, []);
      assert.ok(job.events.every(([type]) => type === 'step'));
    });
  }
}

for (const [body, status] of [['{"valid":false}', 422], ['{"valid":"false"}', 503], ['{}', 503], ['private-worker-message', 503]]) {
  test(`worker evidence validation distinguishes ${body} from other failures`, async t => {
    const job = consultThroughWorker(t, { ranked: rankedReply, validate: { status: 200, body } });
    await assert.rejects(job.ask(evidenceQuestion), { status, message: status === 422 ? /未找到依据/u : /知识库暂时不可用/u });
    assert.equal(job.model.count(), 1);
    assert.deepEqual(job.saved, []);
    assert.ok(job.events.every(([type]) => type === 'step'));
  });
}

test('worker evidence returns a well-formed validation result', async t => {
  const { runtime } = framedRuntime(t, { validate: { status: 200, body: '{"valid":true}' } });
  assert.equal(await runtime.validateEvidence([evidenceReference], evidenceQuestion, signal()), true);
});

for (const phase of ['ranked', 'validate']) {
  test(`worker evidence cancellation stops ${phase} before dispatch or publication`, { timeout: 5000 }, async t => {
    const controller = new AbortController();
    const job = consultThroughWorker(t, { ranked: rankedReply, [phase]: { hang: true } }, controller.signal);
    const cancelled = assert.rejects(job.ask(evidenceQuestion), { name: 'AbortError' });
    await job.active;
    controller.abort();
    await cancelled;
    assert.equal(job.model.count(), 1);
    assert.deepEqual(job.saved, []);
    assert.ok(job.events.every(([type]) => type === 'step'));
  });
}

test('real offline worker reuses one process and honors revocation', { timeout: 30000 }, async t => {
  const pool = await applicationPool(t);
  const { user, database, host, port, password } = pool.options;
  const serviceToken = 'synthetic-knowledge-worker-test';
  const workers = knowledgeWorkers(() => {
    starts++;
    return spawn(process.env.ECHO_TEST_KNOWLEDGE_PYTHON || knowledgePython, ['-m', 'myproject_kb.internal_request'], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, MYPROJECT_KB_SERVICE_TOKEN: serviceToken,
        MYPROJECT_KB_DATABASE_OPTIONS: JSON.stringify({ user, dbname: database, host, port, password }),
        MYPROJECT_KB_MODEL_ENV_FILE: fileURLToPath(new URL('./absent-model-settings.env', import.meta.url)),
        MYPROJECT_KB_CHAT_ENABLED: 'false', MYPROJECT_KB_EMBEDDING_ENABLED: 'false' },
    });
  }, 1);
  let starts = 0;
  t.after(() => workers.close());
  const headers = { authorization: 'Bearer ' + serviceToken, 'content-type': 'application/json',
    'x-kb-workspace': 'worker-test', 'x-kb-principal': 'alice', 'x-kb-role': 'writer' };
  const request = async (method, path, body = '', claims = headers, status = 200) => {
    const response = await workers.invoke({ method, path, headers: claims }, body, signal());
    assert.equal(response.status, status, response.body.toString());
    return JSON.parse(response.body);
  };
  await workers.prewarm();
  const body = Buffer.from('\ufeff# Policy\n\nApproval period is seven days.');
  const document = await request('POST', '/v1/documents?visibility=workspace&filename=policy.md', body);
  const reader = { ...headers, 'x-kb-principal': 'bob', 'x-kb-role': 'reader' };
  const preview = '/v1/documents/' + document.id + '/chunks?limit=1';
  assert.match((await request('GET', preview, '', reader))[0].text, /seven days/);
  await pool.query("UPDATE documents SET visibility = 'private' WHERE id = $1", [document.id]);
  await request('GET', preview, '', reader, 404);
  assert.match((await request('GET', preview))[0].text, /seven days/);
  assert.equal(starts, 1);
});
