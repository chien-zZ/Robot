import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const setupMessage = '请使用原 Python 重新创建项目根目录的 .venv，并安装数据库依赖。';

function windowsBasePython(venvDirectory) {
  const message = `无法从 .venv/pyvenv.cfg 定位基础 Python。${setupMessage}`;
  let config;
  try {
    config = readFileSync(join(venvDirectory, 'pyvenv.cfg'), 'utf8');
  } catch (error) {
    throw new Error(message, { cause: error });
  }

  // Use the same home entry as the CPython Windows venv redirector.
  const home = config.match(/^\s*home[\t ]*=([^\r\n]*)/im)?.[1].trim();
  if (!home || !isAbsolute(home)) throw new Error(message);
  const executable = join(home, 'python.exe');
  if (!statSync(executable, { throwIfNoEntry: false })?.isFile()) throw new Error(message);
  return executable;
}

export function upgradeInvocation(projectRoot, args, platform = process.platform, environment = process.env) {
  const venvDirectory = join(projectRoot, '.venv');
  const options = { cwd: projectRoot, stdio: 'inherit' };
  let executable = join(venvDirectory, 'bin', 'python');
  if (platform === 'win32') {
    executable = windowsBasePython(venvDirectory);
    // Preserve venv discovery while bypassing the Windows redirector process.
    options.env = Object.fromEntries(
      Object.entries(environment).filter(([key]) => key.toUpperCase() !== '__PYVENV_LAUNCHER__'),
    );
    options.env.__PYVENV_LAUNCHER__ = join(venvDirectory, 'Scripts', 'python.exe');
  }
  return { executable, args: ['-B', 'scripts/setup_console_upgrade.py', ...args], options };
}

if (import.meta.main) {
  try {
    const { executable, args, options } = upgradeInvocation(root, process.argv.slice(2));
    const result = spawnSync(executable, args, options);
    if (result.error) console.error('无法启动迁移工具，请先在项目根目录创建 .venv 并安装数据库依赖。');
    process.exitCode = result.status ?? 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
