import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { knowledgeRuntime, knowledgePython } from '../../../knowledge-runtime.mjs';

const bridge = fileURLToPath(new URL('./bridge.py', import.meta.url));
const python = process.platform === 'win32' ? 'python' : knowledgePython;
const keep = /^(path|pathext|systemroot|windir|comspec|home|userprofile|localappdata|appdata|temp|tmp|tmpdir|xdg_runtime_dir)$/iu;
const minimal = Object.fromEntries(Object.entries(process.env).filter(([key]) => keep.test(key)));

export async function disposable(work) {
  const child = spawn(python, ['-I', '-B', bridge, 'cluster'], {
    env: minimal, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
  });
  const closed = once(child, 'close').catch(() => [-1]);
  child.stdin.on('error', () => {});
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const read = async () => JSON.parse((await lines.next()).value);
  const prior = process.env.ECHO_TEST_POSTGRES;
  try {
    const { cluster, ...environment } = await read();
    if (cluster.host !== '127.0.0.1' || cluster.database !== 'postgres' || cluster.user !== 'postgres') throw Error('临时库异常');
    process.env.ECHO_TEST_POSTGRES = JSON.stringify(cluster);
    await work(environment, async (pool, passages) => {
      const { database } = pool.options;
      if (!/^echo_test_[a-f0-9]{32}$/u.test(database) || pool.options.port !== cluster.port) throw Error('非临时库');
      child.stdin.write(JSON.stringify({ database, passages }) + '\n');
      const mapping = await read();
      if (Object.keys(mapping).length !== passages.length || passages.some(p => !/^[a-f0-9]{32}:\d+$/u.test(mapping[p.key]))) {
        throw Error('资料映射异常');
      }
      return mapping;
    });
  } finally {
    if (prior === undefined) delete process.env.ECHO_TEST_POSTGRES;
    else process.env.ECHO_TEST_POSTGRES = prior;
    child.stdin.end();
    if ((await closed)[0] !== 0) throw Error('临时数据库或导入失败');
  }
}

export function runtime(pool, directory, secrets) {
  const { user, database, host, port, password } = pool.options;
  return knowledgeRuntime({
    connection: { user, dbname: database, host, port, password }, travelDemo: false, serviceToken: '', python,
    launch(exe, options) {
      const { MYPROJECT_KB_SERVICE_TOKEN, MYPROJECT_KB_DATABASE_OPTIONS } = options.env;
      secrets.add(MYPROJECT_KB_SERVICE_TOKEN);
      const env = { ...minimal, MYPROJECT_KB_SERVICE_TOKEN, MYPROJECT_KB_DATABASE_OPTIONS,
        MYPROJECT_KB_CHAT_ENABLED: 'false', MYPROJECT_KB_EMBEDDING_ENABLED: 'false',
        MYPROJECT_KB_MODEL_ENV_FILE: join(directory, 'absent-model-settings.env') };
      return spawn(exe, ['-I', '-B', bridge, 'worker'], { ...options, env });
    },
  });
}
