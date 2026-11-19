import { createConnection, createServer } from 'node:net';
import { startWechatHealth } from './wechat-health.mjs';

if (process.env.WECHAT_MANAGED === '1') {
  // The hub accepts loopback clients. Publish its authenticated API only on the host's loopback.
  createServer(client => {
    const hub = createConnection(6174, '127.0.0.1');
    client.on('error', () => hub.destroy());
    hub.on('error', () => client.destroy());
    client.on('close', () => hub.destroy());
    hub.on('close', () => client.destroy());
    client.pipe(hub).pipe(client);
  }).listen(16174, '0.0.0.0');
  await startWechatHealth(Number(process.env.WECHAT_HEALTH_PORT), () => true);
} else {
  await import('./main.mjs');
}
