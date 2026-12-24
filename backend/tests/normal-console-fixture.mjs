import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { createServer as httpServer } from 'node:http';
import { connect, createServer as tcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { scriptedCompletion } from '../eval/general-model.mjs';
import { knowledgePython } from '../knowledge-runtime.mjs';
import { workerIsolationMarker } from './normal-console-worker-launch.mjs';

const host = '127.0.0.1';
export const serviceToken = 'normal-console-fixture-service-token';

async function listen(server) {
  server.listen(0, host);
  await once(server, 'listening');
  return server.address().port;
}

function observeStatements(record) {
  let pending = Buffer.alloc(0);
  let startup = true;
  return chunk => {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    while (pending.length >= (startup ? 8 : 5)) {
      const size = startup ? pending.readUInt32BE() : 1 + pending.readUInt32BE(1);
      assert.ok(size >= (startup ? 8 : 5), 'Invalid PostgreSQL packet length');
      if (pending.length < size) return;
      const packet = pending.subarray(0, size);
      pending = pending.subarray(size);
      if (startup) {
        assert.equal(packet.readUInt16BE(4), 3, 'Expected plaintext PostgreSQL startup');
        startup = false;
      } else if (packet[0] === 0x51 || packet[0] === 0x50) {
        // Simple Query starts with SQL. Extended Parse starts with a statement name.
        const start = packet[0] === 0x51 ? 5 : packet.indexOf(0, 5) + 1;
        const end = packet.indexOf(0, start);
        assert.ok(start >= 5 && end > start, 'Missing SQL in PostgreSQL packet');
        record(packet.toString('utf8', start, end));
      }
    }
  };
}

export async function observePostgres(t, { host: databaseHost, port }) {
  assert.equal(databaseHost, host);
  const statements = [];
  const faults = [];
  const peers = new Set();
  const server = tcpServer(client => {
    const upstream = connect(port, host);
    peers.add(client);
    client.once('close', () => { peers.delete(client); upstream.destroy(); });
    upstream.once('close', () => client.destroy());
    for (const socket of [client, upstream]) socket.on('error', () => socket.destroy());
    const receive = observeStatements(sql => statements.push(sql));
    client.on('data', bytes => {
      try { receive(bytes); } catch (error) { faults.push(error); client.destroy(); }
    });
    client.pipe(upstream).pipe(client);
  });
  const proxyPort = await listen(server);
  t.after(() => {
    for (const peer of peers) peer.destroy();
    return new Promise(resolve => server.close(resolve));
  });
  return { port: proxyPort, statements, faults };
}

export async function syntheticModel(t, protocol) {
  let script, state;
  const requests = [];
  const faults = [];
  const server = httpServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, protocol === 'chat' ? '/v1/chat/completions' : '/v1/responses');
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString('utf8'));
      assert.equal(body.model, 'normal-console-fixture');
      requests.push(body);
      const question = (body.messages ?? body.input).findLast(item => item.role === 'user')?.content;
      const material = question?.startsWith('{') ? JSON.parse(question) : null;
      assert.equal(Array.isArray(material?.prior), false, 'Ordinary durable chat dispatched a standalone classifier');
      const response = scriptedCompletion(body, script, state);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      faults.push(error);
      res.writeHead(500).end();
    }
  });
  const port = await listen(server);
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return { base: `http://${host}:${port}/v1`, requests, faults, select(value) { script = value; state = {}; } };
}

async function consolePorts() {
  const servers = [tcpServer(), tcpServer()];
  try { return await Promise.all(servers.map(listen)); }
  finally { await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve)))); }
}

