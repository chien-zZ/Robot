import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { problem } from './console-store.mjs';

const run = promisify(execFile);
const project = 'qq-console-local';

async function clearDocker(id) {
  const scope = ['--filter', 'label=com.docker.compose.project=' + project];
  const options = { timeout: 45000 };
  const containers = await run('docker', ['ps', '-aq', ...scope, '--filter', 'label=com.docker.compose.service=' + id], options);
  for (const container of containers.stdout.trim().split(/\s+/).filter(Boolean)) {
    if (!/^[a-f0-9]{12,64}$/.test(container)) throw Error('实例容器标识异常');
    await run('docker', ['rm', '-f', container], options);
  }
  const volumes = await run('docker', ['volume', 'ls', '-q', ...scope, '--filter', 'label=com.docker.compose.volume=' + id], options);
  for (const volume of volumes.stdout.trim().split(/\s+/).filter(Boolean)) {
    if (volume !== project + '_' + id) throw Error('实例登录卷名称异常');
    await run('docker', ['volume', 'rm', volume], options);
  }
}

export function provisioner(root, directory, fleet, store, clearResources = clearDocker) {
  let busy = false;
  async function exclusive(work, message) {
    if (busy) throw problem(409, '正在变更实例，请稍后重试');
    busy = true;
    try { return await work(); }
    catch (error) {
      if (error.status) throw error;
      throw problem(503, message);
    } finally { busy = false; }
  }
  const settings = async () => JSON.parse(await readFile(join(directory, 'settings.json'), 'utf8'));
  const prepare = (...args) => run(process.platform === 'win32' ? 'python' : 'python3',
    [join(root, 'scripts/setup_console.py'), ...args], { cwd: root, timeout: 30000 });
  return {
    add: () => exclusive(async () => {
      let { slots } = await settings();
      let slot = slots.find(item => !fleet.ids.includes(item.id) && !item.removing);
      if (!slot) {
        if (slots.length >= 16) throw problem(422, '本机已达到 16 个实例');
        await prepare('--slots', String(slots.length + 1));
        slots = (await settings()).slots;
        slot = slots.at(-1);
      }
      await run('docker', ['compose', '-f', join(directory, 'compose.json'), 'up', '-d', '--no-deps', slot.id], { timeout: 90000 });
      fleet.add(slot);
      return { slot: slot.id };
    }, '实例启动失败，请检查本机 Docker 和 NapCat 镜像后重试'),
    remove: (id, data) => exclusive(async () => {
      const slot = (await settings()).slots.find(item => item.id === id);
      if (!slot || !/^qq-[0-9]{2,}$/.test(id)) throw problem(404, '实例不存在');
      if (data.confirmSlot !== id) throw problem(422, '请确认要删除的实例编号');
      if (!slot.removing) {
        const info = await fleet.describe(id);
        if ((info.account || '') !== data.account || info.bound.account !== data.binding) throw problem(409, '账号状态已变更，请刷新后重新确认');
      }
      fleet.disconnect(id);
      await prepare('--mark-removing', id);
      await store.forgetBinding(id);
      await clearResources(id);
      await prepare('--forget', id);
      fleet.forget(id);
      return { ok: true };
    }, '删除未完成，请检查本机 Docker 和存储后重试删除'),
  };
}
