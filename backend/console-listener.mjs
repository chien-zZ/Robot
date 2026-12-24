export const host = '127.0.0.1';

const clock = new Intl.DateTimeFormat('sv-SE', { dateStyle: 'short', timeStyle: 'medium' });
const colors = { DEBUG: 90, INFO: 36, SUCCESS: 32, WARN: 33, ERROR: 31, FATAL: 91 };
export let localTerminalEnabled = false;

export function configureLocalTerminal(enabled) {
  localTerminalEnabled = enabled;
}

export function shellLog(level, source, message) {
  if (!localTerminalEnabled) {
    const write = level === 'ERROR' ? console.error : console.log;
    write(`${new Date().toISOString()} ${level} [${source}] ${message}`);
    return;
  }
  const label = process.stdout.isTTY && process.env.NO_COLOR === undefined ? `\x1b[${colors[level]}m${level}\x1b[0m` : level;
  const text = `[${source}] ${message}`.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');
  console.log(`${clock.format(new Date())} ${label} ${text}`);
}

export async function listenFixed(server, port) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  }).catch(error => {
    if (error.code === 'EADDRINUSE') throw Error(`启动失败：${host}:${port} 已被占用`, { cause: error });
    throw error;
  });
}