async function prepareRoot(root, database, settings) {
  const backend = join(root, 'backend');
  const python = process.env.ECHO_TEST_KNOWLEDGE_PYTHON || knowledgePython;
  const bin = process.platform === 'win32' ? 'Scripts' : 'bin';
  const executable = process.platform === 'win32' ? 'python.exe' : 'python';
  assert.ok(isAbsolute(python) && basename(python) === executable && basename(dirname(python)) === bin,
    'ECHO_TEST_KNOWLEDGE_PYTHON must point to the host-provisioned knowledge interpreter');
  await access(python);
  await mkdir(join(backend, 'console-db'), { recursive: true });
  await mkdir(join(backend, 'knowledge'));
  await mkdir(join(root, '.qq-console'));
  await writeFile(join(root, '.qq-console', 'settings.json'), JSON.stringify(settings));
  await writeFile(join(backend, 'console-db', 'database-name.json'), JSON.stringify(database));
  await symlink(dirname(dirname(python)), join(backend, 'knowledge', '.venv'), 'junction');
}

async function removeRoot(root) {
  // Remove the junction itself before recursing. A failure leaves the temporary root for inspection.
  await unlink(join(root, 'backend', 'knowledge', '.venv')).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

export async function startNormalConsole(t, { database, password }, databasePort) {
  assert.match(database, /^echo_test_[a-f0-9]{32}$/u);
  const root = await mkdtemp(join(tmpdir(), 'robot-normal-console-'));
  let child, exited;
  async function stop() {
    if (child && child.exitCode === null && child.signalCode === null && !child.killed) child.kill();
    await exited;
  }
  t.after(async () => {
    try { await stop(); }
    finally { await removeRoot(root); }
  });
  const [port, webChatPort] = await consolePorts();
  await prepareRoot(root, database, { port, webChatPort, databasePort, databasePassword: password,
    key: randomBytes(32).toString('hex'), slots: [], wechat: false });
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => /^(path|systemroot|windir|temp|tmp|tmpdir)$/iu.test(name)));
  const loader = new URL('./normal-console-loader.mjs', import.meta.url);
  child = spawn(process.execPath, ['--import', loader.href, join('backend', 'console.mjs')], { cwd: root, windowsHide: true, env: {
    ...env, ROBOT_WEB_CHAT: '1', PGSSLMODE: 'disable', PGGSSENCMODE: 'disable', PYTHONNOUSERSITE: '1', PYTHONUTF8: '1',
    PYTHONDONTWRITEBYTECODE: '1', MYPROJECT_KB_SERVICE_TOKEN: serviceToken,
    MYPROJECT_KB_MODEL_ENV_FILE: join(root, 'absent-model-settings.env'),
    MYPROJECT_KB_CHAT_ENABLED: 'false', MYPROJECT_KB_EMBEDDING_ENABLED: 'false',
  } });
  exited = new Promise(resolve => child.once('close', resolve));
  let log = '', stderr = '';
  const ready = Promise.withResolvers();
  const workerIsolation = Promise.withResolvers();
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', chunk => {
    log += chunk;
    if (stream === child.stderr) {
      stderr += chunk;
      if (stderr.split(/\r?\n/u).slice(0, -1).includes(workerIsolationMarker)) workerIsolation.resolve(true);
    }
    if (log.includes(`网页聊天已启动 http://${host}:${webChatPort}/`)) ready.resolve();
  });
  child.once('error', ready.reject);
  const timer = setTimeout(() => ready.reject(Error('Console startup timed out')), 15000);
  try {
    await Promise.race([ready.promise, exited.then(code => { throw Error(`Console startup exited ${code}`); })]);
  } catch (error) { throw Error(`${error.message}\n${log}`, { cause: error }); }
  finally { clearTimeout(timer); }
  return {
    admin: `http://${host}:${port}`, web: `http://${host}:${webChatPort}`, stop,
    async assertWorkerIsolation() {
      const confirmed = await Promise.race([workerIsolation.promise, exited.then(() => false), delay(5000, false, { ref: false })]);
      assert.equal(confirmed, true, `Python worker did not confirm travel import denial on stderr.\n${stderr}`);
    },
  };
}
