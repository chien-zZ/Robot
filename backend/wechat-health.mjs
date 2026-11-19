import { once } from 'node:events';
import { createServer } from 'node:http';

export async function startWechatHealth(port, online) {
  const server = createServer((request, response) => {
    const known = request.method === 'GET' && request.url === '/health';
    response.writeHead(known ? (online() ? 200 : 503) : 404).end();
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return () => server.close();
}
