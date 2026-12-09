import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { accountAuth } from '../console-auth.mjs';

const admin = { id: 'c211ded8-82f0-431c-a40e-8423ede64132', email: 'admin@example.test', role: 'admin' };
// The stored administrator hash exercises login with a legacy password.
const password = 'test-password-for-console';
const passwordHash = 'scrypt$v1$391ec3d16a46747217c5615b5ff71064$1e81791c9717c8f8c5b365ed5c7f17cb97c88dc6442fbbcea3fad3889b8b52f3';
export const adminLogin = { email: admin.email, password };
export const passwordsMissingOneClass = ['1234567!', 'Abcdefg!', 'Abcdefg8'];

export function accountFixture(sendCode = async () => {}, options) {
  const users = new Map([[admin.email, { ...admin, password_hash: passwordHash }]]);
  const accounts = {
    credentials: async email => users.get(email),
    account: async id => [...users.values()].find(user => user.id === id),
    async register(email, hash, displayName) {
      if (users.has(email)) return undefined;
      const user = { id: crypto.randomUUID(), email, role: 'user', password_hash: hash, display_name: displayName };
      users.set(email, user);
      return user;
    },
  };
  return { auth: accountAuth(accounts, sendCode, options), users };
}

export async function loginCookie(origin, data = adminLogin) {
  const response = await fetch(origin + '/api/login', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  assert.equal(response.status, 200, await response.clone().text());
  return response.headers.get('set-cookie').split(';')[0];
}

export async function isolatedPostgres(t, ...revisions) {
  const db = await PGlite.create();
  t.after(() => db.close());
  for (const revision of revisions) {
    const source = readFileSync(new URL(`../console-db/versions/${revision}.py`, import.meta.url), 'utf8');
    const operations = [...source.matchAll(/op\.execute\((?:"""([\s\S]*?)"""|"([^"\r\n]+)")\)/gu)];
    assert.ok(operations.length, revision);
    for (const [, multiline, single] of operations) await db.exec(multiline ?? single);
  }
  const query = db.query.bind(db);
  return { query, connect: async () => ({ query, release() {} }) };
}
