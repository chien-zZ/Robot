import assert from 'node:assert/strict';
import { once } from 'node:events';
import { accountAuth } from '../console-auth.mjs';

const admin = { id: 'c211ded8-82f0-431c-a40e-8423ede64132', email: 'admin@example.test', role: 'admin' };
// The stored administrator hash exercises login with a legacy password.
const password = 'test-password-for-console';
const passwordHash = 'scrypt$v1$391ec3d16a46747217c5615b5ff71064$1e81791c9717c8f8c5b365ed5c7f17cb97c88dc6442fbbcea3fad3889b8b52f3';
export const adminLogin = { email: admin.email, password };
export const passwordsMissingOneClass = ['1234567!', 'Abcdefg!', 'Abcdefg8'];

export async function accountClient(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const request = (path, { method = 'GET', body, raw, cookie, site = origin, headers } = {}) => fetch(origin + path, {
    method, headers: { Origin: site, ...(cookie && { Cookie: cookie }), ...(body && { 'Content-Type': 'application/json' }), ...headers },
    body: raw ?? (body && JSON.stringify(body)),
  });
  const post = (path, body, cookie) => request(path, { method: 'POST', body, cookie });
  return { origin, request, post };
}

export function accountFixture(sendCode = async () => {}, options) {
  const active = { status: 'active', must_change_password: false, credential_version: 0 };
  const users = new Map([[admin.email, { ...admin, ...active, password_hash: passwordHash }]]);
  const sessions = new Map();
  const accounts = {
    credentials: async email => users.get(email),
    account: async id => [...users.values()].find(user => user.id === id),
    async recordLogin(id, version, matches, { previous, hash, now }) {
      const user = await accounts.account(id);
      if (!matches || user.status !== 'active' || user.credential_version !== version) return;
      const deadline = now() + 168 * 3600000;
      sessions.delete(previous?.toString('hex'));
      sessions.set(hash.toString('hex'), { id, version, deadline });
      return { ...user, deadline };
    },
    async webSession(hash, now) {
      const session = sessions.get(hash.toString('hex'));
      if (!session || session.deadline <= now()) return;
      const user = await accounts.account(session.id);
      if (user?.status === 'active' && user.credential_version === session.version) return { ...user, deadline: session.deadline };
    },
    logout: hash => sessions.delete(hash.toString('hex')),
    async register(email, hash, displayName) {
      if (users.has(email)) return undefined;
      const user = { id: crypto.randomUUID(), email, role: 'user', ...active, password_hash: hash, display_name: displayName };
      users.set(email, user);
      return user;
    },
  };
  return { auth: accountAuth(accounts, sendCode, options), users, register: accounts.register };
}

export async function legacyAccountAuth(pool) {
  const { auth, users } = accountFixture();
  const account = users.get(adminLogin.email);
  await pool.query("INSERT INTO console_accounts(id,email,role,password_hash) VALUES ($1,$2,'admin',$3)",
    [account.id, account.email, account.password_hash]);
  return auth;
}

export async function loginCookie(origin, data = adminLogin) {
  const response = await fetch(origin + '/api/login', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  assert.equal(response.status, 200, await response.clone().text());
  return response.headers.get('set-cookie').split(';')[0];
}
