import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

export async function startWindowsWechat(directory, address) {
  const data = join(directory, 'data');
  const runtime = join(data, 'runtime');
  // Let wx create its owner-only data directory on first install.
  if (existsSync(data)) await mkdir(runtime, { recursive: true });
  const env = { ...process.env, XDG_RUNTIME_DIR: runtime, TMP: runtime, TEMP: runtime };
  const command = spawn(join(directory, 'wx.exe'), ['--data-dir', data, '--listen', address, 'daemon', 'start'],
    { stdio: 'ignore', windowsHide: true, env, timeout: 30000 });
  const [code] = await once(command, 'exit');
  if (code !== 0) throw Error('微信服务启动失败，请检查 data/daemon/daemon.log');
  await mkdir(runtime, { recursive: true });
}

if (import.meta.main) await startWindowsWechat(process.argv[2], process.argv[3]);
