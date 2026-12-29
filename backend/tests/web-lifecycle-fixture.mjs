import { verdictText } from './review-packets.mjs';
import { applicationPool } from './application-postgres.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installTracing, openTraceStore } from '../agent-trace.mjs';
import { chatServer, consoleServer } from '../console-api.mjs';
import { consoleAccounts } from '../console-accounts.mjs';
import { accountAuth } from '../console-auth.mjs';
import { makeFleet } from '../console-fleet.mjs';
import { responder } from '../reply.mjs';
import { temporaryAccess } from '../temporary-access.mjs';
import { traceDetail } from '../trace-query.mjs';
import { accountFixture, adminLogin, loginCookie } from './account-fixtures.mjs';
import { modelConnections } from './model-connection-fixture.mjs';

export const modelKey = 'private-local-model-key';
export const httpToken = 'private-http-token';

export async function finishedTrace(pool, requestId) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const { rows: [found] } = await pool.query(`SELECT t.id FROM trace t JOIN event e ON e.trace_id=t.id
      WHERE t.ended IS NOT NULL AND e.stage='chat.job' AND e.detail::jsonb->>'requestId'=$1 LIMIT 1`, [requestId]);
    if (found) return traceDetail(pool, found.id);
    await delay(20);
  }
  assert.fail('The durable request did not finish tracing');
}

export async function holdTraceWrite(t, pool, matches) {
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const store = openTraceStore(pool);
  const stop = await installTracing(() => ({ ...store, write(...args) {
    const write = store.write(...args);
    if (!matches(...args.slice(1))) return write;
    return async () => {
      entered.resolve();
      await resume.promise;
      return write();
    };
  } }));
  t.after(() => { resume.resolve(); stop(); });
  return { entered: entered.promise, release: resume.resolve };
}

export async function fixture(t, prepare, {
  tracing = true, autoFinish = false, now, databaseAuth = false, foreignLogin = true, interview = false,
} = {}) {
  const pool = await applicationPool(t);
  const directory = mkdtempSync(join(tmpdir(), 'robot-web-lifecycle-'));
  const traceStore = tracing ? openTraceStore(pool) : undefined;
  const uninstall = traceStore && await installTracing(() => traceStore);
  let upstream, calls = 0, verdict = 'ALLOW';
  const model = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${modelKey}`);
    const { stream } = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
    if (!stream) return res.end(JSON.stringify({ choices: [{ message: { content: verdictText(verdict) } }] }));
    calls++;
    upstream = res;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"待审核正文"}}]}\n\n');
    if (autoFinish) {
      const usage = interview ? ', "usage":{"prompt_tokens":12,"completion_tokens":3,"total_tokens":15}' : '';
      res.end(`data: {"choices":[{"delta":{},"finish_reason":"stop"}]${usage}}\n\ndata: [DONE]\n\n`);
    }
  }).listen(0, '127.0.0.1');
  let fleet, server, adminServer;
  t.after(async () => {
    try {
      for (const listener of [server, adminServer, model]) {
        listener?.closeAllConnections();
        listener?.close();
      }
      await fleet?.close();
    } finally {
      uninstall?.();
      rmdirSync(directory);
    }
  });
  await once(model, 'listening');
  const env = { LLM_BASE_URL: `http://127.0.0.1:${model.address().port}`, LLM_MODEL: 'local', LLM_API_KEY: modelKey };
  const answer = responder({ reply: { mode: 'model' } }, env);
  const connections = modelConnections();
  const store = { pool, model: () => ({ mode: 'model' }), answer: connections.observe((_settings, ...args) => answer(...args)) };
  const { auth: memoryAuth, users } = accountFixture(undefined, { now });
  const admin = users.get('admin@example.test');
  const bob = { ...admin, id: randomUUID(), role: 'user', email: 'bob@example.test' };
  users.set(bob.email, bob);
  await pool.query(`INSERT INTO console_accounts(id,email,role,password_hash) VALUES ($1,$2,'admin',$5),($3,$4,'user',$5)`,
    [admin.id, admin.email, bob.id, bob.email, admin.password_hash]);
  const accounts = consoleAccounts(pool);
  const passes = interview ? temporaryAccess(pool, Buffer.alloc(32, 42)) : undefined;
  const auth = databaseAuth || interview ? accountAuth(accounts, undefined, { now, temporaryAccess: passes }) : memoryAuth;
  await prepare?.(directory, store, admin.id, bob.id);
  fleet = makeFleet([], directory, store);
  server = chatServer({ store, channel: fleet.web, auth }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  if (passes) {
    adminServer = consoleServer({
      store, fleet, accounts, auth, tracePool: pool, temporaryAccess: passes, knowledge: store.knowledge,
    }).listen(0, '127.0.0.1');
    await once(adminServer, 'listening');
  }
  const origin = `http://127.0.0.1:${server.address().port}`;
  const alice = await loginCookie(origin);
  const other = foreignLogin ? await loginCookie(origin, { email: bob.email, password: adminLogin.password }) : undefined;
  function http(path, { body, method = body ? 'POST' : 'GET', ndjson, progress, signal,
    foreign, crossOrigin, cookie = foreign ? other : alice, adminSite = false, headers: extraHeaders, raw } = {}) {
    const site = adminSite ? `http://127.0.0.1:${adminServer.address().port}` : origin;
    const headers = new Headers({ origin: crossOrigin ?? site, cookie, 'content-type': 'application/json',
      authorization: `Bearer ${httpToken}` });
    for (const [name, value] of new Headers(extraHeaders)) headers.set(name, value);
    if (ndjson || progress) headers.set('Accept', progress ? 'application/x-ndjson; progress=1' : 'application/x-ndjson');
    return fetch(site + path, { method, headers, body: raw ?? JSON.stringify(body), signal });
  }
  return { http, store, server, origin, pool, fleet, cookies: [alice, other], fail: () => upstream.destroy(), connected: connections.next,
    calls: () => calls, finish(next = 'ALLOW') {
      verdict = next;
      upstream.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    } };
}
