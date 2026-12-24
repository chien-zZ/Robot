import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, cp, mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { createServer as httpServer } from 'node:http';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { WebSocketServer } from 'ws';
import { bootstrapFirstAdmin } from '../console-accounts.mjs';
import { createConsolePool } from '../console-settings.mjs';
import { loginCookie } from './account-fixtures.mjs';

const backend = fileURLToPath(new URL('../', import.meta.url));
const state = resolve(process.argv[2]);
assert.equal(dirname(state), resolve(backend, '../tmp'));
assert.match(state, /[\\/]cutover-test-[0-9a-f]{32}[^\\/]*$/u);
const admin = { email: 'cutover@example.test', password: 'Cutover1!Fixture' };
const token = 'synthetic-cutover-knowledge-token';
const run = promisify(execFile);
const bind = server => new Promise((done, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => done(server.address().port));
});
const close = server => new Promise(done => server.close(done));

async function stage(root, settings) {
  const target = join(root, 'backend');
  await mkdir(join(root, '.qq-console'), { recursive: true });
  await mkdir(join(target, 'console-db'), { recursive: true });
  await mkdir(join(target, 'knowledge'));
  for (const entry of await readdir(backend, { withFileTypes: true })) {
    if (entry.isFile() && (entry.name.endsWith('.mjs') || entry.name === 'package.json')) {
      await copyFile(join(backend, entry.name), join(target, entry.name));
    }
  }
  await copyFile(join(backend, 'console-db/database-name.json'), join(target, 'console-db/database-name.json'));
  await copyFile(join(backend, 'console-ports.json'), join(target, 'console-ports.json'));
  await symlink(join(backend, 'node_modules'), join(target, 'node_modules'), 'junction');
  await symlink(join(backend, 'knowledge/.venv'), join(target, 'knowledge/.venv'), 'junction');
  await cp(join(backend, 'knowledge/src'), join(target, 'knowledge/src'), { recursive: true });
  await writeFile(join(root, '.qq-console/settings.json'), JSON.stringify(settings), { mode: 0o600 });
  return target;
}

function environment(target) {
  const env = { ...process.env, ROBOT_WEB_CHAT: '1', MYPROJECT_KB_SERVICE_TOKEN: token,
    MYPROJECT_KB_MODEL_ENV_FILE: join(target, 'knowledge/.env'),
    PYTHONPATH: join(target, 'knowledge/src'), PYTHONDONTWRITEBYTECODE: '1' };
  delete env.MYPROJECT_KB_DATABASE_OPTIONS;
  for (const key of Object.keys(env)) if (/^MYPROJECT_KB_(CHAT|EMBEDDING)_/u.test(key)) delete env[key];
  return env;
}

async function waitUntil(check, child, output) {
  for (let tries = 0; tries < 120 && child.exitCode === null; tries++) {
    if (await check().catch(() => false)) return;
    await delay(100);
  }
  assert.fail('Staged console did not become ready:\n' + output());
}

async function availablePorts(count) {
  const sockets = Array.from({ length: count }, () => createServer());
  const ports = await Promise.all(sockets.map(bind));
  await Promise.all(sockets.map(close));
  return ports;
}

async function verifyLock(duplicate, pool, account) {
  const thread = randomUUID(), request = randomUUID(), now = new Date().toISOString();
  await pool.query('INSERT INTO web_threads(account_id,id,updated_at) VALUES ($1,$2,$3)', [account, thread, now]);
  await pool.query(`INSERT INTO web_requests(account_id,id,thread_id,question,status,created_at,updated_at)
    VALUES ($1,$2,$3,'synthetic pending request','running',$4,$4)`, [account, request, thread, now]);
  const entry = run(process.execPath, [join(duplicate, 'console.mjs')], { env: environment(duplicate), timeout: 15000 });
  await assert.rejects(entry, error => error.code === 1 && error.stderr.includes('同一数据库已由另一个管理台进程使用'));
  const { rows } = await pool.query('SELECT status FROM web_requests WHERE account_id=$1 AND id=$2', [account, request]);
  assert.equal(rows[0].status, 'running');
  return request;
}

