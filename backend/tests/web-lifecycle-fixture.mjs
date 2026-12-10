import { applicationPool } from './application-postgres.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installTracing, openTraceStore } from '../agent-trace.mjs';
import { chatServer } from '../console-api.mjs';
import { makeFleet } from '../console-fleet.mjs';
import { responder } from '../reply.mjs';
import { accountFixture, adminLogin, loginCookie } from './account-fixtures.mjs';

export const modelKey = 'private-local-model-key';
export const httpToken = 'private-http-token';

export async function fixture(t, prepare, { tracing = true, autoFinish = false, now } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'robot-web-lifecycle-'));
  const pool = await applicationPool(t);
  const traceStore = tracing ? openTraceStore(pool) : undefined;
  const uninstall = traceStore && await installTracing(() => traceStore);
  let upstream, calls = 0, verdict = 'ALLOW';
  const model = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${modelKey}`);
    const { stream } = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
    if (!stream) return res.end(JSON.stringify({ choices: [{ message: { content: verdict } }] }));
    calls++;
    upstream = res;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"待审核正文"}}]}\n\n');
    if (autoFinish) res.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(model, 'listening');
  const env = { LLM_BASE_URL: `http://127.0.0.1:${model.address().port}`, LLM_MODEL: 'local', LLM_API_KEY: modelKey };
  const answer = responder({ reply: { mode: 'model' } }, env);
  const store = { pool, model: () => ({ mode: 'model' }), answer: (_settings, ...args) => answer(...args) };
  const { auth, users } = accountFixture(undefined, { now });
  const admin = users.get('admin@example.test');
  const bob = { ...admin, id: randomUUID(), role: 'user', email: 'bob@example.test' };
  users.set(bob.email, bob);
  await prepare?.(directory, store, admin.id, bob.id);
  const fleet = makeFleet([], directory, store);
  const server = chatServer({ store, channel: fleet.web, auth }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const s of [server, model]) { s.closeAllConnections(); s.close(); }
    await fleet.close();
    uninstall?.();
    rmdirSync(directory);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const alice = await loginCookie(origin);
  const other = await loginCookie(origin, { email: bob.email, password: adminLogin.password });
  function http(path, { body, method = body ? 'POST' : 'GET', ndjson, signal, foreign, crossOrigin, cookie = foreign ? other : alice } = {}) {
    const headers = { origin: crossOrigin ?? origin, cookie, 'content-type': 'application/json',
      authorization: `Bearer ${httpToken}` };
    if (ndjson) headers.accept = 'application/x-ndjson';
    return fetch(origin + path, { method, headers, body: JSON.stringify(body), signal });
  }
  return { http, store, server, origin, pool, fleet, cookies: [alice, other], fail: () => upstream.destroy(),
    calls: () => calls, finish(next = 'ALLOW') {
      verdict = next;
      upstream.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    } };
}
