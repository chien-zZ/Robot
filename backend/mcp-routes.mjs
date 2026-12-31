import { oauthResponse } from './mcp-connections.mjs';
import { accountSession, credentialVersion } from './console-auth.mjs';

const actor = account => ({ id: account.id, version: account[credentialVersion], viewer: account[accountSession] });

function oauthFailure(req, res) {
  if (req.headers['sec-fetch-mode'] !== 'navigate' && !req.headers.accept?.includes('text/html')) return false;
  res.writeHead(303, { Location: '/?mcp=failed' }).end();
  return true;
}

export function connectionRoutes(route, connections) {
  if (!connections) return [];
  const path = '/api/me/mcp';
  const access = { access: 'account', chatSession: true };
  return [
    route(path, 'GET', ({ account, req }) => connections.list(actor(account), req.headers['x-expected-account-id']), access),
    ...['connect', 'revoke', 'oauth'].map(action =>
      route(path + '/:id/' + action, 'POST', ({ account, params: [id], data, req }) =>
        connections[action](actor(account), id, data, req.headers.host), access)),
    // The login cookie is SameSite=Strict. Complete a cross-site return from a same-site document.
    route(path + '/oauth/callback', 'GET', ({ query, res }) => {
      const target = path + '/oauth/finish?' + new URLSearchParams(oauthResponse(query)).toString().replaceAll('&', '&amp;');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><meta http-equiv="refresh" content="0;url=' + target + '"><title>正在完成授权</title>');
    }, { access: 'public', onError: oauthFailure }),
    route(path + '/oauth/finish', 'GET', async ({ account, query, req, res }) => {
      const { connected, returnId } = await connections.callback(actor(account), query, req.headers.host);
      const result = new URLSearchParams({ mcp: connected ? 'connected' : 'failed', mcpReturn: returnId });
      res.writeHead(303, { Location: '/?' + result }).end();
    }, { ...access, onError: oauthFailure }),
  ];
}

export function mcpRoutes(route, store) {
  const admin = store?.mcp?.admin;
  if (!admin) return [];
  const path = '/api/mcp';
  const resource = path + '/:id';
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
    write(path + '/responsibility/generate', (user, _id, data, signal) => admin.generate(user, data, signal, store)),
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