async function verifyConsole(target, duplicate, settings, qq, pool, account) {
  const env = environment(target);
  const origin = `http://127.0.0.1:${settings.port}`;
  const web = `http://127.0.0.1:${settings.webChatPort}`;
  const child = spawn(process.execPath, [join(target, 'console.mjs')], { cwd: dirname(target), env, windowsHide: true });
  const exited = once(child, 'exit');
  let log = '';
  child.stdout.on('data', data => { log += data.toString(); });
  child.stderr.on('data', data => { log += data.toString(); });
  try {
    await waitUntil(async () => {
      const online = await Promise.all([origin, web].map(url => fetch(url + '/healthz', { signal: AbortSignal.timeout(500) })));
      return online.every(response => response.ok) && qq.clients.size === 1 && log.includes('setup_wechat.py');
    }, child, () => log);
    const Cookie = await loginCookie(origin, admin);
    const folders = await fetch(origin + '/v1/folders', { headers: { Cookie, Authorization: `Bearer ${token}`,
      'X-KB-Workspace': 'cutover-smoke', 'X-KB-Principal': 'synthetic-reader', 'X-KB-Role': 'reader' },
      signal: AbortSignal.timeout(15000) });
    assert.deepEqual([folders.status, await folders.json()], [200, []]);
    const traces = await run(process.execPath, [join(target, 'agent-trace-cli.mjs'), 'show', 'fixture'], { env, timeout: 15000 });
    const events = traces.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    assert.deepEqual(events.map(({ trace_id, stage }) => ({ trace_id, stage })),
      [{ trace_id: 'fixture', stage: 'model.response' }]);
    const python = join(target, 'knowledge', process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python');
    await run(python, ['-m', 'myproject_kb', 'check'], { cwd: dirname(target), env, timeout: 15000, windowsHide: true });
    console.log('PASS staged admin/web health, QQ connection, unconfigured WeChat startup, knowledge API/CLI and trace CLI');
    const request = await verifyLock(duplicate, pool, account);
    const session = await loginCookie(web, admin);
    const reply = await fetch(`${web}/api/chat/requests/${request}`, { headers: { Cookie: session } });
    assert.equal(reply.status, 200);
    assert.equal((await reply.json()).request.status, 'interrupted');
    console.log('PASS only the worker holding the database lock can recover interrupted requests');
  } finally {
    child.kill();
    await exited;
  }
}

const qqServer = httpServer();
const qqPort = await bind(qqServer);
const qq = new WebSocketServer({ noServer: true });
qqServer.on('upgrade', (request, socket, head) => {
  if (request.headers.authorization !== 'Bearer synthetic-qq-token') return socket.destroy();
  qq.handleUpgrade(request, socket, head, () => {});
});
try {
  const config = JSON.parse(await readFile(join(state, 'settings.json'), 'utf8'));
  const [port, webChatPort, ...duplicatePorts] = await availablePorts(4);
  const settings = { ...config, port, webChatPort, wechat: true, slots: [{ id: 'qq-fixture', port: qqPort, token: 'synthetic-qq-token' }] };
  const target = await stage(join(state, 'runtime'), settings);
  const duplicate = await stage(join(state, 'duplicate'), { ...settings, port: duplicatePorts[0], webChatPort: duplicatePorts[1] });
  const pool = createConsolePool(settings);
  try {
    const account = await bootstrapFirstAdmin(pool, admin);
    assert.ok(account?.id);
    await verifyConsole(target, duplicate, settings, qq, pool, account.id);
  } finally { await pool.end(); }
  const files = await readdir(join(state, 'runtime/.qq-console'));
  assert.deepEqual(files, ['settings.json']);
  const runtimeFiles = await readdir(join(state, 'runtime'), { recursive: true });
  assert.ok(runtimeFiles.every(file => !/\.(sqlite3?|db)(?:-(?:shm|wal|journal))?$/iu.test(file)));
  console.log('PASS fresh runtime leaves no application SQLite files');
} finally {
  for (const client of qq.clients) client.terminate();
  await close(qqServer);
  await close(qq);
}
