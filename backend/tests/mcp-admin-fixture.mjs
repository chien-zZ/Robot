import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { consoleAccounts } from '../console-accounts.mjs';
import { accountAuth } from '../console-auth.mjs';
import { consoleServer } from '../console-api.mjs';
import { makeFleet } from '../console-fleet.mjs';
import { ConsoleStore } from '../console-store.mjs';
import { mcpRuntime } from '../mcp-runtime.mjs';
import { applicationPool } from './application-postgres.mjs';
import { accountClient, accountFixture, adminLogin, loginCookie } from './account-fixtures.mjs';

export const selectionFor = ({ name, fingerprint, readOnly }) => ({
  name, fingerprint, ...(readOnly === 'attestation_required' && { attestedReadOnly: true }),
});
const accountVersion = { live: () => true, observe: () => () => {} };

export async function adminFixture(t, transport, answerSettings) {
  const pool = await applicationPool(t);
  const accounts = consoleAccounts(pool);
  const adminId = randomUUID(), userId = randomUUID(), userEmail = 'mcp-user@example.test';
  const password = accountFixture().users.get(adminLogin.email).password_hash;
  await pool.query(`INSERT INTO console_accounts(id,email,role,password_hash) VALUES ($1,$2,'admin',$5),($3,$4,'user',$5)`,
    [adminId, adminLogin.email, userId, userEmail, password]);
  const auth = accountAuth(accounts);
  const store = new ConsoleStore(pool, randomBytes(32));
  store.mcp = mcpRuntime(pool, store.key, transport);
  const fleet = makeFleet([], new URL('.', import.meta.url).pathname, store);
  const client = await accountClient(t, consoleServer({ fleet, store, accounts, auth, includeChat: true }));
  t.after(async () => { await store.mcp.health.stop(); await fleet.close(); });
  const admin = await loginCookie(client.origin);
  const user = await loginCookie(client.origin, { email: userEmail, password: adminLogin.password });
  if (answerSettings) {
    const { revision } = await store.model();
    await store.configure({ mode: 'model', text: '收到', pool: [answerSettings], revision }, true);
  }
  const call = async (path = '', body, { cookie = admin, status = 200, site = client.origin } = {}) => {
    const response = await client.request('/api/mcp' + path, { method: body ? 'POST' : 'GET', body, cookie, site });
    assert.equal(response.status, status, await response.clone().text());
    return response.json();
  };
  return { ...client, call, pool, store, user, admin, adminId, userId,
    actor: { id: userId, version: 0, viewer: accountVersion } };
}

export async function provision(call, config, names, enable = true) {
  const draft = await call('/test', config);
  const selections = draft.tools.filter(tool => names.includes(tool.name)).map(selectionFor);
  assert.equal(selections.length, names.length);
  const { server } = await call('/save', { ...config, draftId: draft.draftId, selections });
  if (!enable) return server;
  return (await call('/' + server.id + '/status', { revision: server.revision, enabled: true })).server;
}
