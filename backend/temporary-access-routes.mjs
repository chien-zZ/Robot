import { credentialVersion } from './console-auth.mjs';
import { problem } from './http-errors.mjs';
import { temporaryAccessQuery } from './temporary-access.mjs';
import { isUuid } from './web-threads.mjs';

const actions = new Set(['extend', 'reactivate', 'revoke', 'reissue', 'delete', 'reveal']);

function passId(id) {
  if (!isUuid(id)) throw problem(422, '通行证编号无效。');
  return id.toLowerCase();
}

const actor = account => ({ id: account.id, version: account[credentialVersion] });

export function temporaryAccessRoutes(route, store, auth) {
  if (!store || !auth) return [];
  const path = '/api/admin/passes';
  return [
    route(path, undefined, ({ req, query, account, data }) => {
      if (req.method === 'GET') return store.list(temporaryAccessQuery(query, true));
      if (req.method === 'POST') return store.issue(actor(account), data);
      throw problem(405, '操作方式无效');
    }),
    route(path + '/:id', 'GET', ({ query, params: [id] }) => store.detail(passId(id), temporaryAccessQuery(query))),
    route(path + '/:id/:action', 'POST', async ({ account, data, params: [id, action] }) => {
      if (!actions.has(action)) throw problem(404, '未找到操作');
      if (!Number.isSafeInteger(data.revision) || data.revision < 1) throw problem(422, '通行证版本无效。', { field: 'revision' });
      const { accountId, version, reason, deadline, ...result } = await store.change(actor(account), passId(id), action, data);
      auth.updateTemporary({ accountId, version, reason, deadline });
      return result;
    }),
  ];
}
