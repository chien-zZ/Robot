import assert from 'node:assert/strict';
import test from 'node:test';
import { hashPassword } from '../account-password.mjs';
import { consoleServer } from '../console-api.mjs';
import { accountClient, accountFixture, loginCookie } from './account-fixtures.mjs';

test('only same-origin administrator POSTs reach the mixed library worker with the original body', async t => {
  const { auth, register } = accountFixture();
  const member = { email: 'library-member@example.test', password: 'LibraryTest9!' };
  await register(member.email, await hashPassword(member.password), '测试用户');
  const forwarded = [];
  const knowledge = {
    async admin(req, res, path) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      forwarded.push({ path, method: req.method, type: req.headers['content-type'], body: Buffer.concat(chunks).toString() });
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
    },
  };
  const browser = await accountClient(t, consoleServer({ auth, knowledge, fleet: { ids: [] } }));
  const adminCookie = await loginCookie(browser.origin);
  const memberCookie = await loginCookie(browser.origin, member);
  const items = [{ kind: 'folder', id: 'a'.repeat(32), parent_id: null }, { kind: 'document', id: 'b'.repeat(32), parent_id: null }];
  const base = '/api/knowledge/library/batch/';
  for (const [action, fields] of Object.entries({ move: { target_folder_id: null }, 'delete-preview': {}, delete: { token: 'f'.repeat(64) } })) {
    const path = base + action;
    const raw = JSON.stringify({ items, ...fields }, null, 2);
    const headers = { 'Content-Type': 'application/json' };
    const request = { method: 'POST', raw, headers };
    assert.equal((await browser.request(path, request)).status, 401);
    assert.equal((await browser.request(path, { ...request, cookie: memberCookie })).status, 403);
    assert.equal((await browser.request(path, { ...request, cookie: adminCookie, site: 'http://other.test' })).status, 403);
    assert.equal((await browser.request(path, { cookie: adminCookie })).status, 404);
    assert.equal((await browser.request(path, { ...request, cookie: adminCookie })).status, 200);
    assert.deepEqual(forwarded.at(-1), { path: '/v1/library/batch/' + action, method: 'POST', type: 'application/json', body: raw });
  }
  assert.equal((await browser.post(base + 'unknown', { items }, adminCookie)).status, 404);
  assert.equal(forwarded.length, 3);
});
