import { accountSession, credentialVersion } from './console-auth.mjs';

export function mcpRoutes(route, admin) {
  if (!admin) return [];
  const path = '/api/mcp';
  const resource = path + '/:id';
  const actor = account => ({ id: account.id, version: account[credentialVersion], viewer: account[accountSession] });
  const read = (suffix, inspect) => route(suffix, 'GET', ({ params: [id] }) => inspect(id));
  const write = (suffix, change) => route(suffix, 'POST', async ({ account, params: [id], data, res }) => {
    const session = actor(account);
    const controller = new AbortController();
    const stop = () => controller.abort();
    const unwatch = session.viewer.observe(stop);
    res.once('close', stop);
    try { return await change(session, id, data, controller.signal); }
    finally {
      res.off('close', stop);
      unwatch();
    }
  }, { chatSession: true });
  return [
    read(path, admin.list),
    write(path + '/test', (user, _id, data, signal) => admin.test(user, data, signal)),
    write(path + '/save', (user, _id, data) => admin.save(user, data)),
    read(resource, admin.detail),
    read(resource + '/tools', admin.tools),
    read(resource + '/metrics', admin.metrics),
    write(resource + '/tools/save', admin.select),
    write(resource + '/refresh', admin.refresh),
    write(resource + '/health', admin.check),
    write(resource + '/status', admin.status),
    write(resource + '/delete', admin.delete),
  ];
}
