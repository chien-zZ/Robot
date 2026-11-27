export const host = '127.0.0.1';

export function shellLog(level, source, message) {
  const write = level === 'ERROR' ? console.error : console.log;
  write(`${new Date().toISOString()} ${level} [${source}] ${message}`);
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
