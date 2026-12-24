import assert from 'node:assert/strict';
import { fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { knowledgeRuntime } from '../knowledge-runtime.mjs';
import { loginCookie } from './account-fixtures.mjs';

function connectionOptions(pool) {
  const { user, database, host, port, password } = pool.options;
  return { user, database, host, port, password };
}

export function travelWorker(pool, directory, entryPoint) {
  const { database, ...options } = connectionOptions(pool);
  return knowledgeRuntime({ pool, travelDemo: true, connection: { ...options, dbname: database },
    python: process.env.ECHO_TEST_KNOWLEDGE_PYTHON, serviceToken: '',
    launch: (python, options) => spawn(python, ['-B', ...(entryPoint ? [entryPoint] : ['-m', 'myproject_kb.internal_request'])], {
      ...options, env: { ...options.env, MYPROJECT_KB_CHAT_ENABLED: 'false', MYPROJECT_KB_EMBEDDING_ENABLED: 'false',
        MYPROJECT_KB_MODEL_ENV_FILE: join(directory, 'absent-model-settings.env') },
    }),
  });
}

export async function startResumeProcess(t, { pool, directory }, fault) {
  const child = fork(new URL('./travel-resume-service.mjs', import.meta.url), [], {
    execArgv: [], windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exit = once(child, 'exit');
  let killed = false;
  async function stop() {
    if (child.connected) child.disconnect();
    const [code, signal] = await exit;
    if (killed) assert.ok(signal || code !== 0);
    else assert.deepEqual([code, signal], [0, null]);
  }
  t.after(stop);
  const ready = once(child, 'message', { signal: AbortSignal.timeout(15000) });
  child.send([connectionOptions(pool), directory, fault ?? null]);
  const [port] = await ready;
  assert.ok(Number.isInteger(port));
  const origin = `http://127.0.0.1:${port}`;
  const session = cookie => (path, { body, ndjson, crossOrigin = origin } = {}) => {
    const headers = { origin: crossOrigin, cookie, 'content-type': 'application/json' };
    if (ndjson) headers.accept = 'application/x-ndjson';
    return fetch(origin + path, { method: body ? 'POST' : 'GET', headers, body: JSON.stringify(body) });
  };
  return {
    http: session(await loginCookie(origin)), session, stop, pid: child.pid,
    signIn: async credentials => session(await loginCookie(origin, credentials)),
    observingDraft: () => once(child, 'message', { signal: AbortSignal.timeout(15000) }),
    async kill() {
      killed = child.kill('SIGKILL');
      assert.equal(killed, true);
      await exit;
      await stop();
    },
  };
}
